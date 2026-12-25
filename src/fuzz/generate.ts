import type * as ast from "../syntax/ast.js";
import type { Random } from "./random.js";

/**
 * Makes random programs that have no type errors. It works from the outside in: to make an expression of some
 * type, it picks one of the ways to get such a value and then makes the parts that this needs.
 *
 * Recursion only goes down towards zero, so nearly all programs end soon.
 */
export function generate(random: Random, size = random.int(4, 30)): ast.Program {
  return new Generator(random, size).program();
}

type Type =
  | { kind: "Int" | "Float" | "Bool" | "String" | "Unit" }
  | { kind: "var"; name: string }
  | { kind: "tuple"; items: Type[] }
  | { kind: "list"; item: Type }
  | { kind: "data"; def: Data; args: Type[] }
  | { kind: "fn"; params: Type[]; result: Type };

interface Data {
  name: string;
  params: string[];
  constructors: { name: string; fields: Type[]; labels: string[] | undefined }[];
  /** Whether its values can be compared, which those that contain a function cannot. */
  comparable: boolean;
}

interface Variable {
  name: string;
  type: Type;
  /** For general functions: the type variables that each use may choose. */
  vars: string[];
  /** The first argument counts down to zero, so it has to be small. */
  counts: boolean;
}

/** The names in scope. No two are the same. */
type Env = readonly Variable[];

const span = { start: 0, end: 0 };
const Int: Type = { kind: "Int" };
const Float: Type = { kind: "Float" };
const Bool: Type = { kind: "Bool" };
const Str: Type = { kind: "String" };
const Unit: Type = { kind: "Unit" };

const int = (value: number | bigint): ast.Expr => ({ kind: "int", value: BigInt(value), span });
const name = (text: string): ast.Name => ({ text, span });
const variable = (text: string): ast.Expr => ({ kind: "var", name: text, span });
const call = (callee: string, ...args: ast.Expr[]): ast.Expr => ({
  kind: "call",
  callee: variable(callee),
  args,
  span,
});
const any: ast.Pattern = { kind: "any", span };

const localNames = ["a", "b", "c", "x", "y", "z", "n", "item", "other", "value"];

class Generator {
  private readonly data: Data[] = [];
  private count = 0;

  constructor(
    private readonly random: Random,
    private readonly size: number,
  ) {}

  program(): ast.Program {
    const { random } = this;
    for (let i = random.int(0, 3); i > 0; i--) this.data.push(this.makeData());
    const definitions: ast.Definition[] = this.data.map((d) => this.typeDef(d));
    let env: Env = [];
    for (let i = random.int(1, 6); i > 0; i--) {
      if (random.chance(0.25)) {
        const type = this.type(2);
        const def = name(this.fresh("value"));
        definitions.push({
          kind: "constant",
          name: def,
          type: this.annotate(type),
          value: this.expr(type, env, this.size / 2),
          span,
        });
        env = [...env, { name: def.text, type, vars: [], counts: false }];
      } else {
        const made = this.functions(env, this.size);
        definitions.push(...made.defs);
        env = [...env, ...made.variables];
      }
    }
    const statements: ast.Statement[] = random.many(1, 4, () => ({
      kind: "expr",
      value: this.print(env, this.size),
      span,
    }));
    const result = random.chance(0.5) ? this.expr(this.type(2), env, this.size) : this.print(env, this.size);
    const body: ast.Expr = { kind: "block", statements, result, span };
    definitions.push({ kind: "fn", name: name("main"), params: [], result: undefined, body, span });
    return { definitions };
  }

  private fresh(prefix: string): string {
    return `${prefix}${++this.count}`;
  }

  private print(env: Env, size: number): ast.Expr {
    return call("print", call("show", this.expr(this.type(2), env, size)));
  }

  // Types

  private makeData(): Data {
    const { random } = this;
    const def: Data = {
      name: this.fresh("Type"),
      params: random.pick([[], [], ["a"], ["a", "b"]]),
      constructors: [],
      comparable: true,
    };
    const vars = def.params.map((p): Type => ({ kind: "var", name: p }));
    const self: Type = { kind: "data", def, args: vars };
    const labelled = random.chance(0.3);
    const count = labelled ? random.pick([1, 1, 2]) : random.int(1, 5);
    for (let i = 0; i < count; i++) {
      const fields = random.many(labelled ? 1 : 0, 3, () => {
        // The first constructor does not contain the type itself, so that there is a way to make a value.
        if (i > 0 && random.chance(0.3)) return random.chance(0.2) ? ({ kind: "list", item: self } as Type) : self;
        if (vars.length > 0 && random.chance(0.5)) return random.pick(vars);
        const type = this.type(1);
        if (!this.isComparable(type)) def.comparable = false;
        return type;
      });
      const labels = labelled ? fields.map(() => this.fresh("field")) : undefined;
      def.constructors.push({ name: this.fresh("Case"), fields, labels });
    }
    return def;
  }

  private typeDef(def: Data): ast.TypeDef {
    return {
      kind: "type",
      name: name(def.name),
      params: def.params.map(name),
      constructors: def.constructors.map((c) => ({
        name: name(c.name),
        fields: c.fields.map((type, i) => ({ label: c.labels && name(c.labels[i]!), type: this.annotate(type) })),
        span,
      })),
      span,
    };
  }

  private type(depth: number, comparable = false): Type {
    const { random } = this;
    const simple = (): Type => random.pick([Int, Int, Float, Bool, Str, Unit]);
    if (depth <= 0 || random.chance(0.45)) return simple();
    const inner = (): Type => this.type(depth - 1, comparable);
    const data = comparable ? this.data.filter((d) => d.comparable) : this.data;
    return random.weighted<() => Type>([
      [2, () => ({ kind: "tuple", items: [inner(), inner(), ...(random.chance(0.2) ? [inner()] : [])] })],
      [3, () => ({ kind: "list", item: inner() })],
      [comparable ? 0 : 1, () => ({ kind: "fn", params: random.many(0, 2, inner), result: inner() })],
      [
        data.length > 0 ? 4 : 0,
        () => {
          const def = random.pick(data);
          return { kind: "data", def, args: def.params.map(() => this.type(depth - 1, true)) };
        },
      ],
    ])();
  }

  private isComparable(type: Type): boolean {
    switch (type.kind) {
      case "fn":
        return false;
      case "tuple":
        return type.items.every((t) => this.isComparable(t));
      case "list":
        return this.isComparable(type.item);
      case "data":
        return type.def.comparable && type.args.every((t) => this.isComparable(t));
      default:
        return true;
    }
  }

  private annotate(type: Type): ast.TypeExpr {
    switch (type.kind) {
      case "var":
        return { kind: "variable", name: type.name, span };
      case "Unit":
        return { kind: "tuple", items: [], span };
      case "tuple":
        return { kind: "tuple", items: type.items.map((t) => this.annotate(t)), span };
      case "list":
        return { kind: "named", name: "List", args: [this.annotate(type.item)], span };
      case "data":
        return { kind: "named", name: type.def.name, args: type.args.map((t) => this.annotate(t)), span };
      case "fn":
        return {
          kind: "function",
          params: type.params.map((t) => this.annotate(t)),
          result: this.annotate(type.result),
          span,
        };
      default:
        return { kind: "named", name: type.kind, args: [], span };
    }
  }

  // Functions

  /** One function, or two that call each other. */
  private functions(env: Env, size: number, inside = false): { defs: ast.FnDef[]; variables: Variable[] } {
    const { random } = this;
    const recursive = random.chance(0.4);
    const count = recursive && random.chance(0.3) ? 2 : 1;
    const variables = Array.from({ length: count }, (): Variable => {
      const vars = random.pick([[], [], ["a"], ["a", "b"]]).map((v) => (inside ? this.fresh(v) : v));
      const pickType = (): Type =>
        vars.length > 0 && random.chance(0.5) ? { kind: "var", name: random.pick(vars) } : this.type(1);
      const params = random.many(recursive ? 0 : 1, 3, pickType);
      const result = random.chance(0.6) ? pickType() : params.length > 0 ? random.pick(params) : this.type(1);
      // A result that no parameter mentions could not be made for every type.
      const safe = this.canMake(result, params) ? result : this.type(1);
      const type: Type = { kind: "fn", params: recursive ? [Int, ...params] : params, result: safe };
      return { name: this.fresh("f"), type, vars, counts: recursive };
    });
    const defs = variables.map((v): ast.FnDef => {
      const { params, result } = v.type as Type & { kind: "fn" };
      const names = params.map((_, i) =>
        recursive && i === 0 ? "count" : random.chance(0.5) ? random.pick(localNames) : this.fresh("p"),
      );
      const distinct = names.map((n, i) => (names.indexOf(n) === i ? n : this.fresh("p")));
      const locals = params.map((type, i): Variable => ({ name: distinct[i]!, type, vars: [], counts: false }));
      const inner = extend(env, locals);
      const body = recursive ? this.recursion(result, inner, v, variables, size) : this.expr(result, inner, size);
      return {
        kind: "fn",
        name: name(v.name),
        params: distinct.map((n, i) => ({ pattern: { kind: "name", name: n, span }, type: this.annotate(params[i]!) })),
        result: this.annotate(result),
        body,
        span,
      };
    });
    return { defs, variables };
  }

  private canMake(type: Type, from: readonly Type[]): boolean {
    switch (type.kind) {
      case "var":
        return from.some((t) => t.kind === "var" && t.name === type.name);
      case "tuple":
        return type.items.every((t) => this.canMake(t, from));
      case "data":
        return type.args.every((t) => this.canMake(t, from));
      case "fn":
        return this.canMake(type.result, from);
      default:
        return true;
    }
  }

  private recursion(result: Type, env: Env, self: Variable, group: readonly Variable[], size: number): ast.Expr {
    const { random } = this;
    const next: ast.Expr = { kind: "binary", op: "-", opSpan: span, left: variable("count"), right: int(1), span };
    const fits = (v: Variable): boolean =>
      v.type.kind === "fn" && sameType(v.type.result, result) && (v === self || v.vars.length === 0);
    const candidates = group.filter(fits);
    const target = candidates.length > 0 ? random.pick(candidates) : undefined;
    const step = (): ast.Expr => {
      if (!target) return this.expr(result, env, size / 2);
      const { params } = target.type as Type & { kind: "fn" };
      const again: ast.Expr = {
        kind: "call",
        callee: variable(target.name),
        args: [next, ...params.slice(1).map((p) => this.expr(p, env, size / 4))],
        span,
      };
      if (random.chance(0.5)) return again;
      const rest = this.fresh("rest");
      const inner = [...env, { name: rest, type: result, vars: [], counts: false }];
      return {
        kind: "block",
        statements: [{ kind: "let", pattern: { kind: "name", name: rest, span }, type: undefined, value: again, span }],
        result: this.expr(result, inner, size / 2),
        span,
      };
    };
    const condition: ast.Expr = {
      kind: "binary",
      op: "<=",
      opSpan: span,
      left: variable("count"),
      right: int(0),
      span,
    };
    return { kind: "if", condition, then: this.expr(result, env, size / 4), else: step(), span };
  }

  // Expressions

  private expr(type: Type, env: Env, size: number): ast.Expr {
    const { random } = this;
    const matching = env.filter((v) => v.vars.length === 0 && !v.counts && sameType(v.type, type));
    if (size < 2)
      return matching.length > 0 && random.chance(0.7)
        ? variable(random.pick(matching).name)
        : this.simplest(type, env);
    const half = size / 2;
    const callable = env.flatMap((v) => {
      const use = this.instantiate(v, type);
      return use ? [{ name: v.name, params: use, counts: v.counts }] : [];
    });
    const readable = env.flatMap((v) => {
      if (v.type.kind !== "data" || v.vars.length > 0 || v.type.def.constructors.length > 1) return [];
      const { def, args } = v.type;
      const { fields, labels } = def.constructors[0]!;
      const map = new Map(def.params.map((p, i) => [p, args[i]!]));
      return (labels ?? [])
        .filter((_, i) => sameType(fill(fields[i]!, map), type))
        .map((label) => ({ name: v.name, label }));
    });
    return random.weighted<() => ast.Expr>([
      [5, () => this.build(type, env, size)],
      [matching.length > 0 ? 5 : 0, () => variable(random.pick(matching).name)],
      [
        readable.length > 0 ? 4 : 0,
        () => {
          const { name: target, label } = random.pick(readable);
          return { kind: "field", target: variable(target), label: name(label), span };
        },
      ],
      [
        callable.length > 0 ? 5 : 0,
        () => {
          const { name: callee, params, counts } = random.pick(callable);
          const args = params.map((p, i) =>
            counts && i === 0 ? int(random.int(0, 5)) : this.expr(p, env, half / params.length),
          );
          return this.apply(variable(callee), args);
        },
      ],
      [
        2,
        () => ({
          kind: "if",
          condition: this.expr(Bool, env, half / 2),
          then: this.expr(type, env, half),
          else: this.expr(type, env, half),
          span,
        }),
      ],
      [3, () => this.match(type, env, size)],
      [3, () => this.block(type, env, size)],
      [
        1,
        () => {
          const params = random.many(0, 2, () => this.type(1));
          const lambda = this.lambda({ kind: "fn", params, result: type }, env, half);
          return this.apply(
            lambda,
            params.map((p) => this.expr(p, env, half / 2)),
          );
        },
      ],
      [0.05, () => call("fail", this.expr(Str, env, 1))],
    ])();
  }

  /** A call, sometimes written with `|>`. */
  private apply(callee: ast.Expr, args: ast.Expr[]): ast.Expr {
    const [first, ...rest] = args;
    if (!first || !this.random.chance(0.2)) return { kind: "call", callee, args, span };
    const right: ast.Expr =
      rest.length > 0 || callee.kind === "lambda" ? { kind: "call", callee, args: rest, span } : callee;
    return { kind: "pipe", left: first, right, span };
  }

  /** If calling `v` can give a `type`: the types of the arguments it then takes. */
  private instantiate(v: Variable, type: Type): Type[] | undefined {
    if (v.type.kind !== "fn") return undefined;
    const map = new Map<string, Type>();
    if (!matches(v.type.result, type, new Set(v.vars), map)) return undefined;
    for (const [, chosen] of map) if (!this.isComparable(chosen)) return undefined;
    for (const free of v.vars) if (!map.has(free)) map.set(free, this.type(1, true));
    return v.type.params.map((p) => fill(p, map));
  }

  /** A value that takes as little as possible to write. */
  private simplest(type: Type, env: Env): ast.Expr {
    const { random } = this;
    switch (type.kind) {
      case "Int":
        return int(
          random.weighted<() => number | bigint>([
            [10, () => random.int(-3, 9)],
            [1, () => random.int(-1e9, 1e9)],
            [0.3, () => random.pick([2n ** 63n - 1n, -(2n ** 63n)])],
          ])(),
        );
      case "Float": {
        const value = random.pick([0, 1, -1, 0.5, 2.25, -0.1, 1e10, 1e-7, 123.456]) * random.pick([1, 1, 3]);
        const text = String(value);
        return { kind: "float", value, text: /[.e]/.test(text) ? text : `${text}.0`, span };
      }
      case "Bool":
        return { kind: "bool", value: random.chance(0.5), span };
      case "String":
        return {
          kind: "string",
          value: random.pick(["", "a", "b", "lark", "two words", 'quote " and \\', "line\nbreak", "🐦", "\u0001"]),
          span,
        };
      case "Unit":
        return { kind: "tuple", items: [], span };
      case "tuple":
        return { kind: "tuple", items: type.items.map((t) => this.simplest(t, env)), span };
      case "list":
        return { kind: "list", items: [], rest: undefined, span };
      case "data": {
        const map = new Map(type.def.params.map((p, i) => [p, type.args[i]!]));
        return this.construct(type, 0, (field) => this.simplest(fill(field, map), env));
      }
      case "fn":
        return this.lambda(type, env, 0);
      case "var": {
        const known = env.filter((v) => v.vars.length === 0 && sameType(v.type, type));
        // In a general function the value may only be there as a part of something that is out of reach.
        return known.length > 0
          ? variable(random.pick(known).name)
          : call("fail", { kind: "string", value: "no value", span });
      }
    }
  }

  private construct(type: Type & { kind: "data" }, index: number, make: (field: Type) => ast.Expr): ast.Expr {
    const constructor = type.def.constructors[index]!;
    const { fields, labels } = constructor;
    const con: ast.Expr = { kind: "con", name: constructor.name, span };
    if (fields.length === 0) return con;
    if (!labels || this.random.chance(0.3)) return { kind: "call", callee: con, args: fields.map(make), span };
    const given = fields.map((f, i) => ({ label: name(labels[i]!), value: make(f) }));
    return {
      kind: "make",
      name: name(constructor.name),
      base: undefined,
      fields: this.random.chance(0.3) ? given.reverse() : given,
      span,
    };
  }

  /** Puts a value together with the operations of its type. */
  private build(type: Type, env: Env, size: number): ast.Expr {
    const { random } = this;
    const go = (t: Type, share = 2): ast.Expr => this.expr(t, env, size / share - 1);
    const binary = (op: ast.BinaryOp, t: Type): ast.Expr => ({
      kind: "binary",
      op,
      opSpan: span,
      left: go(t),
      right: go(t),
      span,
    });
    const simple = (): ast.Expr => this.simplest(type, env);
    switch (type.kind) {
      case "Int":
        return random.weighted<() => ast.Expr>([
          [2, simple],
          [5, () => binary(random.pick(["+", "-", "*"]), Int)],
          // Mostly by something other than zero, or few programs would get far.
          [
            1,
            () => ({
              kind: "binary",
              op: random.pick(["/", "%"]),
              opSpan: span,
              left: go(Int),
              right: random.chance(0.8) ? int(random.pick([-7, -1, 2, 3, 10])) : go(Int),
              span,
            }),
          ],
          [
            1,
            () => {
              const operand = go(Int);
              return operand.kind === "int" ? operand : { kind: "unary", op: "-", operand, span };
            },
          ],
          [
            1,
            () =>
              call(
                random.pick(["bit_and", "bit_or", "bit_xor", "shift_left", "shift_right", "min", "max"]),
                go(Int),
                go(Int),
              ),
          ],
          [1, () => call("string_length", go(Str))],
          [1, () => call("truncate", go(Float))],
          [1, () => call("length", go({ kind: "list", item: this.type(1) }))],
          [1, () => call("sum", go({ kind: "list", item: Int }))],
        ])();
      case "Float":
        return random.weighted<() => ast.Expr>([
          [2, simple],
          [5, () => binary(random.pick(["+", "-", "*", "/"]), Float)],
          [1, () => call("to_float", go(Int))],
          [1, () => call(random.pick(["floor", "ceiling", "sqrt", "abs", "round"]), go(Float))],
        ])();
      case "Bool":
        return random.weighted<() => ast.Expr>([
          [1, simple],
          [2, () => binary(random.pick(["&&", "||"]), Bool)],
          [1, () => ({ kind: "unary", op: "!", operand: go(Bool), span })],
          [3, () => binary(random.pick(["<", "<=", ">", ">="]), random.pick([Int, Float, Str]))],
          [3, () => binary(random.pick(["==", "!="]), this.type(2, true))],
        ])();
      case "String":
        return random.weighted<() => ast.Expr>([
          [2, simple],
          [3, () => binary("++", Str)],
          [3, () => call("show", go(this.type(2)))],
          [1, () => call("substring", go(Str), go(Int, 4), go(Int, 4))],
          [1, () => call("join", go({ kind: "list", item: Str }), go(Str, 4))],
        ])();
      case "Unit":
        return size > 6 && random.chance(0.5) ? this.print(env, size / 2) : simple();
      case "tuple":
        return { kind: "tuple", items: type.items.map((t) => go(t, type.items.length)), span };
      case "list":
        return this.buildList(type, env, size);
      case "data": {
        const map = new Map(type.def.params.map((p, i) => [p, type.args[i]!]));
        const index = random.int(0, type.def.constructors.length - 1);
        const { fields, labels, name: constructor } = type.def.constructors[index]!;
        if (labels && type.def.constructors.length === 1 && random.chance(0.3)) {
          const changed = fields.flatMap((f, i) =>
            random.chance(0.4) ? [{ label: name(labels[i]!), value: go(fill(f, map), 3) }] : [],
          );
          return { kind: "make", name: name(constructor), base: go(type), fields: changed, span };
        }
        return this.construct(type, index, (field) => go(fill(field, map), fields.length + 1));
      }
      case "fn":
        return this.lambda(type, env, size);
      case "var":
        return simple();
    }
  }

  private buildList(type: Type & { kind: "list" }, env: Env, size: number): ast.Expr {
    const { random } = this;
    const go = (t: Type, share = 3): ast.Expr => this.expr(t, env, size / share - 1);
    const from = this.type(1);
    const list: Type = { kind: "list", item: from };
    return random.weighted<() => ast.Expr>([
      [
        4,
        () => {
          const items = random.many(0, 4, () => go(type.item, 5));
          return { kind: "list", items, rest: items.length > 0 && random.chance(0.4) ? go(type) : undefined, span };
        },
      ],
      [2, () => call("map", go(list), go({ kind: "fn", params: [from], result: type.item }))],
      [1, () => call("filter", go(type), go({ kind: "fn", params: [type.item], result: Bool }))],
      [1, () => call("fold", go(list), go(type), go({ kind: "fn", params: [type, from], result: type }))],
      [1, () => call(random.pick(["take", "drop"]), go(type), go(Int))],
      [1, () => call("append", go(type), go(type))],
      [1, () => call("reverse", go(type))],
      [type.item.kind === "Int" ? 2 : 0, () => call("range", int(random.int(-2, 3)), int(random.int(0, 12)))],
      [
        type.item.kind === "Int" || type.item.kind === "Float" || type.item.kind === "String" ? 1 : 0,
        () => call("sort", go(type)),
      ],
    ])();
  }

  private lambda(type: Type & { kind: "fn" }, env: Env, size: number): ast.Expr {
    const bound: Variable[] = [];
    const patterns = type.params.map((t) => this.pattern(t, 1, true, bound));
    const body = this.expr(type.result, extend(env, bound), size);
    const params = patterns.map((pattern, i) => ({ pattern, type: this.annotate(type.params[i]!) }));
    return { kind: "lambda", params, body, span };
  }

  private block(type: Type, env: Env, size: number): ast.Expr {
    const { random } = this;
    const statements: ast.Statement[] = [];
    let inner = env;
    for (let i = random.int(1, 3); i > 0; i--) {
      random.weighted<() => void>([
        [
          5,
          () => {
            const t = this.type(2);
            const bound: Variable[] = [];
            const pattern = this.pattern(t, 1, true, bound);
            const value = this.expr(t, inner, size / 3);
            statements.push({
              kind: "let",
              pattern,
              type: random.chance(0.7) || !isPlain(t) ? this.annotate(t) : undefined,
              value,
              span,
            });
            inner = extend(inner, bound);
          },
        ],
        [
          2,
          () => {
            const { defs, variables } = this.functions(inner, size / 3, true);
            statements.push(...defs);
            inner = [...inner, ...variables];
          },
        ],
        [2, () => statements.push({ kind: "expr", value: this.print(inner, size / 4), span })],
      ])();
    }
    return { kind: "block", statements, result: this.expr(type, inner, size / 2), span };
  }

  // Patterns

  private match(type: Type, env: Env, size: number): ast.Expr {
    const { random } = this;
    const subjectType = random.pick([
      () => this.type(2),
      () => this.type(2),
      () =>
        random.pick(
          env
            .filter((v) => v.vars.length === 0 && v.type.kind !== "fn")
            .map((v) => v.type)
            .concat([Int]),
        ),
    ])();
    const subject = this.expr(subjectType, env, size / 3);
    const arm = (make: (bound: Variable[]) => ast.Pattern, guarded = false): ast.Arm => {
      const bound: Variable[] = [];
      const pattern = make(bound);
      const inner = extend(env, bound);
      const guard = guarded ? this.expr(Bool, inner, size / 8) : undefined;
      return { pattern, guard, body: this.expr(type, inner, size / 3), span };
    };
    const arms = random.many(0, 4, () =>
      arm((bound) => this.pattern(subjectType, 2, false, bound), random.chance(0.2)),
    );
    if (subjectType.kind === "data" && random.chance(0.5)) {
      // Every constructor once, so that no case for the rest is needed.
      const { constructors } = subjectType.def;
      arms.push(...constructors.map((_, i) => arm((bound) => this.constructorPattern(subjectType, i, 0, true, bound))));
    } else if (subjectType.kind === "list" && random.chance(0.5)) {
      const { item } = subjectType;
      arms.push(
        arm(() => ({ kind: "list", items: [], rest: undefined, span })),
        arm((bound) => {
          const first = this.pattern(item, 0, true, bound);
          return { kind: "list", items: [first], rest: this.pattern(subjectType, 0, true, bound), span };
        }),
      );
    } else {
      arms.push(arm((bound) => this.pattern(subjectType, 0, true, bound)));
    }
    return { kind: "match", subject, arms, span };
  }

  /** Makes a pattern and adds the names it binds to `bound`. With `total`, it fits every value. */
  private pattern(type: Type, depth: number, total: boolean, bound: Variable[]): ast.Pattern {
    const { random } = this;
    const simple = (): ast.Pattern => {
      const chosen = random.pick(localNames);
      if (random.chance(0.3) || bound.some((v) => v.name === chosen)) return any;
      bound.push({ name: chosen, type, vars: [], counts: false });
      return { kind: "name", name: chosen, span };
    };
    if (depth <= 0 || random.chance(0.3)) return simple();
    switch (type.kind) {
      case "Int":
        return total ? simple() : { kind: "int", value: BigInt(random.int(-1, 4)), span };
      case "Bool":
        return total ? simple() : { kind: "bool", value: random.chance(0.5), span };
      case "String":
        return total ? simple() : { kind: "string", value: random.pick(["", "a", "lark"]), span };
      case "Unit":
        return { kind: "tuple", items: [], span };
      case "tuple":
        return { kind: "tuple", items: type.items.map((t) => this.pattern(t, depth - 1, total, bound)), span };
      case "list": {
        if (total) return simple();
        const items = random.many(0, 3, () => this.pattern(type.item, depth - 1, false, bound));
        const rest = items.length > 0 && random.chance(0.6) ? this.pattern(type, 0, true, bound) : undefined;
        return { kind: "list", items, rest, span };
      }
      case "data": {
        const count = type.def.constructors.length;
        return total && count > 1
          ? simple()
          : this.constructorPattern(type, random.int(0, count - 1), depth - 1, total, bound);
      }
      default:
        return simple();
    }
  }

  private constructorPattern(
    type: Type & { kind: "data" },
    index: number,
    depth: number,
    total: boolean,
    bound: Variable[],
  ): ast.Pattern {
    const { random } = this;
    const { fields, labels, name: constructor } = type.def.constructors[index]!;
    const map = new Map(type.def.params.map((p, i) => [p, type.args[i]!]));
    if (fields.length === 0) return { kind: "con", name: name(constructor), args: [], span };
    if (random.chance(0.15)) return { kind: "make", name: name(constructor), fields: [], rest: true, span };
    const make = (field: Type): ast.Pattern => this.pattern(fill(field, map), depth, total, bound);
    if (!labels || random.chance(0.3)) return { kind: "con", name: name(constructor), args: fields.map(make), span };
    const given = fields.flatMap((f, i) => (random.chance(0.7) ? [{ label: name(labels[i]!), pattern: make(f) }] : []));
    return { kind: "make", name: name(constructor), fields: given, rest: given.length < fields.length, span };
  }
}

function extend(env: Env, bound: readonly Variable[]): Env {
  return [...env.filter((v) => !bound.some((b) => b.name === v.name)), ...bound];
}

function isPlain(type: Type): boolean {
  return type.kind !== "data" && type.kind !== "fn" && type.kind !== "tuple" && type.kind !== "list";
}

function sameType(a: Type, b: Type): boolean {
  return matches(a, b, new Set(), new Map());
}

/** Whether `pattern` can become `type` by choosing its `vars`. The choice is written into `map`. */
function matches(pattern: Type, type: Type, vars: ReadonlySet<string>, map: Map<string, Type>): boolean {
  const all = (a: readonly Type[], b: readonly Type[]): boolean =>
    a.length === b.length && a.every((t, i) => matches(t, b[i]!, vars, map));
  if (pattern.kind === "var" && vars.has(pattern.name)) {
    const chosen = map.get(pattern.name);
    if (chosen) return sameType(chosen, type);
    map.set(pattern.name, type);
    return true;
  }
  switch (pattern.kind) {
    case "var":
      return type.kind === "var" && type.name === pattern.name;
    case "tuple":
      return type.kind === "tuple" && all(pattern.items, type.items);
    case "list":
      return type.kind === "list" && matches(pattern.item, type.item, vars, map);
    case "data":
      return type.kind === "data" && type.def === pattern.def && all(pattern.args, type.args);
    case "fn":
      return type.kind === "fn" && all([...pattern.params, pattern.result], [...type.params, type.result]);
    default:
      return type.kind === pattern.kind;
  }
}

function fill(type: Type, map: ReadonlyMap<string, Type>): Type {
  const go = (t: Type): Type => fill(t, map);
  switch (type.kind) {
    case "var":
      return map.get(type.name) ?? type;
    case "tuple":
      return { kind: "tuple", items: type.items.map(go) };
    case "list":
      return { kind: "list", item: go(type.item) };
    case "data":
      return { ...type, args: type.args.map(go) };
    case "fn":
      return { kind: "fn", params: type.params.map(go), result: go(type.result) };
    default:
      return type;
  }
}
