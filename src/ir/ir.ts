import type { Position } from "../syntax/source.js";
import type { Mono, Monos } from "./mono.js";

/**
 * The language between the type checker and WebAssembly: expressions with exact types, in which evaluation
 * goes from left to right and a local is set once.
 */

/** Locals are compared by identity. No two binders share one within a function. */
export interface Local {
  readonly name: string;
  readonly type: Mono;
}

/** A top-level constant. */
export interface Global {
  readonly name: string;
  readonly type: Mono;
}

export interface Fn {
  readonly name: string;
  /** What a local function takes from around it comes first, once closures are converted. */
  params: Local[];
  readonly result: Mono;
  body: Exp;
}

/** A piece of code that several branches continue with. */
export interface Join {
  readonly name: string;
  readonly params: readonly Local[];
}

export type Prim =
  | `int.${"add" | "sub" | "mul" | "div" | "rem" | "neg" | Comparison | "and" | "or" | "xor" | "shl" | "shr" | "to_float"}`
  | `float.${"add" | "sub" | "mul" | "div" | "neg" | Comparison | "truncate" | "floor" | "ceil" | "sqrt"}`
  | `string.${"concat" | Comparison | "length" | "slice" | "code" | "from_code"}`
  | "bool.not"
  /** Compares two values of a type whose constructors have no fields. */
  | "enum.eq"
  | "print"
  /** Stops the program with a message. */
  | "fail"
  | "unreachable"
  /** These add to the text that `text.take` returns. */
  | `text.${"write" | "write_quoted" | "write_int" | "write_float" | "take"}`;

type Comparison = "eq" | "ne" | "lt" | "le" | "gt" | "ge";

export type Exp =
  | { readonly kind: "int"; readonly value: bigint }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "unit" }
  | { readonly kind: "local"; readonly local: Local }
  | { readonly kind: "global"; readonly global: Global }
  | { readonly kind: "let"; readonly local: Local; readonly value: Exp; readonly body: Exp }
  /** `at` is where to blame a failure. `type` is the type of the result. */
  | {
      readonly kind: "prim";
      readonly op: Prim;
      readonly args: readonly Exp[];
      readonly type: Mono;
      readonly at?: Position;
    }
  | { readonly kind: "if"; readonly condition: Exp; readonly then: Exp; readonly else: Exp }
  /** `on` is a local. Without `otherwise`, the cases are all there are. */
  | {
      readonly kind: "switch";
      readonly on: Exp;
      readonly cases: readonly { readonly index: number; readonly body: Exp }[];
      readonly otherwise: Exp | undefined;
    }
  /** Makes a tuple or a value of a data type. */
  | { readonly kind: "make"; readonly type: Mono; readonly index: number; readonly args: readonly Exp[] }
  /** Reads a field of a value that is known to have this constructor. */
  | {
      readonly kind: "field";
      readonly target: Exp;
      readonly index: number;
      readonly field: number;
      readonly type: Mono;
    }
  | { readonly kind: "call"; readonly fn: Fn; readonly args: readonly Exp[] }
  | { readonly kind: "callClosure"; readonly callee: Exp; readonly args: readonly Exp[]; readonly type: Mono }
  /** A function as a value. `captured` are its first arguments. */
  | { readonly kind: "closure"; readonly fn: Fn; readonly captured: readonly Exp[]; readonly type: Mono }
  /** Functions that use the locals around them. Closure conversion removes these. */
  | { readonly kind: "letFns"; readonly fns: readonly Fn[]; readonly body: Exp }
  /** Evaluates `body`, in which a jump to `join` continues with `target`. */
  | { readonly kind: "join"; readonly join: Join; readonly target: Exp; readonly body: Exp }
  | { readonly kind: "jump"; readonly join: Join; readonly args: readonly Exp[]; readonly type: Mono };

export interface Module {
  readonly monos: Monos;
  readonly main: Fn;
  /** Constants with their values, in the order in which they are computed. */
  readonly globals: { readonly global: Global; value: Exp }[];
}

export const unit: Exp = { kind: "unit" };
export const local = (l: Local): Exp => ({ kind: "local", local: l });
export const bool = (value: boolean): Exp => ({ kind: "bool", value });
export const text = (value: string): Exp => ({ kind: "string", value });

export function typeOf(exp: Exp, monos: Monos): Mono {
  for (;;) {
    switch (exp.kind) {
      case "int":
      case "float":
      case "bool":
      case "string":
      case "unit":
        return monos[exp.kind];
      case "local":
        return exp.local.type;
      case "global":
        return exp.global.type;
      case "let":
      case "letFns":
      case "join":
        exp = exp.body;
        break;
      case "if":
        exp = exp.then;
        break;
      case "switch":
        exp = exp.cases[0]?.body ?? exp.otherwise!;
        break;
      case "call":
        return exp.fn.result;
      default:
        return exp.type;
    }
  }
}

/** Rebuilds an expression with `f` applied to each direct part, in the order of evaluation. */
export function mapParts(exp: Exp, f: (part: Exp) => Exp): Exp {
  switch (exp.kind) {
    case "int":
    case "float":
    case "bool":
    case "string":
    case "unit":
    case "local":
    case "global":
      return exp;
    case "let":
      return { ...exp, value: f(exp.value), body: f(exp.body) };
    case "prim":
    case "make":
    case "call":
    case "jump":
      return { ...exp, args: exp.args.map(f) };
    case "if":
      return { ...exp, condition: f(exp.condition), then: f(exp.then), else: f(exp.else) };
    case "switch":
      return {
        ...exp,
        on: f(exp.on),
        cases: exp.cases.map((c) => ({ index: c.index, body: f(c.body) })),
        otherwise: exp.otherwise && f(exp.otherwise),
      };
    case "field":
      return { ...exp, target: f(exp.target) };
    case "callClosure":
      return { ...exp, callee: f(exp.callee), args: exp.args.map(f) };
    case "closure":
      return { ...exp, captured: exp.captured.map(f) };
    case "letFns":
      return { ...exp, body: f(exp.body) };
    case "join":
      return { ...exp, target: f(exp.target), body: f(exp.body) };
  }
}

/** Calls `f` for an expression and everything in it, except for the bodies of functions. */
export function walk(exp: Exp, f: (exp: Exp) => void): void {
  f(exp);
  switch (exp.kind) {
    case "let":
      walk(exp.value, f);
      return walk(exp.body, f);
    case "callClosure":
      walk(exp.callee, f);
      for (const arg of exp.args) walk(arg, f);
      return;
    case "prim":
    case "make":
    case "call":
    case "jump":
      for (const arg of exp.args) walk(arg, f);
      return;
    case "if":
      walk(exp.condition, f);
      walk(exp.then, f);
      return walk(exp.else, f);
    case "switch":
      walk(exp.on, f);
      for (const { body } of exp.cases) walk(body, f);
      if (exp.otherwise) walk(exp.otherwise, f);
      return;
    case "field":
      return walk(exp.target, f);
    case "closure":
      for (const c of exp.captured) walk(c, f);
      return;
    case "letFns":
      return walk(exp.body, f);
    case "join":
      walk(exp.target, f);
      return walk(exp.body, f);
  }
}

/** The functions that a module needs, `main` first. */
export function reachableFns(module: Module): Fn[] {
  const found = new Set<Fn>([module.main]);
  const visit = (exp: Exp): void =>
    walk(exp, (e) => {
      if (e.kind === "call" || e.kind === "closure") found.add(e.fn);
    });
  for (const { value } of module.globals) visit(value);
  // A set can grow while it is being walked, and the loop sees what is added.
  for (const fn of found) visit(fn.body);
  return [...found];
}
