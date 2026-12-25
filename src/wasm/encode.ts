import {
  type Contents,
  type FieldType,
  type Func,
  type Instr,
  type Label,
  type TypeDef,
  type ValueType,
  type WasmLocal,
  type WasmModule,
  contentsOf,
  isPlain,
  localsOf,
} from "./module.js";
import { opcodes } from "./opcodes.js";

/** Writes a module in the binary format. */
export function encode(module: WasmModule): Uint8Array<ArrayBuffer> {
  return new Encoder(module, contentsOf(module)).module();
}

class Bytes {
  private data = new Uint8Array(1024);
  private length = 0;

  byte(value: number): this {
    if (this.length === this.data.length) this.grow(this.length + 1);
    this.data[this.length++] = value;
    return this;
  }

  bytes(values: ArrayLike<number>): this {
    if (this.length + values.length > this.data.length) this.grow(this.length + values.length);
    this.data.set(values, this.length);
    this.length += values.length;
    return this;
  }

  private grow(size: number): void {
    const larger = new Uint8Array(Math.max(size, this.data.length * 2));
    larger.set(this.data);
    this.data = larger;
  }

  /** LEB128: seven bits in each byte, the lowest first. The eighth bit says that more follow. */
  unsigned(value: number): this {
    while (value > 0x7f) {
      this.byte((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    return this.byte(value);
  }

  signed(value: bigint): this {
    for (;;) {
      const low = Number(value & 0x7fn);
      value >>= 7n;
      // Done once the rest is only the sign, and the sign bit of this byte agrees with it.
      const done = (value === 0n && (low & 0x40) === 0) || (value === -1n && (low & 0x40) !== 0);
      if (done) return this.byte(low);
      this.byte(low | 0x80);
    }
  }

  float(value: number): this {
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setFloat64(0, value, true);
    return this.bytes(new Uint8Array(buffer.buffer));
  }

  name(value: string): this {
    const encoded = new TextEncoder().encode(value);
    return this.unsigned(encoded.length).bytes(encoded);
  }

  list<T>(items: readonly T[], write: (item: T, index: number) => void): this {
    this.unsigned(items.length);
    items.forEach(write);
    return this;
  }

  /** Something that is preceded by its own length. */
  sized(write: (inner: Bytes) => void): this {
    const inner = new Bytes();
    write(inner);
    return this.unsigned(inner.length).bytes(inner.finish());
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.data.slice(0, this.length);
  }
}

const plainTypes = { i32: 0x7f, i64: 0x7e, f64: 0x7c, i16: 0x77 } as const;

class Encoder {
  private readonly out = new Bytes();
  private readonly types: Map<TypeDef, number>;
  private readonly funcs: Map<Func, number>;
  private readonly globals: Map<unknown, number>;

  constructor(
    private readonly source: WasmModule,
    private readonly contents: Contents,
  ) {
    const number = <T>(items: readonly T[]): Map<T, number> => new Map(items.map((item, i) => [item, i]));
    this.types = number(contents.types);
    this.funcs = number([...contents.imports, ...contents.funcs]);
    this.globals = number(contents.globals);
  }

  module(): Uint8Array<ArrayBuffer> {
    const { types, imports, funcs, globals, referenced } = this.contents;
    this.out.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    // All types form one recursive group, so that any of them can mention any other.
    this.section(1, (b) => {
      b.unsigned(1).byte(0x4e);
      b.list(types, (type) => this.typeDef(b, type));
    });
    this.section(2, (b) =>
      b.list(imports, (func) =>
        b.name(this.source.importModule).name(func.name).byte(0x00).unsigned(this.types.get(func.type)!),
      ),
    );
    this.section(3, (b) => b.list(funcs, (func) => b.unsigned(this.types.get(func.type)!)));
    this.section(5, (b) => b.unsigned(1).byte(0x00).unsigned(this.source.memoryPages));
    this.section(6, (b) =>
      b.list(globals, (global) => {
        this.valueType(b, global.type);
        b.byte(global.mutable ? 1 : 0);
        this.body(b, global.init, new Map(), []);
        b.byte(0x0b);
      }),
    );
    this.section(7, (b) => {
      b.unsigned(this.source.exports.length + 1);
      for (const { name, func } of this.source.exports) b.name(name).byte(0x00).unsigned(this.funcs.get(func)!);
      b.name("memory").byte(0x02).unsigned(0);
    });
    // Declares the functions that are used as values. They are not put into any table.
    if (referenced.length > 0) {
      this.section(9, (b) => {
        b.unsigned(1).unsigned(3).byte(0x00);
        b.list(referenced, (func) => b.unsigned(this.funcs.get(func)!));
      });
    }
    this.section(10, (b) => b.list(funcs, (func) => b.sized((inner) => this.code(inner, func))));
    this.names();
    return this.out.finish();
  }

  private section(id: number, write: (b: Bytes) => void): void {
    this.out.byte(id).sized(write);
  }

  private valueType(b: Bytes, type: ValueType | "i16"): void {
    if (typeof type === "string") b.byte(plainTypes[type]);
    else b.byte(type.nullable ? 0x63 : 0x64).signed(BigInt(this.types.get(type.ref)!));
  }

  private field(b: Bytes, field: FieldType): void {
    this.valueType(b, field.type);
    b.byte(field.mutable ? 1 : 0);
  }

  private typeDef(b: Bytes, type: TypeDef): void {
    if (type.kind === "struct" && (type.open || type.parent)) {
      b.byte(type.open ? 0x50 : 0x4f);
      b.list(type.parent ? [type.parent] : [], (parent) => b.unsigned(this.types.get(parent)!));
    }
    if (type.kind === "func") {
      b.byte(0x60);
      b.list(type.params, (t) => this.valueType(b, t));
      b.list(type.results, (t) => this.valueType(b, t));
    } else if (type.kind === "struct") {
      b.byte(0x5f).list(type.fields, (f) => this.field(b, f));
    } else {
      b.byte(0x5e);
      this.field(b, type.element);
    }
  }

  private code(b: Bytes, func: Func & { body: readonly Instr[] }): void {
    const locals = localsOf(func);
    b.list(locals, (l) => {
      b.unsigned(1);
      this.valueType(b, l.type);
    });
    this.body(b, func.body, new Map([...func.params, ...locals].map((l, i) => [l, i])), []);
    b.byte(0x0b);
  }

  private blockType(b: Bytes, type: ValueType | undefined): void {
    if (type) this.valueType(b, type);
    else b.byte(0x40);
  }

  /** `labels` are the enclosing blocks, innermost last. A branch counts them from the inside. */
  private body(
    b: Bytes,
    body: readonly Instr[],
    locals: ReadonlyMap<WasmLocal, number>,
    labels: readonly (Label | undefined)[],
  ): void {
    const depth = (label: Label): number => {
      const index = labels.lastIndexOf(label);
      if (index < 0) throw new Error(`branch to \`${label.name}\` from outside of it`);
      return labels.length - 1 - index;
    };
    for (const instr of body) {
      if (!isPlain(instr)) {
        b.byte(instr.op === "block" ? 0x02 : instr.op === "loop" ? 0x03 : 0x04);
        this.blockType(b, instr.result);
        if (instr.op === "if") {
          this.body(b, instr.then, locals, [...labels, undefined]);
          if (instr.else.length > 0) {
            b.byte(0x05);
            this.body(b, instr.else, locals, [...labels, undefined]);
          }
        } else {
          this.body(b, instr.body, locals, [...labels, instr.label]);
        }
        b.byte(0x0b);
        continue;
      }
      const { code, operands } = opcodes[instr[0]];
      b.bytes(code);
      operands.forEach((kind, i) => {
        const operand: unknown = instr[i + 1];
        switch (kind) {
          case "local":
            return b.unsigned(locals.get(operand as WasmLocal)!);
          case "global":
            return b.unsigned(this.globals.get(operand)!);
          case "func":
            return b.unsigned(this.funcs.get(operand as Func)!);
          case "type":
            return instr[0] === "ref.null"
              ? b.signed(BigInt(this.types.get(operand as TypeDef)!))
              : b.unsigned(this.types.get(operand as TypeDef)!);
          case "refType":
            return b.signed(BigInt(this.types.get((operand as { ref: TypeDef }).ref)!));
          case "label":
            return b.unsigned(depth(operand as Label));
          case "labels": {
            const all = operand as readonly Label[];
            b.list(all.slice(0, -1), (label) => b.unsigned(depth(label)));
            return b.unsigned(depth(all.at(-1)!));
          }
          case "count":
            return b.unsigned(operand as number);
          case "i32":
            return b.signed(BigInt(operand as number));
          case "i64":
            return b.signed(operand as bigint);
          case "f64":
            return b.float(operand as number);
          case "memory":
            // The alignment as a power of two, then the offset.
            return b.unsigned(1).unsigned(operand as number);
        }
      });
    }
  }

  /** Names for debuggers and stack traces. */
  private names(): void {
    this.section(0, (b) => {
      b.name("name");
      b.byte(1).sized((inner) => {
        inner.list([...this.funcs], ([func, index]) => inner.unsigned(index).name(func.name));
      });
    });
  }
}
