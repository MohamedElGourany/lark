import {
  type Exp,
  type Fn,
  type Join,
  type Local,
  type Module,
  type Prim,
  bool,
  local,
  mapParts,
  reachableFns,
  text,
  typeOf,
  walk,
} from "./ir.js";
import type { Mono } from "./mono.js";
import { dependencyGroups } from "../check/order.js";

export interface OptimizeOptions {
  /** Compute what is known already: constants, and matches on values that were just made. */
  readonly fold: boolean;
  /** Put the bodies of small functions in the place of calls. */
  readonly inline: boolean;
  /** Make a version of a recursive function for each function that is passed to it. */
  readonly specialize: boolean;
}

/** Each round can find work that the one before made possible. */
const rounds = 4;
/** Functions with more nodes than this are only inlined if there is a single call. */
const inlineSize = 40;
/** How many nodes inlining may add to a function in a round. */
const maxGrowth = 500;
/** Longer strings are not joined ahead of time, since a small program can describe a very long one. */
const maxText = 1000;
/** Specializing can go on forever, since a new version can call for another one. */
const maxVersions = 500;

/**
 * Improves a module after closure conversion. Nothing here changes what a program does: effects, failures and
 * endless loops stay, and stay in order. An expression may only be dropped or moved if it is `pure`.
 */
export function optimize(module: Module, options: OptimizeOptions): void {
  if (!options.fold && !options.inline && !options.specialize) return;
  const versions = new Map<string, Fn>();
  for (let i = 0; i < rounds; i++) {
    const fns = reachableFns(module);
    const inlinable = options.inline ? findInlinable(module, fns) : new Set<Fn>();
    const round: Round = { module, options, inlinable, fixed: new Map(), versions };
    for (const fn of fns) fn.body = new Simplifier(round).run(fn.body);
    for (const global of module.globals) global.value = new Simplifier(round).run(global.value);
  }
}

interface Round {
  readonly module: Module;
  readonly options: OptimizeOptions;
  readonly inlinable: ReadonlySet<Fn>;
  /** The results of `fixedParams`. */
  readonly fixed: Map<Fn, readonly number[]>;
  /** Specialized functions, by what they were made from. */
  readonly versions: Map<string, Fn>;
}

function size(exp: Exp): number {
  let count = 0;
  walk(exp, () => count++);
  return count;
}

/** Small functions and those called once, but none that can end up calling itself. */
function findInlinable(module: Module, fns: readonly Fn[]): Set<Fn> {
  const calls = new Map<Fn, Fn[]>();
  const count = new Map<Fn, number>();
  const visit = (exp: Exp): Fn[] => {
    const found: Fn[] = [];
    walk(exp, (e) => {
      if (e.kind !== "call" && e.kind !== "closure") return;
      found.push(e.fn);
      count.set(e.fn, (count.get(e.fn) ?? 0) + 1);
    });
    return found;
  };
  for (const fn of fns) calls.set(fn, visit(fn.body));
  for (const { value } of module.globals) visit(value);
  const found = new Set<Fn>();
  for (const group of dependencyGroups(fns, (fn) => calls.get(fn)!)) {
    const [fn] = group;
    if (group.length > 1 || !fn || calls.get(fn)!.includes(fn)) continue;
    if (count.get(fn) === 1 || size(fn.body) <= inlineSize) found.add(fn);
  }
  return found;
}

/** What is known about the value of a local. */
type Known =
  | { readonly kind: "make"; readonly index: number; readonly args: readonly Exp[] | undefined }
  | { readonly kind: "closure"; readonly fn: Fn; readonly captured: readonly Exp[] };

class Simplifier {
  /** Locals that are only another name for something. */
  private readonly aliases = new Map<Local, Exp>();
  private readonly known = new Map<Local, Known>();
  private readonly uses = new Map<Local, number>();
  private readonly jumps = new Map<Join, number>();
  /** Joins whose code goes to the only jump there is. */
  private readonly inlinedJoins = new Map<Join, Exp>();

  private growth = 0;
  private readonly options: OptimizeOptions;

  constructor(private readonly round: Round) {
    this.options = round.options;
  }

  run(body: Exp): Exp {
    this.countUses(body);
    return this.exp(body);
  }

  private countUses(body: Exp): void {
    walk(body, (e) => {
      if (e.kind === "local") this.uses.set(e.local, (this.uses.get(e.local) ?? 0) + 1);
      if (e.kind === "jump") this.jumps.set(e.join, (this.jumps.get(e.join) ?? 0) + 1);
    });
  }

  private exp(exp: Exp): Exp {
    switch (exp.kind) {
      case "local":
        return this.aliases.get(exp.local) ?? exp;
      case "let":
        return this.bind(exp.local, this.exp(exp.value), () => this.exp(exp.body));
      case "if":
        return this.if_(this.exp(exp.condition), exp.then, exp.else);
      case "switch":
        return this.switch_(exp);
      case "join":
        return this.join(exp);
      case "jump": {
        const args = exp.args.map((a) => this.exp(a));
        const target = this.inlinedJoins.get(exp.join);
        return target ? this.bindAll(exp.join.params, args, () => this.exp(target)) : { ...exp, args };
      }
      default:
        return this.finish(mapParts(exp, (part) => this.exp(part)));
    }
  }

  /** Simplifies an expression whose parts are simple already. */
  private finish(exp: Exp): Exp {
    switch (exp.kind) {
      case "prim":
        return this.options.fold ? foldPrim(exp) : exp;
      case "field": {
        const known = exp.target.kind === "local" ? this.known.get(exp.target.local) : undefined;
        return (known?.kind === "make" && known.args?.[exp.field]) || exp;
      }
      case "call":
        return this.call(exp.fn, exp.args);
      case "callClosure": {
        const callee = exp.callee.kind === "local" ? this.known.get(exp.callee.local) : exp.callee;
        // It is known which function this is, so it can be called directly.
        if (this.options.inline && callee?.kind === "closure")
          return this.call(callee.fn, [...callee.captured, ...exp.args]);
        return exp;
      }
      default:
        return exp;
    }
  }

  // Bindings

  /** Binds a local to a value that is simplified already. `body` is called once it is known what the local is. */
  private bind(l: Local, value: Exp, body: () => Exp): Exp {
    // A `let` in the value moves out in front, so that what it leaves is visible here.
    if (value.kind === "let") return { ...value, body: this.bind(l, value.body, body) };
    if (isAtom(value)) {
      this.aliases.set(l, value);
      return body();
    }
    if (this.options.fold && !this.uses.has(l) && isPure(value)) return body();
    if (value.kind === "make") {
      return this.name(value.args, (args) => {
        if (this.options.fold) this.known.set(l, { kind: "make", index: value.index, args });
        return { kind: "let", local: l, value: { ...value, args }, body: body() };
      });
    }
    if (value.kind === "closure") this.known.set(l, value);
    return { kind: "let", local: l, value, body: body() };
  }

  /** Gives names to the parts that are not atoms, so that they can be mentioned twice. */
  private name(parts: readonly Exp[], use: (atoms: readonly Exp[]) => Exp): Exp {
    const bindings: { local: Local; value: Exp }[] = [];
    const atoms = parts.map((part) => {
      if (isAtom(part)) return part;
      const l: Local = { name: "part", type: typeOf(part, this.round.module.monos) };
      this.uses.set(l, 1);
      bindings.push({ local: l, value: part });
      return local(l);
    });
    return bindings.reduceRight<Exp>((rest, b) => ({ kind: "let", ...b, body: rest }), use(atoms));
  }

  private bindAll(locals: readonly Local[], values: readonly Exp[], body: () => Exp): Exp {
    const [l, ...others] = locals;
    const [value, ...rest] = values;
    return l && value ? this.bind(l, value, () => this.bindAll(others, rest, body)) : body();
  }

  // Branches

  private if_(condition: Exp, then: Exp, otherwise: Exp): Exp {
    if (this.options.fold) {
      if (condition.kind === "bool") return this.exp(condition.value ? then : otherwise);
      if (condition.kind === "let") return { ...condition, body: this.if_(condition.body, then, otherwise) };
      if (condition.kind === "prim" && condition.op === "bool.not")
        return this.if_(condition.args[0]!, otherwise, then);
      if (condition.kind === "if") {
        const { condition: first, then: second, else: third } = condition;
        // `a || b` and `a && b`. Branching right away saves computing a boolean only to look at it again.
        if (second.kind === "bool" && second.value) {
          return this.shared(then, (goThen) => ({
            kind: "if",
            condition: first,
            then: goThen,
            else: this.if_(third, goThen, otherwise),
          }));
        }
        if (third.kind === "bool" && !third.value) {
          return this.shared(otherwise, (goElse) => ({
            kind: "if",
            condition: first,
            then: this.if_(second, then, goElse),
            else: goElse,
          }));
        }
      }
    }
    const a = this.exp(then);
    const b = this.exp(otherwise);
    if (this.options.fold && a.kind === "bool" && b.kind === "bool" && a.value && !b.value) return condition;
    return { kind: "if", condition, then: a, else: b };
  }

  /** Lets a branch be used in two places without having its code twice. */
  private shared(branch: Exp, use: (branch: Exp) => Exp): Exp {
    const target = this.exp(branch);
    if (isAtom(target)) return use(target);
    const join: Join = { name: "shared", params: [] };
    return {
      kind: "join",
      join,
      target,
      body: use({ kind: "jump", join, args: [], type: typeOf(target, this.round.module.monos) }),
    };
  }

  private switch_(exp: Exp & { kind: "switch" }): Exp {
    const on = this.exp(exp.on);
    if (!this.options.fold || on.kind !== "local") {
      return {
        ...exp,
        on,
        cases: exp.cases.map((c) => ({ ...c, body: this.exp(c.body) })),
        otherwise: exp.otherwise && this.exp(exp.otherwise),
      };
    }
    const known = this.known.get(on.local);
    if (known?.kind === "make") {
      const chosen = exp.cases.find((c) => c.index === known.index)?.body ?? exp.otherwise;
      if (chosen) return this.exp(chosen);
    }
    // Inside of a case, a further match on the same value has only one way to go.
    const { local: subject } = on;
    const cases = exp.cases.map(({ index, body }) => {
      this.known.set(subject, { kind: "make", index, args: undefined });
      return { index, body: this.exp(body) };
    });
    this.known.delete(subject);
    return { ...exp, on, cases, otherwise: exp.otherwise && this.exp(exp.otherwise) };
  }

  private join(exp: Exp & { kind: "join" }): Exp {
    const count = this.jumps.get(exp.join) ?? 0;
    if (this.options.fold && count === 0) return this.exp(exp.body);
    if (this.options.fold && count === 1) {
      this.inlinedJoins.set(exp.join, exp.target);
      return this.exp(exp.body);
    }
    return { ...exp, target: this.exp(exp.target), body: this.exp(exp.body) };
  }

  // Calls

  private call(fn: Fn, args: readonly Exp[]): Exp {
    // The size is measured again, because the function may have grown in this round.
    if (this.round.inlinable.has(fn) && this.growth + size(fn.body) <= maxGrowth) {
      const { params, body } = copy(fn);
      this.growth += size(body);
      this.countUses(body);
      return this.bindAll(params, args, () => this.exp(body));
    }
    if (this.options.specialize) {
      const special = this.specialize(fn, args);
      if (special) return special;
    }
    return { kind: "call", fn, args };
  }

  /**
   * `map(xs, f)` passes `f` on to itself unchanged. If it is known which function `f` is, a version of `map`
   * can be made that has it built in, and that takes what `f` captured in its place.
   */
  private specialize(fn: Fn, args: readonly Exp[]): Exp | undefined {
    let fixed = this.round.fixed.get(fn);
    if (!fixed) this.round.fixed.set(fn, (fixed = fixedParams(fn)));
    for (const i of fixed) {
      const arg = args[i]!;
      const closure = arg.kind === "local" ? this.known.get(arg.local) : arg;
      if (closure?.kind !== "closure") continue;
      const version = this.version(fn, i, closure.fn, arg);
      if (version) return this.call(version, [...args.slice(0, i), ...closure.captured, ...args.slice(i + 1)]);
    }
    return undefined;
  }

  private version(fn: Fn, index: number, inner: Fn, closure: Exp): Fn | undefined {
    const key = `${idOf(fn)} ${index} ${idOf(inner)}`;
    const { versions, module } = this.round;
    const existing = versions.get(key);
    if (existing || versions.size >= maxVersions) return existing;
    const { params, body } = copy(fn);
    const param = params[index]!;
    const captured = inner.params
      .slice(0, inner.params.length - closureArity(param.type))
      .map((p): Local => ({ ...p }));
    const made: Fn = {
      name: `${fn.name}.${inner.name}`,
      params: [...params.slice(0, index), ...captured, ...params.slice(index + 1)],
      result: fn.result,
      body: { kind: "unit" },
    };
    const callVersion = (exp: Exp): Exp => {
      const e = mapParts(exp, callVersion);
      if (e.kind !== "call" || e.fn !== fn) return e;
      return { ...e, fn: made, args: [...e.args.slice(0, index), ...captured.map(local), ...e.args.slice(index + 1)] };
    };
    const value: Exp = {
      kind: "closure",
      fn: inner,
      captured: captured.map(local),
      type: typeOf(closure, module.monos),
    };
    made.body = { kind: "let", local: param, value, body: callVersion(body) };
    versions.set(key, made);
    return made;
  }
}

function closureArity(type: Mono): number {
  if (type.kind !== "fn") throw new Error("a closure has a function type");
  return type.params.length;
}

const ids = new WeakMap<Fn, number>();
let nextId = 0;
function idOf(fn: Fn): number {
  let id = ids.get(fn);
  if (id === undefined) ids.set(fn, (id = nextId++));
  return id;
}

/** The parameters of function type that every call of `fn` to itself passes on unchanged. Empty without such calls. */
function fixedParams(fn: Fn): number[] {
  let fixed = fn.params.flatMap((p, i) => (p.type.kind === "fn" ? [i] : []));
  if (fixed.length === 0) return fixed;
  let recursive = false;
  walk(fn.body, (e) => {
    if (e.kind !== "call" || e.fn !== fn) return;
    recursive = true;
    fixed = fixed.filter((i) => {
      const arg = e.args[i]!;
      return arg.kind === "local" && arg.local === fn.params[i];
    });
  });
  return recursive ? fixed : [];
}

/** A copy with binders of its own, so that it can be put next to the original. */
function copy(fn: Fn): { params: Local[]; body: Exp } {
  const locals = new Map<Local, Local>();
  const joins = new Map<Join, Join>();
  const fresh = (l: Local): Local => {
    const made = { ...l };
    locals.set(l, made);
    return made;
  };
  const go = (exp: Exp): Exp => {
    switch (exp.kind) {
      case "local":
        return local(locals.get(exp.local)!);
      case "let": {
        const value = go(exp.value);
        return { kind: "let", local: fresh(exp.local), value, body: go(exp.body) };
      }
      case "join": {
        const join: Join = { name: exp.join.name, params: exp.join.params.map(fresh) };
        joins.set(exp.join, join);
        return { kind: "join", join, target: go(exp.target), body: go(exp.body) };
      }
      case "jump":
        return { ...exp, join: joins.get(exp.join)!, args: exp.args.map(go) };
      default:
        return mapParts(exp, go);
    }
  };
  const params = fn.params.map(fresh);
  return { params, body: go(fn.body) };
}

/** Something that can be written twice without computing anything twice. */
function isAtom(exp: Exp): boolean {
  switch (exp.kind) {
    case "int":
    case "float":
    case "bool":
    case "unit":
    case "string":
    case "local":
    case "global":
      return true;
    default:
      return false;
  }
}

const impure = new Set<Prim>([
  "print",
  "fail",
  "unreachable",
  "int.div",
  "int.rem",
  "string.code",
  "string.from_code",
  "text.write",
  "text.write_int",
  "text.write_float",
  "text.write_quoted",
  "text.take",
]);

/** Whether an expression always ends, never fails, and does nothing that could be noticed. */
function isPure(exp: Exp): boolean {
  let pure = true;
  walk(exp, (e) => {
    if (e.kind === "call" || e.kind === "callClosure" || e.kind === "jump") pure = false;
    if (e.kind === "prim" && impure.has(e.op)) pure = false;
  });
  return pure;
}

// Constants

function foldPrim(exp: Exp & { kind: "prim" }): Exp {
  const [a, b] = exp.args;
  if (a?.kind === "int" && b?.kind === "int") return foldInts(exp, a.value, b.value);
  if (a?.kind === "float" && b?.kind === "float") return foldFloats(exp, a.value, b.value);
  if (a?.kind === "string" && b?.kind === "string") return foldStrings(exp, a.value, b.value);
  if (a?.kind === "bool" && exp.op === "bool.not") return bool(!a.value);
  if (a?.kind === "int" && exp.op === "int.neg") return int(-a.value);
  if (a?.kind === "int" && exp.op === "int.to_float") return { kind: "float", value: Number(a.value) };
  if (a?.kind === "float" && exp.op === "float.neg") return { kind: "float", value: -a.value };
  if (a?.kind === "string" && exp.op === "string.length") return int(BigInt(a.value.length));
  // Only with integers. For a float, `x + 0.0` is not `x` if `x` is -0.0.
  if (b?.kind === "int") {
    const same =
      (b.value === 0n && ["int.add", "int.sub", "int.or", "int.shl", "int.shr"].includes(exp.op)) ||
      (b.value === 1n && ["int.mul", "int.div"].includes(exp.op));
    if (same) return a!;
  }
  if (a?.kind === "int" && ((a.value === 0n && exp.op === "int.add") || (a.value === 1n && exp.op === "int.mul")))
    return b!;
  return exp;
}

const int = (value: bigint): Exp => ({ kind: "int", value: BigInt.asIntN(64, value) });

function foldInts(exp: Exp & { kind: "prim" }, a: bigint, b: bigint): Exp {
  switch (exp.op) {
    case "int.add":
      return int(a + b);
    case "int.sub":
      return int(a - b);
    case "int.mul":
      return int(a * b);
    case "int.div":
      return b === 0n ? exp : int(a / b);
    case "int.rem":
      return b === 0n ? exp : int(a % b);
    case "int.and":
      return int(a & b);
    case "int.or":
      return int(a | b);
    case "int.xor":
      return int(a ^ b);
    case "int.shl":
      return int(a << (b & 63n));
    case "int.shr":
      return int(a >> (b & 63n));
    default:
      return compare(exp, a, b);
  }
}

function foldFloats(exp: Exp & { kind: "prim" }, a: number, b: number): Exp {
  const float = (value: number): Exp => ({ kind: "float", value });
  switch (exp.op) {
    case "float.add":
      return float(a + b);
    case "float.sub":
      return float(a - b);
    case "float.mul":
      return float(a * b);
    case "float.div":
      return float(a / b);
    default:
      return compare(exp, a, b);
  }
}

function foldStrings(exp: Exp & { kind: "prim" }, a: string, b: string): Exp {
  if (exp.op !== "string.concat") return compare(exp, a, b);
  return a.length + b.length <= maxText ? text(a + b) : exp;
}

function compare<T extends bigint | number | string>(exp: Exp & { kind: "prim" }, a: T, b: T): Exp {
  switch (exp.op.split(".")[1]) {
    case "eq":
      return bool(a === b);
    case "ne":
      return bool(a !== b);
    case "lt":
      return bool(a < b);
    case "le":
      return bool(a <= b);
    case "gt":
      return bool(a > b);
    case "ge":
      return bool(a >= b);
    default:
      return exp;
  }
}
