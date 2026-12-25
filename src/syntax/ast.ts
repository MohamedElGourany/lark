import type { Span } from "./source.js";

export interface Name {
  readonly text: string;
  readonly span: Span;
}

export type BinaryOp = "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "++" | "+" | "-" | "*" | "/" | "%";

interface Node<K extends string> {
  readonly kind: K;
  readonly span: Span;
}

// Expressions

export interface IntExpr extends Node<"int"> {
  value: bigint;
}
export interface FloatExpr extends Node<"float"> {
  value: number;
  /** As written, so that formatting does not turn 1e-3 into 0.001. */
  text: string;
}
export interface StringExpr extends Node<"string"> {
  value: string;
}
export interface BoolExpr extends Node<"bool"> {
  value: boolean;
}
export interface VarExpr extends Node<"var"> {
  name: string;
}
/** A constructor on its own: `None`, or `Some` used as a function. */
export interface ConExpr extends Node<"con"> {
  name: string;
}
/** `()` is the tuple of nothing. */
export interface TupleExpr extends Node<"tuple"> {
  items: Expr[];
}
export interface ListExpr extends Node<"list"> {
  items: Expr[];
  rest: Expr | undefined;
}
export interface CallExpr extends Node<"call"> {
  callee: Expr;
  args: Expr[];
}
/** A constructor with labels: `Point(x: 1, y: 2)` or `Point(..p, x: 1)`. */
export interface MakeExpr extends Node<"make"> {
  name: Name;
  base: Expr | undefined;
  fields: { label: Name; value: Expr }[];
}
export interface FieldExpr extends Node<"field"> {
  target: Expr;
  label: Name;
}
export interface UnaryExpr extends Node<"unary"> {
  op: "-" | "!";
  operand: Expr;
}
export interface BinaryExpr extends Node<"binary"> {
  op: BinaryOp;
  opSpan: Span;
  left: Expr;
  right: Expr;
}
/** `x |> f(y)` means `f(x, y)`. */
export interface PipeExpr extends Node<"pipe"> {
  left: Expr;
  right: Expr;
}
export interface IfExpr extends Node<"if"> {
  condition: Expr;
  then: Expr;
  else: Expr;
}
export interface Arm {
  readonly span: Span;
  pattern: Pattern;
  guard: Expr | undefined;
  body: Expr;
}
export interface MatchExpr extends Node<"match"> {
  subject: Expr;
  arms: Arm[];
}
export interface LambdaExpr extends Node<"lambda"> {
  params: Param[];
  body: Expr;
}
export interface BlockExpr extends Node<"block"> {
  statements: Statement[];
  result: Expr;
}
/** Stands for code that could not be read. */
export interface BadExpr extends Node<"bad"> {}

export type Expr =
  | IntExpr
  | FloatExpr
  | StringExpr
  | BoolExpr
  | VarExpr
  | ConExpr
  | TupleExpr
  | ListExpr
  | CallExpr
  | MakeExpr
  | FieldExpr
  | UnaryExpr
  | BinaryExpr
  | PipeExpr
  | IfExpr
  | MatchExpr
  | LambdaExpr
  | BlockExpr
  | BadExpr;

// Patterns

export interface AnyPattern extends Node<"any"> {}
export interface NamePattern extends Node<"name"> {
  name: string;
}
export interface IntPattern extends Node<"int"> {
  value: bigint;
}
export interface StringPattern extends Node<"string"> {
  value: string;
}
export interface BoolPattern extends Node<"bool"> {
  value: boolean;
}
export interface TuplePattern extends Node<"tuple"> {
  items: Pattern[];
}
export interface ListPattern extends Node<"list"> {
  items: Pattern[];
  rest: Pattern | undefined;
}
export interface ConPattern extends Node<"con"> {
  name: Name;
  args: Pattern[];
}
/** `Point(x: 0, ..)`. With `rest`, fields may be left out. */
export interface MakePattern extends Node<"make"> {
  name: Name;
  fields: { label: Name; pattern: Pattern }[];
  rest: boolean;
}

export type Pattern =
  | AnyPattern
  | NamePattern
  | IntPattern
  | StringPattern
  | BoolPattern
  | TuplePattern
  | ListPattern
  | ConPattern
  | MakePattern;

// Types as written

export type TypeExpr =
  | (Node<"named"> & { name: string; args: TypeExpr[] })
  | (Node<"variable"> & { name: string })
  | (Node<"tuple"> & { items: TypeExpr[] })
  | (Node<"function"> & { params: TypeExpr[]; result: TypeExpr });

// Definitions

export interface Param {
  pattern: Pattern;
  type: TypeExpr | undefined;
}
export interface FnDef extends Node<"fn"> {
  name: Name;
  params: Param[];
  result: TypeExpr | undefined;
  body: Expr;
}
export interface LetStatement extends Node<"let"> {
  pattern: Pattern;
  type: TypeExpr | undefined;
  value: Expr;
}
export interface ExprStatement extends Node<"expr"> {
  value: Expr;
}
export type Statement = FnDef | LetStatement | ExprStatement;

export interface ConstructorDef {
  readonly span: Span;
  name: Name;
  fields: { label: Name | undefined; type: TypeExpr }[];
}
export interface TypeDef extends Node<"type"> {
  name: Name;
  params: Name[];
  constructors: ConstructorDef[];
}
export interface ConstantDef extends Node<"constant"> {
  name: Name;
  type: TypeExpr | undefined;
  value: Expr;
}
export type Definition = FnDef | TypeDef | ConstantDef;

export interface Program {
  definitions: Definition[];
}

/** The names a pattern binds, in the order they are written. */
export function* boundNames(pattern: Pattern): Generator<NamePattern> {
  switch (pattern.kind) {
    case "name":
      yield pattern;
      break;
    case "tuple":
      for (const item of pattern.items) yield* boundNames(item);
      break;
    case "list":
      for (const item of pattern.items) yield* boundNames(item);
      if (pattern.rest) yield* boundNames(pattern.rest);
      break;
    case "con":
      for (const arg of pattern.args) yield* boundNames(arg);
      break;
    case "make":
      for (const field of pattern.fields) yield* boundNames(field.pattern);
      break;
  }
}
