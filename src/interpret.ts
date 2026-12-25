import type { CheckResult } from "./check/check.js";
import type { Group } from "./check/infer.js";
import { type Primitive, prelude, primitives } from "./check/prelude.js";
import { RuntimeError, formatFloat } from "./host.js";
import type { Expr, FnDef, Param, Pattern, Program } from "./syntax/ast.js";
import { quote } from "./syntax/lexer.js";
import type { Position, Source, Span } from "./syntax/source.js";

/**
 * A second implementation of the language, used to test the compiler. It walks the syntax tree and knows
 * nothing about types: a value carries what is needed to tell what it is. It is written to be obviously right
 * and shares no code with the compiler behind the type checker, so the two are unlikely to be wrong in the
 * same way.
 */

type Value = bigint | number | string | boolean | Tuple | Data | Closure;

class Tuple {
  constructor(readonly items: readonly Value[]) {}
}
/** Lists are data too, made of `[]` and `::`. */
class Data {
  constructor(
    readonly name: string,
    readonly fields: readonly Value[],
    readonly labels?: readonly string[],
  ) {}
}
class Closure {
  constructor(readonly code: (args: readonly Value[]) => Value | TailCall) {}
}
/** A built-in function before a program names it. The place where that happens is blamed if it fails. */
class Builtin extends Closure {
  constructor(readonly at: (position: Position | undefined) => Closure) {
    super(at(undefined).code);
  }
}
/** What a function returns when the last thing it does is a call. The caller makes the call, so the stack stays flat. */
class TailCall {
  constructor(
    readonly callee: Closure,
    readonly args: readonly Value[],
  ) {}
}

/** The program took more steps than it was given. */
export class OutOfSteps extends Error {}

const nothing = new Tuple([]);
const nil = new Data("[]", []);
const cons = (head: Value, tail: Value): Data => new Data("::", [head, tail]);

/** What is the same throughout a program. */
interface Globals {
  readonly constructors: ReadonlyMap<string, { arity: number; labels: string[] | undefined }>;
  /** Undefined for the prelude, which no message points into. */
  readonly source: Source | undefined;
}

class Scope {
  private readonly values = new Map<string, Value>();

  constructor(
    readonly globals: Globals,
    private readonly parent?: Scope,
  ) {}

  inner(): Scope {
    return new Scope(this.globals, this);
  }

  set(name: string, value: Value): void {
    this.values.set(name, value);
  }

  get(name: string): Value {
    const value = this.values.get(name) ?? this.parent?.get(name);
    if (value === undefined) throw new Error(`\`${name}\` has no value`);
    return value;
  }
}

/** Runs a program that has no errors. `print` gets each line it prints. */
export function interpret(
  result: CheckResult,
  source: Source,
  print: (line: string) => void,
  maxSteps = Infinity,
): void {
  new Interpreter(print, maxSteps).run(result, source);
}

class Interpreter {
  private steps = 0;
  private text = "";

  constructor(
    private readonly print: (line: string) => void,
    private readonly maxSteps: number,
  ) {}

  run(result: CheckResult, source: Source): void {
    const builtins = new Scope({ constructors: new Map(), source: undefined });
    for (const name of primitives)
      builtins.set(name, new Builtin((at) => new Closure((args) => this.runBuiltin(name, args, at))));
    const inner = this.definitions(prelude().program, prelude().groups, builtins, undefined);
    const program = this.definitions(result.program, result.checked.groups, inner, source);
    const value = this.call(program.get("main"), []);
    if (!(value instanceof Tuple && value.items.length === 0)) this.print(show(value));
  }

  private definitions(program: Program, groups: readonly Group[], outer: Scope, source: Source | undefined): Scope {
    const constructors = new Map(outer.globals.constructors);
    for (const def of program.definitions) {
      if (def.kind !== "type") continue;
      for (const { name, fields } of def.constructors) {
        const labels = fields.flatMap((f) => (f.label ? [f.label.text] : []));
        constructors.set(name.text, { arity: fields.length, labels: labels.length > 0 ? labels : undefined });
      }
    }
    const scope = new Scope({ constructors, source }, outer);
    for (const group of groups) {
      if (group.kind === "constant") scope.set(group.def.name.text, this.eval(group.def.value, scope));
      else for (const def of group.defs) scope.set(def.name.text, this.closure(def.params, def.body, scope));
    }
    return scope;
  }

  // Functions

  private closure(params: readonly Param[], body: Expr, scope: Scope): Closure {
    return new Closure((args) => {
      const inner = scope.inner();
      params.forEach((p, i) => this.bind(p.pattern, args[i]!, inner));
      return this.tail(body, inner);
    });
  }

  private call(callee: Value, args: readonly Value[]): Value {
    let result = (callee as Closure).code(args);
    while (result instanceof TailCall) result = result.callee.code(result.args);
    return result;
  }

  // Expressions

  private eval(expr: Expr, scope: Scope): Value {
    const result = this.tail(expr, scope);
    return result instanceof TailCall ? this.call(result.callee, result.args) : result;
  }

  /** Evaluates an expression up to a call in tail position. */
  private tail(expr: Expr, scope: Scope): Value | TailCall {
    if (++this.steps > this.maxSteps) throw new OutOfSteps("too many steps");
    const go = (e: Expr): Value => this.eval(e, scope);
    switch (expr.kind) {
      case "int":
      case "float":
      case "string":
      case "bool":
        return expr.value;
      case "bad":
        throw new Error("a program with errors cannot run");
      case "var": {
        const value = scope.get(expr.name);
        return value instanceof Builtin ? value.at(this.position(expr.span, scope)) : value;
      }
      case "con": {
        const { arity, labels } = scope.globals.constructors.get(expr.name)!;
        return arity === 0 ? new Data(expr.name, []) : new Closure((args) => new Data(expr.name, args, labels));
      }
      case "tuple":
        return new Tuple(expr.items.map(go));
      case "list": {
        const items = expr.items.map(go);
        return items.reduceRight<Value>((rest, item) => cons(item, rest), expr.rest ? go(expr.rest) : nil);
      }
      case "call": {
        const callee = go(expr.callee) as Closure;
        return new TailCall(callee, expr.args.map(go));
      }
      case "pipe": {
        const first = go(expr.left);
        const [target, args] = expr.right.kind === "call" ? [expr.right.callee, expr.right.args] : [expr.right, []];
        const callee = go(target) as Closure;
        return new TailCall(callee, [first, ...args.map(go)]);
      }
      case "make": {
        const { labels } = scope.globals.constructors.get(expr.name.text)!;
        const base = expr.base && (go(expr.base) as Data);
        const given = new Map(expr.fields.map((f) => [f.label.text, go(f.value)]));
        return new Data(
          expr.name.text,
          labels!.map((label, i) => given.get(label) ?? base!.fields[i]!),
          labels,
        );
      }
      case "field": {
        const target = go(expr.target) as Data;
        return target.fields[target.labels!.indexOf(expr.label.text)]!;
      }
      case "unary": {
        const operand = go(expr.operand);
        if (expr.op === "!") return !operand;
        return typeof operand === "bigint" ? wrap(-operand) : -(operand as number);
      }
      case "binary":
        if (expr.op === "&&") return go(expr.left) ? this.tail(expr.right, scope) : false;
        if (expr.op === "||") return go(expr.left) ? true : this.tail(expr.right, scope);
        return this.binary(expr.op, go(expr.left), go(expr.right), this.position(expr.opSpan, scope));
      case "if":
        return this.tail(go(expr.condition) ? expr.then : expr.else, scope);
      case "match": {
        const subject = go(expr.subject);
        for (const arm of expr.arms) {
          const inner = scope.inner();
          if (!this.bind(arm.pattern, subject, inner)) continue;
          if (arm.guard && !this.eval(arm.guard, inner)) continue;
          return this.tail(arm.body, inner);
        }
        throw new Error("no case matches");
      }
      case "lambda":
        return this.closure(expr.params, expr.body, scope);
      case "block": {
        let inner = scope;
        let previous: FnDef | undefined;
        for (const statement of expr.statements) {
          if (statement.kind === "fn") {
            // Functions on consecutive lines see each other, so they go into the same scope.
            if (!previous) inner = inner.inner();
            inner.set(statement.name.text, this.closure(statement.params, statement.body, inner));
            previous = statement;
            continue;
          }
          previous = undefined;
          const value = this.eval(statement.value, inner);
          if (statement.kind !== "let") continue;
          inner = inner.inner();
          this.bind(statement.pattern, value, inner);
        }
        return this.tail(expr.result, inner);
      }
    }
  }

  private binary(op: string, a: Value, b: Value, at: Position | undefined): Value {
    switch (op) {
      case "==":
        return equal(a, b);
      case "!=":
        return !equal(a, b);
      case "<":
        return a < b;
      case "<=":
        return a <= b;
      case ">":
        return a > b;
      case ">=":
        return a >= b;
      case "++":
        return (a as string) + (b as string);
    }
    if (typeof a === "number" && typeof b === "number") {
      return op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
    }
    const [x, y] = [a as bigint, b as bigint];
    if ((op === "/" || op === "%") && y === 0n) this.stop("division by zero", at);
    return wrap(op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : op === "/" ? x / y : x % y);
  }

  private bind(pattern: Pattern, value: Value, scope: Scope): boolean {
    switch (pattern.kind) {
      case "any":
        return true;
      case "name":
        scope.set(pattern.name, value);
        return true;
      case "int":
      case "string":
      case "bool":
        return pattern.value === value;
      case "tuple":
        return pattern.items.every((item, i) => this.bind(item, (value as Tuple).items[i]!, scope));
      case "list": {
        let rest = value as Data;
        for (const item of pattern.items) {
          if (rest.name === "[]" || !this.bind(item, rest.fields[0]!, scope)) return false;
          rest = rest.fields[1] as Data;
        }
        return pattern.rest ? this.bind(pattern.rest, rest, scope) : rest.name === "[]";
      }
      case "con": {
        const { name, fields } = value as Data;
        return name === pattern.name.text && pattern.args.every((arg, i) => this.bind(arg, fields[i]!, scope));
      }
      case "make": {
        const { name, fields, labels } = value as Data;
        if (name !== pattern.name.text) return false;
        return pattern.fields.every((f) => this.bind(f.pattern, fields[labels!.indexOf(f.label.text)]!, scope));
      }
    }
  }

  // Built-in functions

  private position(span: Span, scope: Scope): Position | undefined {
    return scope.globals.source?.position(span.start);
  }

  private stop(message: string, at: Position | undefined): never {
    throw new RuntimeError(message, at);
  }

  private runBuiltin(name: Primitive, args: readonly Value[], at: Position | undefined): Value {
    const [a, b, c] = args;
    switch (name) {
      case "print":
        this.print(a as string);
        return nothing;
      case "show":
        return show(a!);
      case "fail":
        return this.stop(a as string, at);
      case "to_float":
        return Number(a);
      case "truncate": {
        const x = a as number;
        if (Number.isNaN(x)) return 0n;
        if (x >= 2 ** 63) return 2n ** 63n - 1n;
        return x <= -(2 ** 63) ? -(2n ** 63n) : BigInt(Math.trunc(x));
      }
      case "floor":
        return Math.floor(a as number);
      case "ceiling":
        return Math.ceil(a as number);
      case "sqrt":
        return Math.sqrt(a as number);
      case "bit_and":
        return (a as bigint) & (b as bigint);
      case "bit_or":
        return (a as bigint) | (b as bigint);
      case "bit_xor":
        return (a as bigint) ^ (b as bigint);
      case "shift_left":
        return wrap((a as bigint) << ((b as bigint) & 63n));
      case "shift_right":
        return (a as bigint) >> ((b as bigint) & 63n);
      case "string_length":
        return BigInt((a as string).length);
      case "substring": {
        const text = a as string;
        const clamp = (n: bigint): number => (n < 0n ? 0 : n > BigInt(text.length) ? text.length : Number(n));
        return text.slice(clamp(b as bigint), Math.max(clamp(b as bigint), clamp(c as bigint)));
      }
      case "char_code": {
        const [text, i] = [a as string, b as bigint];
        if (i < 0n || i >= BigInt(text.length)) this.stop("there is no character at this position", at);
        return BigInt(text.charCodeAt(Number(i)));
      }
      case "from_char_code":
        if ((a as bigint) < 0n || (a as bigint) > 0xffffn) this.stop("a character code is between 0 and 65535", at);
        return String.fromCharCode(Number(a));
      case "__write":
        this.text += a as string;
        return nothing;
      case "__written": {
        const text = this.text;
        this.text = "";
        return text;
      }
    }
  }
}

/** Integers have 64 bits and wrap around. */
function wrap(value: bigint): bigint {
  return BigInt.asIntN(64, value);
}

function equal(a: Value, b: Value): boolean {
  while (a instanceof Data && b instanceof Data) {
    if (a.name !== b.name) return false;
    const last = a.fields.length - 1;
    if (last < 0) return true;
    for (let i = 0; i < last; i++) if (!equal(a.fields[i]!, b.fields[i]!)) return false;
    // Going on with the last field keeps long lists from filling the stack.
    [a, b] = [a.fields[last]!, b.fields[last]!];
  }
  if (a instanceof Tuple && b instanceof Tuple) {
    const others = b.items;
    return a.items.every((item, i) => equal(item, others[i]!));
  }
  return a === b;
}

function show(value: Value): string {
  if (typeof value === "number") return formatFloat(value);
  if (typeof value === "string") return quote(value);
  if (typeof value !== "object") return String(value);
  if (value instanceof Closure) return "<function>";
  if (value instanceof Tuple) return `(${value.items.map(show).join(", ")})`;
  if (value.name === "[]" || value.name === "::") {
    const items: string[] = [];
    for (let rest = value; rest.name === "::"; rest = rest.fields[1] as Data) items.push(show(rest.fields[0]!));
    return `[${items.join(", ")}]`;
  }
  if (value.fields.length === 0) return value.name;
  return `${value.name}(${value.fields.map((f, i) => (value.labels ? `${value.labels[i]}: ` : "") + show(f)).join(", ")})`;
}
