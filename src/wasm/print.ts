import {
  type FieldType,
  type Func,
  type Instr,
  type Label,
  type Plain,
  type TypeDef,
  type ValueType,
  type WasmGlobal,
  type WasmLocal,
  type WasmModule,
  contentsOf,
  isPlain,
  localsOf,
} from "./module.js";
import { opcodes } from "./opcodes.js";

/** Writes a module in the text format. */
export function printWat(module: WasmModule): string {
  return new Printer(module).module();
}

/** Gives things names that are valid and different from each other. */
class Names<T> {
  private readonly names = new Map<T, string>();
  private readonly taken = new Set<string>();

  of(thing: T & { readonly name: string }): string {
    let name = this.names.get(thing);
    if (name === undefined) {
      const base = `$${thing.name.replace(/[^A-Za-z0-9_.<>-]+/g, "_")}`;
      name = base;
      for (let i = 1; this.taken.has(name); i++) name = `${base}.${i}`;
      this.taken.add(name);
      this.names.set(thing, name);
    }
    return name;
  }
}

class Printer {
  private readonly lines: string[] = [];
  private readonly types = new Names<TypeDef>();
  private readonly funcs = new Names<Func>();
  private readonly globals = new Names<WasmGlobal>();

  constructor(private readonly source: WasmModule) {}

  module(): string {
    const { types, imports, funcs, globals, referenced } = contentsOf(this.source);
    this.line(0, "(module");
    this.line(1, "(rec");
    for (const type of types) this.line(2, `(type ${this.types.of(type)} ${this.typeDef(type)})`);
    this.close();
    for (const func of imports) {
      this.line(
        1,
        `(import "${this.source.importModule}" "${func.name}" (func ${this.funcs.of(func)} (type ${this.types.of(func.type)})))`,
      );
    }
    this.line(1, `(memory (export "memory") ${this.source.memoryPages})`);
    for (const global of globals) {
      const type = this.valueType(global.type);
      const init = global.init
        .map((instr) => (isPlain(instr) ? this.plain(instr, new Names(), new Names()) : ""))
        .join(" ");
      this.line(1, `(global ${this.globals.of(global)} ${global.mutable ? `(mut ${type})` : type} ${init})`);
    }
    for (const { name, func } of this.source.exports) this.line(1, `(export "${name}" (func ${this.funcs.of(func)}))`);
    if (referenced.length > 0) {
      this.line(1, `(elem declare func ${referenced.map((f) => this.funcs.of(f)).join(" ")})`);
    }
    for (const func of funcs) this.func(func);
    this.close();
    return `${this.lines.join("\n")}\n`;
  }

  private line(depth: number, text: string): void {
    this.lines.push("  ".repeat(depth) + text);
  }

  /** Closes a parenthesis at the end of the last line, as is usual for this format. */
  private close(): void {
    this.lines.push(`${this.lines.pop()})`);
  }

  private valueType(type: ValueType | "i16"): string {
    if (typeof type === "string") return type;
    return `(ref ${type.nullable ? "null " : ""}${this.types.of(type.ref)})`;
  }

  private field({ type, mutable }: FieldType): string {
    return mutable ? `(mut ${this.valueType(type)})` : this.valueType(type);
  }

  private typeDef(type: TypeDef): string {
    if (type.kind === "func") {
      const params = type.params.length > 0 ? ` (param ${type.params.map((t) => this.valueType(t)).join(" ")})` : "";
      const results =
        type.results.length > 0 ? ` (result ${type.results.map((t) => this.valueType(t)).join(" ")})` : "";
      return `(func${params}${results})`;
    }
    if (type.kind === "array") return `(array ${this.field(type.element)})`;
    const fields = type.fields.map((f) => ` (field ${this.field(f)})`).join("");
    const struct = `(struct${fields})`;
    if (!type.open && !type.parent) return struct;
    return `(sub ${type.open ? "" : "final "}${type.parent ? `${this.types.of(type.parent)} ` : ""}${struct})`;
  }

  private func(func: Func & { body: readonly Instr[] }): void {
    const locals = new Names<WasmLocal>();
    const declare = (kind: string, l: WasmLocal): string => ` (${kind} ${locals.of(l)} ${this.valueType(l.type)})`;
    const params = func.params.map((p) => declare("param", p)).join("");
    const results = func.type.results.map((t) => ` (result ${this.valueType(t)})`).join("");
    this.line(1, `(func ${this.funcs.of(func)} (type ${this.types.of(func.type)})${params}${results}`);
    for (const l of localsOf(func)) this.line(2, declare("local", l).trimStart());
    this.body(func.body, 2, locals, new Names());
    this.close();
  }

  private body(body: readonly Instr[], depth: number, locals: Names<WasmLocal>, labels: Names<Label>): void {
    for (const instr of body) {
      if (isPlain(instr)) {
        this.line(depth, this.plain(instr, locals, labels));
        continue;
      }
      const result = instr.result ? ` (result ${this.valueType(instr.result)})` : "";
      if (instr.op === "if") {
        this.line(depth, `if${result}`);
        this.body(instr.then, depth + 1, locals, labels);
        if (instr.else.length > 0) {
          this.line(depth, "else");
          this.body(instr.else, depth + 1, locals, labels);
        }
      } else {
        this.line(depth, `${instr.op} ${labels.of(instr.label)}${result}`);
        this.body(instr.body, depth + 1, locals, labels);
      }
      this.line(depth, "end");
    }
  }

  private plain(instr: Plain, locals: Names<WasmLocal>, labels: Names<Label>): string {
    const operands = opcodes[instr[0]].operands.map((kind, i) => {
      const operand: unknown = instr[i + 1];
      switch (kind) {
        case "local":
          return locals.of(operand as WasmLocal);
        case "global":
          return this.globals.of(operand as WasmGlobal);
        case "func":
          return this.funcs.of(operand as Func);
        case "type":
          return this.types.of(operand as TypeDef);
        case "refType":
          return this.valueType(operand as ValueType);
        case "label":
          return labels.of(operand as Label);
        case "labels":
          return (operand as readonly Label[]).map((l) => labels.of(l)).join(" ");
        case "f64":
          return float(operand as number);
        case "memory":
          return operand === 0 ? "" : `offset=${operand}`;
        default:
          return String(operand);
      }
    });
    return [instr[0], ...operands.filter((o) => o !== "")].join(" ");
  }
}

function float(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  return Object.is(value, -0) ? "-0" : String(value);
}
