import {
  Class,
  type Constructor,
  type DataType,
  type Type,
  type TypeVar,
  boolType,
  floatType,
  intType,
  prune,
  stringType,
} from "../check/types.js";

/**
 * A type without variables. Every definition is compiled once for each set of types it is used at, so the
 * back end always knows the exact type of a value, and with that how to store it.
 *
 * Equal types are the same object, so they can be compared with `===`.
 */
export type Mono =
  | { readonly kind: "int" | "float" | "bool" | "string" | "unit"; readonly key: string }
  | { readonly kind: "tuple"; readonly items: readonly Mono[]; readonly key: string }
  | { readonly kind: "data"; readonly type: DataType; readonly args: readonly Mono[]; readonly key: string }
  | { readonly kind: "fn"; readonly params: readonly Mono[]; readonly result: Mono; readonly key: string };

export type Substitution = ReadonlyMap<TypeVar, Mono>;

/** Makes types and keeps them, so that each exists once. */
export class Monos {
  private readonly known = new Map<string, Mono>();
  private readonly fields = new Map<Mono, readonly (readonly Mono[])[]>();

  readonly int = this.keep({ kind: "int", key: "Int" });
  readonly float = this.keep({ kind: "float", key: "Float" });
  readonly bool = this.keep({ kind: "bool", key: "Bool" });
  readonly string = this.keep({ kind: "string", key: "String" });
  readonly unit = this.keep({ kind: "unit", key: "()" });

  private keep(type: Mono): Mono {
    const known = this.known.get(type.key);
    if (known) return known;
    this.known.set(type.key, type);
    return type;
  }

  tuple(items: readonly Mono[]): Mono {
    if (items.length === 0) return this.unit;
    return this.keep({ kind: "tuple", items, key: `(${keys(items)})` });
  }

  fn(params: readonly Mono[], result: Mono): Mono & { kind: "fn" } {
    return this.keep({ kind: "fn", params, result, key: `(${keys(params)}) -> ${result.key}` }) as Mono & {
      kind: "fn";
    };
  }

  data(type: DataType, args: readonly Mono[]): Mono {
    const name = `${type.name}#${type.id}`;
    return this.keep({ kind: "data", type, args, key: args.length === 0 ? name : `${name}<${keys(args)}>` });
  }

  from(type: Type, substitution: Substitution): Mono {
    const t = prune(type);
    const go = (inner: Type): Mono => this.from(inner, substitution);
    switch (t.kind) {
      case "var":
        // A variable that nothing decided on: the program gives the same result for every type.
        return substitution.get(t) ?? (t.class >= Class.Ord ? this.int : this.unit);
      case "tuple":
        return this.tuple(t.items.map(go));
      case "fn":
        return this.fn(t.params.map(go), go(t.result));
      case "data":
        if (t.type === intType) return this.int;
        if (t.type === floatType) return this.float;
        if (t.type === boolType) return this.bool;
        if (t.type === stringType) return this.string;
        return this.data(t.type, t.args.map(go));
    }
  }

  /** The types of the fields of each constructor. A tuple has one constructor. */
  constructorFields(type: Mono): readonly (readonly Mono[])[] {
    if (type.kind === "tuple") return [type.items];
    if (type.kind !== "data") throw new Error(`${type.key} has no constructors`);
    let found = this.fields.get(type);
    if (!found) {
      const map = new Map(type.type.params.map((p, i) => [p, type.args[i]!]));
      found = type.type.constructors.map((c) => c.fields.map((f) => this.from(f, map)));
      this.fields.set(type, found);
    }
    return found;
  }
}

export function constructorsOf(type: Mono): readonly Constructor[] {
  return type.kind === "data" ? type.type.constructors : [];
}

function keys(types: readonly Mono[]): string {
  return types.map((t) => t.key).join(", ");
}

/** Finds out which types the variables of `type` stand for in `mono`. */
export function matchTypes(type: Type, mono: Mono, into: Map<TypeVar, Mono>): void {
  const t = prune(type);
  if (t.kind === "var") {
    into.set(t, mono);
  } else if (t.kind === "tuple" && mono.kind === "tuple") {
    t.items.forEach((item, i) => matchTypes(item, mono.items[i]!, into));
  } else if (t.kind === "data" && mono.kind === "data") {
    t.args.forEach((arg, i) => matchTypes(arg, mono.args[i]!, into));
  } else if (t.kind === "fn" && mono.kind === "fn") {
    t.params.forEach((param, i) => matchTypes(param, mono.params[i]!, into));
    matchTypes(t.result, mono.result, into);
  }
}
