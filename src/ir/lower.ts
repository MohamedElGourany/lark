import type { Binding, Checked } from "../check/infer.js";
import { type Primitive, prelude } from "../check/prelude.js";
import type { TypeVar } from "../check/types.js";
import type * as ast from "../syntax/ast.js";
import { boundNames } from "../syntax/ast.js";
import { steps } from "../check/order.js";
import type { Position, Source, Span } from "../syntax/source.js";
import { Derived } from "./derive.js";
import {
  type Exp,
  type Fn,
  type Global,
  type Join,
  type Local,
  type Module,
  type Prim,
  bool,
  local,
  unit,
} from "./ir.js";
import { type Mono, Monos, type Substitution, matchTypes } from "./mono.js";

/** The program grows with the number of types its definitions are used at. This keeps that in bounds. */
const maxFunctions = 20_000;

export class TooLarge extends Error {}

/** Translates a checked program. Every definition is translated once for each type it is used at. */
export function lower(checked: Checked, source: Source): Module {
  return new Lowering(checked, source).module();
}

/** The versions of a definition, by type. Asking for one that does not exist yet creates it. */
class Versions<T> {
  private readonly made = new Map<Mono, T>();

  constructor(private readonly create: (type: Mono) => T) {}

  at(type: Mono): T {
    let version = this.made.get(type);
    if (version === undefined) {
      version = this.create(type);
      this.made.set(type, version);
    }
    return version;
  }
}

type Entry = { kind: "local"; local: Local } | { kind: "values"; versions: Versions<Local> } | FnEntry;
type FnEntry = { kind: "fns"; versions: Versions<Fn> };

/** What names stand for, innermost first. */
interface Env {
  readonly binding: Binding;
  readonly entry: Entry;
  readonly next: Env | undefined;
}

/** Everything the translation of an expression depends on. */
interface Context {
  readonly checked: Checked;
  /** Undefined for the prelude, which no message points into. */
  readonly source: Source | undefined;
  readonly types: Substitution;
  readonly env: Env | undefined;
}

/** What is left to test before an arm of a `match` is chosen. */
interface Clause {
  readonly tests: readonly { on: Local; pattern: ast.Pattern }[];
  readonly arm: number;
  readonly env: Env | undefined;
}

class Lowering {
  private readonly monos = new Monos();
  private readonly derived = new Derived(this.monos);
  private readonly fns = new Map<Binding, FnEntry>();
  private readonly constants = new Map<Binding, Versions<Global>>();
  private readonly globals: { global: Global; value: Exp; order: number }[] = [];
  private readonly wrappers = new Map<string, Fn>();
  /** Bodies still to be translated. */
  private readonly pending: (() => void)[] = [];
  private count = 0;

  constructor(
    private readonly user: Checked,
    source: Source,
  ) {
    this.declare(prelude(), undefined);
    this.declare(user, source);
  }

  module(): Module {
    const main = this.user.globals.values.get("main");
    if (!main) throw new Error("a program to compile has a `main`");
    // Constants are computed even if nothing uses them, because their value may print or fail.
    for (const group of this.user.groups) {
      if (group.kind !== "constant") continue;
      const binding = this.user.bindings.get(group.def)!;
      if (binding.scheme.vars.length === 0)
        this.constants.get(binding)!.at(this.monos.from(binding.scheme.type, new Map()));
    }
    const type = this.monos.from(main.scheme.type, new Map());
    const fn = this.fns.get(main)!.versions.at(type);
    this.finishPending();
    const call: Exp = { kind: "call", fn, args: [] };
    const body =
      fn.result === this.monos.unit ? call : this.prim("print", [this.derived.show(call, fn.result)], this.monos.unit);
    this.globals.sort((a, b) => a.order - b.order);
    return {
      monos: this.monos,
      main: { name: "start", params: [], result: this.monos.unit, body },
      globals: this.globals.map(({ global, value }) => ({ global, value })),
    };
  }

  private finishPending(): void {
    for (let task = this.pending.pop(); task; task = this.pending.pop()) task();
  }

  private declare(checked: Checked, source: Source | undefined): void {
    checked.groups.forEach((group, order) => {
      const base: Context = { checked, source, types: new Map(), env: undefined };
      if (group.kind === "fns") {
        for (const def of group.defs)
          this.fns.set(
            checked.bindings.get(def)!,
            this.versionsOf(def, () => base, this.pending),
          );
        return;
      }
      const binding = checked.bindings.get(group.def)!;
      const versions = new Versions<Global>((type) => {
        const global: Global = { name: group.def.name.text, type };
        const types = this.versionTypes(binding, type, base);
        this.pending.push(() =>
          this.globals.push({ global, value: this.exp(group.def.value, { ...base, types }), order }),
        );
        return global;
      });
      this.constants.set(binding, versions);
    });
  }

  /** The substitution under which a definition gets the type `type`. */
  private versionTypes(binding: Binding, type: Mono, context: Context): Substitution {
    if (binding.scheme.vars.length === 0) return context.types;
    const own = new Map<TypeVar, Mono>();
    matchTypes(binding.scheme.type, type, own);
    // Matching also finds the variables of the surrounding definitions, which have their types already.
    return new Map([...own, ...context.types]);
  }

  private versionsOf(def: ast.FnDef, context: () => Context, pending: (() => void)[], made: Fn[] = []): FnEntry {
    const versions = new Versions<Fn>((type) => {
      if (type.kind !== "fn") throw new Error("a function has a function type");
      if (++this.count > maxFunctions) {
        throw new TooLarge(
          `this program needs more than ${maxFunctions} functions, one for each type they are used at`,
        );
      }
      const fn: Fn = { name: def.name.text, params: [], result: type.result, body: unit };
      made.push(fn);
      pending.push(() => {
        const outer = context();
        const types = this.versionTypes(outer.checked.bindings.get(def)!, type, outer);
        this.fnBody(fn, def.params, def.body, type, { ...outer, types });
      });
      return fn;
    });
    return { kind: "fns", versions };
  }

  private fnBody(
    fn: Fn,
    params: readonly ast.Param[],
    body: ast.Expr,
    type: Mono & { kind: "fn" },
    context: Context,
  ): void {
    fn.params = params.map((p, i) => ({
      name: p.pattern.kind === "name" ? p.pattern.name : "arg",
      type: type.params[i]!,
    }));
    const tests = params.map((p, i) => ({ on: fn.params[i]!, pattern: p.pattern }));
    fn.body = this.decide([{ tests, arm: 0, env: context.env }], context, (clause) =>
      this.exp(body, { ...context, env: clause.env }),
    );
  }

  // Expressions

  private typeOf(node: ast.Expr | ast.Pattern, context: Context): Mono {
    return this.monos.from(context.checked.typeOf.get(node)!, context.types);
  }

  private prim(op: Prim, args: readonly Exp[], type: Mono, span?: Span, context?: Context): Exp {
    const at: Position | undefined = span && context?.source?.position(span.start);
    return at ? { kind: "prim", op, args, type, at } : { kind: "prim", op, args, type };
  }

  private bind(name: string, value: Exp, type: Mono, body: (l: Local) => Exp): Exp {
    const l: Local = { name, type };
    return { kind: "let", local: l, value, body: body(l) };
  }

  private exp(expr: ast.Expr, context: Context): Exp {
    const { monos } = this;
    const go = (e: ast.Expr): Exp => this.exp(e, context);
    switch (expr.kind) {
      case "int":
      case "string":
      case "bool":
        return expr;
      case "float":
        return { kind: "float", value: expr.value };
      case "bad":
        throw new Error("a program with errors cannot be compiled");
      case "var":
        return this.variable(expr, context);
      case "con": {
        const { index, fields } = context.checked.constructors.get(expr)!;
        const type = this.typeOf(expr, context);
        if (fields.length === 0) return { kind: "make", type, index, args: [] };
        return this.wrapper(`${type.key} ${index}`, expr.name, type, (args, result) => ({
          kind: "make",
          type: result,
          index,
          args,
        }));
      }
      case "tuple": {
        if (expr.items.length === 0) return unit;
        return { kind: "make", type: this.typeOf(expr, context), index: 0, args: expr.items.map(go) };
      }
      case "list": {
        const type = this.typeOf(expr, context);
        const end: Exp = expr.rest ? go(expr.rest) : { kind: "make", type, index: 0, args: [] };
        return expr.items.reduceRight<Exp>(
          (rest, item) => ({ kind: "make", type, index: 1, args: [go(item), rest] }),
          end,
        );
      }
      case "call":
        return this.call(expr.callee, expr.args.map(go), this.typeOf(expr, context), context);
      case "pipe": {
        const [callee, args] = expr.right.kind === "call" ? [expr.right.callee, expr.right.args] : [expr.right, []];
        const type = this.typeOf(expr, context);
        const first = go(expr.left);
        if (this.isKnown(callee, context)) return this.call(callee, [first, ...args.map(go)], type, context);
        // The value comes first, also before the function if that has to be computed.
        return this.bind("piped", first, this.typeOf(expr.left, context), (l) =>
          this.call(callee, [local(l), ...args.map(go)], type, context),
        );
      }
      case "make":
        return this.make(expr, context);
      case "field": {
        const { index } = context.checked.fields.get(expr)!;
        return { kind: "field", target: go(expr.target), index: 0, field: index, type: this.typeOf(expr, context) };
      }
      case "unary": {
        const operand = go(expr.operand);
        if (expr.op === "!") return this.prim("bool.not", [operand], monos.bool);
        const type = this.typeOf(expr, context);
        return this.prim(type === monos.float ? "float.neg" : "int.neg", [operand], type);
      }
      case "binary":
        return this.binary(expr, context);
      case "if":
        return { kind: "if", condition: go(expr.condition), then: go(expr.then), else: go(expr.else) };
      case "match":
        return this.match(expr, context);
      case "lambda": {
        const type = this.typeOf(expr, context);
        if (type.kind !== "fn") throw new Error("a lambda has a function type");
        const fn: Fn = { name: "lambda", params: [], result: type.result, body: unit };
        this.fnBody(fn, expr.params, expr.body, type, context);
        return { kind: "letFns", fns: [fn], body: { kind: "closure", fn, captured: [], type } };
      }
      case "block":
        return this.block(steps(expr.statements), expr.result, context);
    }
  }

  private lookup(binding: Binding, context: Context): Entry | undefined {
    for (let env = context.env; env; env = env.next) if (env.binding === binding) return env.entry;
    return this.fns.get(binding);
  }

  private variable(expr: ast.VarExpr, context: Context): Exp {
    const binding = context.checked.uses.get(expr)!;
    const type = this.typeOf(expr, context);
    if (binding.kind === "builtin") {
      // A failure is blamed on this place, so another place needs a wrapper of its own.
      const place = context.source ? expr.span.start : "prelude";
      return this.wrapper(`${binding.name} ${type.key} ${place}`, binding.name, type, (args, result) =>
        this.primitive(binding.name as Primitive, args, result, expr.span, context),
      );
    }
    const entry = this.lookup(binding, context);
    switch (entry?.kind) {
      case "local":
        return local(entry.local);
      case "values":
        return local(entry.versions.at(type));
      case "fns":
        return { kind: "closure", fn: entry.versions.at(type), captured: [], type };
      case undefined:
        return { kind: "global", global: this.constants.get(binding)!.at(type) };
    }
  }

  /** A function around something that is not one, for when it is used as a value. */
  private wrapper(key: string, name: string, type: Mono, body: (args: Exp[], result: Mono) => Exp): Exp {
    if (type.kind !== "fn") throw new Error("only functions need a wrapper");
    let fn = this.wrappers.get(key);
    if (!fn) {
      const params = type.params.map((t, i): Local => ({ name: `arg${i}`, type: t }));
      fn = { name, params, result: type.result, body: body(params.map(local), type.result) };
      this.wrappers.set(key, fn);
    }
    return { kind: "closure", fn, captured: [], type };
  }

  /** Whether the function called is known without computing anything. */
  private isKnown(callee: ast.Expr, context: Context): boolean {
    if (callee.kind === "con") return true;
    if (callee.kind !== "var") return false;
    const binding = context.checked.uses.get(callee)!;
    return binding.kind === "builtin" || this.lookup(binding, context)?.kind === "fns";
  }

  private call(callee: ast.Expr, args: Exp[], type: Mono, context: Context): Exp {
    if (callee.kind === "con") {
      return { kind: "make", type, index: context.checked.constructors.get(callee)!.index, args };
    }
    if (callee.kind === "var") {
      const binding = context.checked.uses.get(callee)!;
      if (binding.kind === "builtin")
        return this.primitive(binding.name as Primitive, args, type, callee.span, context);
      const entry = this.lookup(binding, context);
      if (entry?.kind === "fns") return { kind: "call", fn: entry.versions.at(this.typeOf(callee, context)), args };
    }
    return { kind: "callClosure", callee: this.exp(callee, context), args, type };
  }

  private primitive(name: Primitive, args: Exp[], type: Mono, span: Span, context: Context): Exp {
    if (name === "show") {
      const [value] = args;
      return this.bind("shown", value!, this.monoOf(value!), (l) => this.derived.show(local(l), l.type));
    }
    return this.prim(primOf[name], args, type, span, context);
  }

  private monoOf(exp: Exp): Mono {
    return this.derived.typeOf(exp);
  }

  private binary(expr: ast.BinaryExpr, context: Context): Exp {
    const { monos } = this;
    const { op } = expr;
    const left = this.exp(expr.left, context);
    const right = this.exp(expr.right, context);
    const type = this.typeOf(expr.left, context);
    switch (op) {
      case "&&":
        return { kind: "if", condition: left, then: right, else: bool(false) };
      case "||":
        return { kind: "if", condition: left, then: bool(true), else: right };
      case "++":
        return this.prim("string.concat", [left, right], monos.string);
      case "==":
        return this.derived.equal(left, right, type);
      case "!=":
        return this.prim("bool.not", [this.derived.equal(left, right, type)], monos.bool);
      case "%":
        return this.prim("int.rem", [left, right], monos.int, expr.opSpan, context);
      case "+":
      case "-":
      case "*":
      case "/": {
        const name = ({ "+": "add", "-": "sub", "*": "mul", "/": "div" } as const)[op];
        return this.prim(
          type === monos.float ? `float.${name}` : `int.${name}`,
          [left, right],
          type,
          expr.opSpan,
          context,
        );
      }
      default: {
        const name = ({ "<": "lt", "<=": "le", ">": "gt", ">=": "ge" } as const)[op];
        const kind = type === monos.float ? "float" : type === monos.string ? "string" : "int";
        return this.prim(`${kind}.${name}`, [left, right], monos.bool);
      }
    }
  }

  private make(expr: ast.MakeExpr, context: Context): Exp {
    const type = this.typeOf(expr, context);
    const { index, labels } = context.checked.constructors.get(expr)!;
    const fieldTypes = this.monos.constructorFields(type)[index]!;
    const inOrder = !expr.base && expr.fields.every((f, i) => f.label.text === labels![i]);
    if (inOrder) return { kind: "make", type, index, args: expr.fields.map((f) => this.exp(f.value, context)) };
    // The values are computed in the order they are written.
    const values = new Map<string, Local>();
    const make = (base: Local | undefined): Exp => {
      const args = labels!.map((label, i): Exp => {
        const given = values.get(label);
        return given ? local(given) : { kind: "field", target: local(base!), index, field: i, type: fieldTypes[i]! };
      });
      return { kind: "make", type, index, args };
    };
    const fields = (i: number, base: Local | undefined): Exp => {
      const field = expr.fields[i];
      if (!field) return make(base);
      const name = field.label.text;
      return this.bind(name, this.exp(field.value, context), fieldTypes[labels!.indexOf(name)]!, (l) => {
        values.set(name, l);
        return fields(i + 1, base);
      });
    };
    return expr.base
      ? this.bind("base", this.exp(expr.base, context), type, (base) => fields(0, base))
      : fields(0, undefined);
  }

  // Blocks

  private block(rest: ReturnType<typeof steps>, result: ast.Expr, context: Context): Exp {
    const [step, ...later] = rest;
    if (!step) return this.exp(result, context);
    switch (step.kind) {
      case "expr":
        return this.bind("_", this.exp(step.value, context), this.monos.unit, () => this.block(later, result, context));
      case "fns":
        return this.localFns(step.defs, context, (inner) => this.block(later, result, inner));
      case "let": {
        const { pattern, value } = step;
        const binding = pattern.kind === "name" ? context.checked.bindings.get(pattern)! : undefined;
        if (binding && binding.scheme.vars.length > 0) {
          return this.generalValue(binding, value, context, (inner) => this.block(later, result, inner));
        }
        const type = this.typeOf(pattern, context);
        return this.bind(binding?.name ?? "value", this.exp(value, context), type, (l) =>
          this.decide([{ tests: [{ on: l, pattern }], arm: 0, env: context.env }], context, ({ env }) =>
            this.block(later, result, { ...context, env }),
          ),
        );
      }
    }
  }

  private localFns(defs: readonly ast.FnDef[], context: Context, body: (inner: Context) => Exp): Exp {
    const fns: Fn[] = [];
    const pending: (() => void)[] = [];
    let env = context.env;
    let inner = context;
    for (const def of defs) {
      const entry = this.versionsOf(def, () => inner, pending, fns);
      env = { binding: context.checked.bindings.get(def)!, entry, next: env };
    }
    inner = { ...context, env };
    // The code that follows says which versions there have to be, and their bodies may ask for more.
    const following = body(inner);
    for (let task = pending.pop(); task; task = pending.pop()) task();
    return { kind: "letFns", fns, body: following };
  }

  /** A `let` that is used at several types. Computing it involves no work, so there may be several of it. */
  private generalValue(binding: Binding, value: ast.Expr, context: Context, body: (inner: Context) => Exp): Exp {
    const made: { local: Local; value: () => Exp }[] = [];
    const versions = new Versions<Local>((type) => {
      const l: Local = { name: binding.name, type };
      const types = this.versionTypes(binding, type, context);
      made.push({ local: l, value: () => this.exp(value, { ...context, types }) });
      return l;
    });
    const following = body({ ...context, env: { binding, entry: { kind: "values", versions }, next: context.env } });
    return made.reduceRight<Exp>(
      (rest, m) => ({ kind: "let", local: m.local, value: m.value(), body: rest }),
      following,
    );
  }

  // Pattern matching

  private match(expr: ast.MatchExpr, context: Context): Exp {
    const type = this.typeOf(expr, context);
    return this.bind("subject", this.exp(expr.subject, context), this.typeOf(expr.subject, context), (subject) => {
      const clauses = expr.arms.map(({ pattern }, arm) => ({
        tests: [{ on: subject, pattern }],
        arm,
        env: context.env,
      }));
      const guards = expr.arms.map((arm) => arm.guard);

      // An arm can be reached in several ways. Those are found first, so that its body is only made once.
      const ways = expr.arms.map(() => 0);
      this.decide(clauses, context, ({ arm }) => (ways[arm]!++, unit), guards);

      const names = expr.arms.map((arm) => [...boundNames(arm.pattern)]);
      const joins = expr.arms.map((_, i): Join | undefined => {
        if (ways[i]! < 2) return undefined;
        return { name: `case${i}`, params: names[i]!.map((n) => ({ name: n.name, type: this.typeOf(n, context) })) };
      });
      const tree = this.decide(
        clauses,
        context,
        ({ arm, env }) => {
          const join = joins[arm];
          if (!join) return this.exp(expr.arms[arm]!.body, { ...context, env });
          const args = names[arm]!.map((n): Exp => {
            const entry = this.lookup(context.checked.bindings.get(n)!, { ...context, env });
            if (entry?.kind !== "local") throw new Error("a pattern binds locals");
            return local(entry.local);
          });
          return { kind: "jump", join, args, type };
        },
        guards,
      );
      return joins.reduce((body, join, i): Exp => {
        if (!join) return body;
        let env = context.env;
        names[i]!.forEach((n, k) => {
          env = {
            binding: context.checked.bindings.get(n)!,
            entry: { kind: "local", local: join.params[k]! },
            next: env,
          };
        });
        return { kind: "join", join, target: this.exp(expr.arms[i]!.body, { ...context, env }), body };
      }, tree);
    });
  }

  /**
   * Turns clauses into tests that look at each part of a value at most once. It takes something the first
   * clause wants to know, preferably something that others want to know too, and branches on it. The clauses
   * that can still match go on in each branch.
   */
  private decide(
    clauses: readonly Clause[],
    context: Context,
    leaf: (clause: Clause) => Exp,
    guards: readonly (ast.Expr | undefined)[] = [],
  ): Exp {
    const settled = clauses.map((clause) => settle(clause, context.checked));
    const [first, ...others] = settled;
    const go = (rest: readonly Clause[]): Exp => this.decide(rest, context, leaf, guards);
    if (!first) return this.prim("unreachable", [], this.monos.unit);
    if (first.tests.length === 0) {
      const guard = guards[first.arm];
      if (!guard) return leaf(first);
      const condition = this.exp(guard, { ...context, env: first.env });
      return { kind: "if", condition, then: leaf(first), else: go(others) };
    }

    const testOn = (clause: Clause, on: Local): ast.Pattern | undefined =>
      clause.tests.find((t) => t.on === on)?.pattern;
    const interest = ({ on }: { on: Local }): number => others.filter((c) => testOn(c, on)).length;
    const { on, pattern } = first.tests.reduce((best, test) => (interest(test) > interest(best) ? test : best));
    const without = (clause: Clause): Clause => ({ ...clause, tests: clause.tests.filter((t) => t.on !== on) });

    if (pattern.kind === "int" || pattern.kind === "string" || pattern.kind === "bool") {
      const same = (p: ast.Pattern): boolean => "value" in p && p.value === pattern.value;
      const yes = settled.filter((c) => !testOn(c, on) || same(testOn(c, on)!)).map(without);
      const no = settled.filter((c) => !testOn(c, on) || !same(testOn(c, on)!));
      if (pattern.kind === "bool") {
        // What is not one is the other, so the second test is already decided.
        const [then, otherwise] = pattern.value ? [yes, no.map(without)] : [no.map(without), yes];
        return { kind: "if", condition: local(on), then: go(then), else: go(otherwise) };
      }
      const literal: Exp =
        pattern.kind === "int" ? { kind: "int", value: pattern.value } : { kind: "string", value: pattern.value };
      const condition = this.prim(`${pattern.kind}.eq`, [local(on), literal], this.monos.bool);
      return { kind: "if", condition, then: go(yes), else: go(no) };
    }

    const views = new Map(settled.map((c) => [c, viewOf(testOn(c, on), context.checked)]));
    const constructors = this.monos.constructorFields(on.type);
    const inside = (index: number): Exp => {
      const matching = settled.filter((c) => (views.get(c)?.index ?? index) === index);
      const fields = constructors[index]!.map((type, i) => {
        const wanted = matching.some((c) => (views.get(c)?.args[i]?.kind ?? "any") !== "any");
        return wanted ? { name: "field", type } : undefined;
      });
      const body = go(
        matching.map((c) => {
          const args = views.get(c)?.args ?? [];
          const tests = fields.flatMap((f, i) => (f && args[i] ? [{ on: f, pattern: args[i] }] : []));
          return { ...c, tests: [...tests, ...without(c).tests] };
        }),
      );
      return fields.reduceRight<Exp>((rest, f, field) => {
        if (!f) return rest;
        return {
          kind: "let",
          local: f,
          value: { kind: "field", target: local(on), index, field, type: f.type },
          body: rest,
        };
      }, body);
    };
    if (constructors.length === 1) return inside(0);
    const present = [...new Set([...views.values()].flatMap((v) => (v ? [v.index] : [])))].sort((a, b) => a - b);
    const cases = present.map((index) => ({ index, body: inside(index) }));
    const rest = settled.filter((c) => !views.get(c));
    const otherwise = present.length < constructors.length ? go(rest) : undefined;
    return { kind: "switch", on: local(on), cases, otherwise };
  }
}

/** Takes care of the patterns that match everything, so that every test left can fail or has parts. */
function settle(clause: Clause, checked: Checked): Clause {
  let { env } = clause;
  const tests: { on: Local; pattern: ast.Pattern }[] = [];
  for (const { on, pattern: written } of clause.tests) {
    // `[..rest]` is just `rest`.
    let pattern = written;
    while (pattern.kind === "list" && pattern.items.length === 0 && pattern.rest) pattern = pattern.rest;
    if (pattern.kind === "name") {
      env = { binding: checked.bindings.get(pattern)!, entry: { kind: "local", local: on }, next: env };
    } else if (pattern.kind !== "any" && !(pattern.kind === "tuple" && pattern.items.length === 0)) {
      tests.push({ on, pattern });
    }
  }
  return { ...clause, tests, env };
}

/** The constructor a pattern asks for, with the patterns for its fields. */
function viewOf(
  pattern: ast.Pattern | undefined,
  checked: Checked,
): { index: number; args: (ast.Pattern | undefined)[] } | undefined {
  switch (pattern?.kind) {
    case "tuple":
      return { index: 0, args: pattern.items };
    case "list": {
      const [first, ...items] = pattern.items;
      return first ? { index: 1, args: [first, { ...pattern, items }] } : { index: 0, args: [] };
    }
    case "con":
      return { index: checked.constructors.get(pattern)!.index, args: pattern.args };
    case "make": {
      const { index, labels, fields } = checked.constructors.get(pattern)!;
      const args = fields.map((_, i) => pattern.fields.find((f) => f.label.text === labels?.[i])?.pattern);
      return { index, args };
    }
    default:
      return undefined;
  }
}

const primOf: Record<Exclude<Primitive, "show">, Prim> = {
  print: "print",
  fail: "fail",
  to_float: "int.to_float",
  truncate: "float.truncate",
  floor: "float.floor",
  ceiling: "float.ceil",
  sqrt: "float.sqrt",
  bit_and: "int.and",
  bit_or: "int.or",
  bit_xor: "int.xor",
  shift_left: "int.shl",
  shift_right: "int.shr",
  string_length: "string.length",
  substring: "string.slice",
  char_code: "string.code",
  from_char_code: "string.from_code",
  __write: "text.write",
  __written: "text.take",
};
