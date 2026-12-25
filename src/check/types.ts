import type { Name } from "../syntax/ast.js";
import type { Span } from "../syntax/source.js";

/**
 * What a type must support. Each level includes the ones before it, so two demands on the same type
 * combine to the higher one: every number can be ordered, and everything ordered can be compared.
 */
export enum Class {
  Any,
  /** `==` and `!=`: everything except functions. */
  Eq,
  /** `<` and its relatives: Int, Float and String. */
  Ord,
  /** Arithmetic: Int and Float. */
  Num,
}

export interface TypeVar {
  readonly kind: "var";
  readonly id: number;
  /** How deeply nested the definition is that this variable belongs to. */
  level: number;
  class: Class;
  /** What the variable turned out to be. */
  is: Type | undefined;
  /** The name in an annotation, if it comes from one. */
  name: string | undefined;
}

export interface DataType {
  readonly name: string;
  /** Tells apart types that share a name. */
  readonly id: number;
  readonly params: TypeVar[];
  readonly constructors: Constructor[];
  /** False if a value may contain a function. */
  comparable: boolean;
  readonly span: Span | undefined;
}

export interface Constructor {
  readonly name: string;
  readonly type: DataType;
  readonly index: number;
  /** In terms of the parameters of the type. */
  readonly fields: Type[];
  readonly labels: string[] | undefined;
  readonly span: Span | undefined;
}

export type Type =
  | TypeVar
  /** `from` is the code that made it this type, for error messages. */
  | { readonly kind: "data"; readonly type: DataType; readonly args: readonly Type[]; readonly from?: Span | undefined }
  | { readonly kind: "tuple"; readonly items: readonly Type[]; readonly from?: Span | undefined }
  | { readonly kind: "fn"; readonly params: readonly Type[]; readonly result: Type; readonly from?: Span | undefined };

/** A type with variables that each use may fill in differently. */
export interface Scheme {
  readonly vars: readonly TypeVar[];
  readonly type: Type;
}

let nextId = 0;

export function freshVar(level: number, cls = Class.Any, name?: string): TypeVar {
  return { kind: "var", id: nextId++, level, class: cls, is: undefined, name };
}

export function dataType(name: string, params: TypeVar[] = [], span?: Span): DataType {
  return { name, id: nextId++, params, constructors: [], comparable: true, span };
}

export const intType = dataType("Int");
export const floatType = dataType("Float");
export const stringType = dataType("String");
export const boolType = dataType("Bool");

const element = freshVar(0, Class.Any, "a");
export const listType = dataType("List", [element]);
listType.constructors.push(
  { name: "[]", type: listType, index: 0, fields: [], labels: undefined, span: undefined },
  {
    name: "::",
    type: listType,
    index: 1,
    fields: [element, { kind: "data", type: listType, args: [element] }],
    labels: undefined,
    span: undefined,
  },
);
export const nil = listType.constructors[0]!;
export const cons = listType.constructors[1]!;

export const primitiveTypes = [intType, floatType, stringType, boolType, listType];

export const data = (type: DataType, args: readonly Type[] = [], from?: Span): Type => ({ kind: "data", type, args, from });
export const Int = (from?: Span): Type => data(intType, [], from);
export const Float = (from?: Span): Type => data(floatType, [], from);
export const Str = (from?: Span): Type => data(stringType, [], from);
export const Bool = (from?: Span): Type => data(boolType, [], from);
export const List = (item: Type, from?: Span): Type => data(listType, [item], from);
export const Unit = (from?: Span): Type => ({ kind: "tuple", items: [], from });
export const Fn = (params: readonly Type[], result: Type, from?: Span): Type => ({ kind: "fn", params, result, from });

/** Follows variables that have been filled in. */
export function prune(type: Type): Type {
  while (type.kind === "var" && type.is) type = type.is;
  return type;
}

export function parts(type: Type): readonly Type[] {
  switch (type.kind) {
    case "var":
      return [];
    case "data":
      return type.args;
    case "tuple":
      return type.items;
    case "fn":
      return [...type.params, type.result];
  }
}

/** Replaces variables. Types without a `from` get the given one. */
export function substitute(type: Type, map: ReadonlyMap<TypeVar, Type>, from?: Span): Type {
  const t = prune(type);
  const go = (inner: Type): Type => substitute(inner, map, from);
  switch (t.kind) {
    case "var":
      return map.get(t) ?? t;
    case "data":
      return { ...t, args: t.args.map(go), from: t.from ?? from };
    case "tuple":
      return { ...t, items: t.items.map(go), from: t.from ?? from };
    case "fn":
      return { ...t, params: t.params.map(go), result: go(t.result), from: t.from ?? from };
  }
}

export function freeVars(type: Type, into = new Set<TypeVar>()): Set<TypeVar> {
  const t = prune(type);
  if (t.kind === "var") into.add(t);
  else for (const part of parts(t)) freeVars(part, into);
  return into;
}

export type Failure =
  /** The two smallest parts that differ. */
  | { readonly kind: "mismatch"; readonly found: Type; readonly expected: Type }
  | { readonly kind: "infinite"; readonly variable: TypeVar; readonly inside: Type }
  | { readonly kind: "class"; readonly type: Type; readonly class: Class };

/** Makes two types equal by filling in variables. Returns what is in the way, if anything is. */
export function unify(found: Type, expected: Type): Failure | undefined {
  const a = prune(found);
  const b = prune(expected);
  if (a === b) return undefined;
  if (a.kind === "var" && (b.kind !== "var" || b.name !== undefined || a.name === undefined)) return bind(a, b);
  if (b.kind === "var") return bind(b, a);
  if (a.kind === "data" && b.kind === "data" && a.type === b.type) return unifyAll(a.args, b.args);
  if (a.kind === "tuple" && b.kind === "tuple" && a.items.length === b.items.length) return unifyAll(a.items, b.items);
  if (a.kind === "fn" && b.kind === "fn" && a.params.length === b.params.length) {
    return unifyAll(a.params, b.params) ?? unify(a.result, b.result);
  }
  return { kind: "mismatch", found: a, expected: b };
}

function unifyAll(found: readonly Type[], expected: readonly Type[]): Failure | undefined {
  for (const [i, type] of found.entries()) {
    const failure = unify(type, expected[i]!);
    if (failure) return failure;
  }
  return undefined;
}

function bind(variable: TypeVar, type: Type): Failure | undefined {
  if (adopt(type, variable)) return { kind: "infinite", variable, inside: type };
  const failure = require(type, variable.class);
  if (!failure) variable.is = type;
  return failure;
}

/** Moves the variables in `type` to the level of `variable`. Returns whether `variable` is one of them. */
function adopt(type: Type, variable: TypeVar): boolean {
  const t = prune(type);
  if (t === variable) return true;
  if (t.kind === "var") {
    t.level = Math.min(t.level, variable.level);
    return false;
  }
  return parts(t).some((part) => adopt(part, variable));
}

/** Demands that a type supports what `cls` stands for. */
export function require(type: Type, cls: Class): Failure | undefined {
  const t = prune(type);
  if (cls === Class.Any) return undefined;
  if (t.kind === "var") {
    t.class = Math.max(t.class, cls);
    return undefined;
  }
  const failure: Failure = { kind: "class", type: t, class: cls };
  if (cls === Class.Eq) {
    if (t.kind === "fn" || (t.kind === "data" && !t.type.comparable)) return failure;
    for (const part of parts(t)) {
      const inner = require(part, cls);
      if (inner) return inner;
    }
    return undefined;
  }
  if (t.kind !== "data") return failure;
  const number = t.type === intType || t.type === floatType;
  return number || (cls === Class.Ord && t.type === stringType) ? undefined : failure;
}

/** Writes types for people. One printer gives a variable the same name everywhere. */
export class TypePrinter {
  private readonly names = new Map<TypeVar, string>();

  type(type: Type): string {
    const t = prune(type);
    switch (t.kind) {
      case "var":
        return this.name(t);
      case "data":
        return t.args.length === 0 ? t.type.name : `${t.type.name}<${this.list(t.args)}>`;
      case "tuple":
        return `(${this.list(t.items)})`;
      case "fn":
        return `(${this.list(t.params)}) -> ${this.type(t.result)}`;
    }
  }

  /** A type with what its variables must support: `(a, a) -> a where a: Num`. */
  withClasses(type: Type): string {
    const text = this.type(type);
    const needs = [...freeVars(type)].filter((v) => v.class !== Class.Any).map((v) => `${this.name(v)}: ${Class[v.class]}`);
    return needs.length === 0 ? text : `${text} where ${needs.join(", ")}`;
  }

  private list(types: readonly Type[]): string {
    return types.map((t) => this.type(t)).join(", ");
  }

  private name(variable: TypeVar): string {
    let name = this.names.get(variable);
    if (name === undefined) {
      const taken = new Set(this.names.values());
      name = variable.name !== undefined && !taken.has(variable.name) ? variable.name : undefined;
      for (let i = 0; name === undefined; i++) {
        const candidate = String.fromCharCode(97 + (i % 26)) + (i < 26 ? "" : String(Math.floor(i / 26)));
        if (!taken.has(candidate)) name = candidate;
      }
      this.names.set(variable, name);
    }
    return name;
  }
}

export function labelsOf(type: DataType): readonly Name["text"][] | undefined {
  return type.constructors.length === 1 ? type.constructors[0]!.labels : undefined;
}
