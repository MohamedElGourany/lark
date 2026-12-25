import { cons } from "../check/types.js";
import { type Exp, type Fn, type Local, type Prim, bool, local, text, typeOf, unit } from "./ir.js";
import { type Mono, type Monos, constructorsOf } from "./mono.js";

/** Makes the functions that compare values of a type and turn them into text. */
export class Derived {
  private readonly equals = new Map<Mono, Fn>();
  private readonly writers = new Map<Mono, Fn>();

  constructor(private readonly monos: Monos) {}

  typeOf(exp: Exp): Mono {
    return typeOf(exp, this.monos);
  }

  private prim(op: Prim, args: Exp[], type: Mono = this.monos.unit): Exp {
    return { kind: "prim", op, args, type };
  }

  private sequence(first: Exp, then: Exp): Exp {
    return { kind: "let", local: { name: "_", type: this.monos.unit }, value: first, body: then };
  }

  equal(a: Exp, b: Exp, type: Mono): Exp {
    const { bool: result } = this.monos;
    switch (type.kind) {
      case "int":
      case "float":
      case "string":
        return this.prim(`${type.kind}.eq`, [a, b], result);
      case "bool":
        return this.prim("enum.eq", [a, b], result);
      case "fn":
        throw new Error("functions cannot be compared");
      case "data":
        if (constructorsOf(type).every((c) => c.fields.length === 0)) return this.prim("enum.eq", [a, b], result);
    }
    return { kind: "call", fn: this.equalFn(type), args: [a, b] };
  }

  private equalFn(type: Mono): Fn {
    const known = this.equals.get(type);
    if (known) return known;
    const a: Local = { name: "a", type };
    const b: Local = { name: "b", type };
    const fn: Fn = { name: `equal ${shortName(type)}`, params: [a, b], result: this.monos.bool, body: bool(true) };
    this.equals.set(type, fn);
    if (type.kind === "unit") return fn;
    const all = this.monos.constructorFields(type);
    const sameFields = (index: number): Exp => {
      const parts = all[index]!.map((fieldType, field) => {
        const read = (l: Local): Exp => ({ kind: "field", target: local(l), index, field, type: fieldType });
        return this.equal(read(a), read(b), fieldType);
      });
      // The last comparison is in tail position, so comparing long lists does not use up the stack.
      const last = parts.pop();
      return parts.reduceRight<Exp>(
        (rest, p) => ({ kind: "if", condition: p, then: rest, else: bool(false) }),
        last ?? bool(true),
      );
    };
    fn.body =
      all.length === 1
        ? sameFields(0)
        : {
            kind: "switch",
            on: local(a),
            cases: all.map((_, index) => ({
              index,
              body: {
                kind: "switch",
                on: local(b),
                cases: [{ index, body: sameFields(index) }],
                otherwise: bool(false),
              },
            })),
            otherwise: undefined,
          };
    return fn;
  }

  /** The text for a value, written as in a program. */
  show(value: Exp, type: Mono): Exp {
    return this.sequence(this.write(value, type), this.prim("text.take", [], this.monos.string));
  }

  private write(value: Exp, type: Mono): Exp {
    switch (type.kind) {
      case "int":
        return this.prim("text.write_int", [value]);
      case "float":
        return this.prim("text.write_float", [value]);
      case "string":
        return this.prim("text.write_quoted", [value]);
      case "bool":
        return this.prim("text.write", [{ kind: "if", condition: value, then: text("true"), else: text("false") }]);
      default:
        return { kind: "call", fn: this.writer(type), args: [value] };
    }
  }

  private writeText(value: string): Exp {
    return this.prim("text.write", [text(value)]);
  }

  private writer(type: Mono): Fn {
    const known = this.writers.get(type);
    if (known) return known;
    const x: Local = { name: "x", type };
    const fn: Fn = { name: `write ${shortName(type)}`, params: [x], result: this.monos.unit, body: unit };
    this.writers.set(type, fn);
    if (type.kind === "unit" || type.kind === "fn") {
      fn.body = this.writeText(type.kind === "unit" ? "()" : "<function>");
      return fn;
    }
    const all = this.monos.constructorFields(type);
    if (constructorsOf(type)[1] === cons) {
      fn.body = this.writeList(x, all[1]![0]!);
      return fn;
    }
    const writeOne = (index: number): Exp => {
      const constructor = constructorsOf(type)[index];
      const name = constructor?.name ?? "";
      const fields = all[index]!;
      if (fields.length === 0) return this.writeText(name);
      const steps = fields.flatMap((fieldType, field) => {
        const label = constructor?.labels?.[field];
        const before = `${field === 0 ? `${name}(` : ", "}${label === undefined ? "" : `${label}: `}`;
        const read: Exp = { kind: "field", target: local(x), index, field, type: fieldType };
        return [this.writeText(before), this.write(read, fieldType)];
      });
      return steps.reduceRight((rest, step) => this.sequence(step, rest), this.writeText(")"));
    };
    fn.body =
      all.length === 1
        ? writeOne(0)
        : {
            kind: "switch",
            on: local(x),
            cases: all.map((_, index) => ({ index, body: writeOne(index) })),
            otherwise: undefined,
          };
    return fn;
  }

  private writeList(x: Local, item: Mono): Exp {
    const { unit: result } = this.monos;
    const list = x.type;
    const field = (l: Local, i: number, type: Mono): Exp => ({
      kind: "field",
      target: local(l),
      index: 1,
      field: i,
      type,
    });
    const rest: Local = { name: "rest", type: list };
    const more: Fn = { name: "write rest", params: [rest], result, body: unit };
    more.body = {
      kind: "switch",
      on: local(rest),
      cases: [
        { index: 0, body: this.writeText("]") },
        {
          index: 1,
          body: this.sequence(
            this.writeText(", "),
            this.sequence(this.write(field(rest, 0, item), item), {
              kind: "call",
              fn: more,
              args: [field(rest, 1, list)],
            }),
          ),
        },
      ],
      otherwise: undefined,
    };
    return {
      kind: "switch",
      on: local(x),
      cases: [
        { index: 0, body: this.writeText("[]") },
        {
          index: 1,
          body: this.sequence(
            this.writeText("["),
            this.sequence(this.write(field(x, 0, item), item), { kind: "call", fn: more, args: [field(x, 1, list)] }),
          ),
        },
      ],
      otherwise: undefined,
    };
  }
}

function shortName(type: Mono): string {
  return type.key.replace(/#[0-9]+/g, "");
}
