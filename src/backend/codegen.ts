import {
  type Exp,
  type Fn,
  type Global,
  type Join,
  type Local,
  type Module,
  type Prim,
  reachableFns,
  typeOf,
  walk,
} from "../ir/ir.js";
import type { Mono, Monos } from "../ir/mono.js";
import type {
  Func,
  FuncType,
  Instr,
  Label,
  StructType,
  ValueType,
  WasmGlobal,
  WasmLocal,
  WasmModule,
} from "../wasm/module.js";
import { memoryPages, position, runtime, stringRef, stringType } from "./runtime.js";

export interface CodegenOptions {
  /** Turn calls of a function to itself in tail position into jumps. */
  readonly loops: boolean;
}

export function generate(module: Module, options: CodegenOptions): WasmModule {
  return new Codegen(module, options).module();
}

/** How values of a data type are stored. The fewer cases there are, the less it takes to tell them apart. */
type Layout =
  /** No constructor has fields: the index of the constructor. */
  | { readonly kind: "enum" }
  /** One constructor: its fields. */
  | { readonly kind: "single"; readonly struct: StructType }
  /** One constructor has fields and the other has none, as with lists and options: null stands for the other. */
  | { readonly kind: "nullable"; readonly struct: StructType; readonly full: number }
  /** Anything else: a struct with the index of the constructor, extended by one with the fields for each. */
  | { readonly kind: "tagged"; readonly base: StructType; readonly structs: readonly StructType[] };

interface ClosureTypes {
  /** What every closure of this type starts with: the code to call. */
  readonly struct: StructType;
  readonly code: FuncType;
}

/** The code of a function while it is being generated. */
interface Frame {
  readonly fn: Fn | undefined;
  readonly params: readonly WasmLocal[];
  readonly loop: Label;
  loops: boolean;
  readonly locals: Map<Local, WasmLocal>;
  readonly joins: Map<Join, { label: Label; params: readonly WasmLocal[] }>;
  /** Values that are known to have a certain constructor, as references to its struct. */
  readonly known: Map<Local, WasmLocal>;
}

/** V8 accepts at most 10,000 elements here. */
const maxLiteral = 8000;

class Codegen {
  private readonly monos: Monos;
  private readonly funcs = new Map<Fn, Func>();
  private readonly closures = new Map<Fn, { func: Func; struct: StructType }>();
  private readonly closureTypes = new Map<Mono, ClosureTypes>();
  private readonly layouts = new Map<Mono, Layout>();
  private readonly globals = new Map<Global, WasmGlobal>();
  private readonly strings = new Map<string, WasmGlobal>();
  private readonly constants = new Map<unknown, WasmGlobal>();
  private readonly called = new Set<Fn>();
  /** Bodies still to be generated. Doing that right away would nest as deeply as the functions call each other. */
  private readonly pending: (() => void)[] = [];

  constructor(
    private readonly source: Module,
    private readonly options: CodegenOptions,
  ) {
    this.monos = source.monos;
  }

  module(): WasmModule {
    const { main, globals } = this.source;
    const fns = reachableFns(this.source);
    const noteCalls = (exp: Exp): void => walk(exp, (e) => e.kind === "call" && this.called.add(e.fn));
    fns.forEach((fn) => noteCalls(fn.body));
    globals.forEach((g) => noteCalls(g.value));

    // The parts of the module are created on demand, starting from here.
    const frame = this.frame(undefined, []);
    const start: Instr[] = [];
    for (const { global, value } of globals) {
      start.push(...this.exp(value, frame, false), ["global.set", this.global(global)]);
    }
    start.push(...this.exp(main.body, frame, false), ["drop"]);
    for (let task = this.pending.pop(); task; task = this.pending.pop()) task();
    const type: FuncType = { kind: "func", name: "main", params: [], results: [] };
    const func: Func = { name: "main", type, params: [], body: start };
    return { importModule: "lark", exports: [{ name: "main", func }], memoryPages };
  }

  // Types

  private valueType(type: Mono): ValueType {
    switch (type.kind) {
      case "int":
        return "i64";
      case "float":
        return "f64";
      case "bool":
      case "unit":
        return "i32";
      case "string":
        return stringRef;
      case "fn":
        return { ref: this.closureType(type).struct, nullable: false };
      default: {
        const layout = this.layout(type);
        if (layout.kind === "enum") return "i32";
        if (layout.kind === "tagged") return { ref: layout.base, nullable: false };
        return { ref: layout.struct, nullable: layout.kind === "nullable" };
      }
    }
  }

  private layout(type: Mono): Layout {
    const known = this.layouts.get(type);
    if (known) return known;
    const fields = this.monos.constructorFields(type);
    const names =
      type.kind === "data" ? type.type.constructors.map((c) => (c.name === "::" ? "cons" : c.name)) : ["tuple"];
    const struct = (index: number, parent?: StructType): StructType => ({
      kind: "struct",
      name: names[index]!,
      fields: [],
      ...(parent && { parent }),
    });
    const full = fields.findIndex((f) => f.length > 0);
    let layout: Layout;
    if (full < 0) {
      layout = { kind: "enum" };
    } else if (fields.length === 1) {
      layout = { kind: "single", struct: struct(0) };
    } else if (fields.length === 2 && fields[1 - full]!.length === 0) {
      layout = { kind: "nullable", struct: struct(full), full };
    } else {
      const name = type.kind === "data" ? type.type.name : "tuple";
      const base: StructType = { kind: "struct", name, fields: [{ type: "i32" }], open: true };
      layout = { kind: "tagged", base, structs: fields.map((_, i) => struct(i, base)) };
    }
    // Remembered before the fields are looked at, because they may contain the type itself.
    this.layouts.set(type, layout);
    const fill = (target: StructType, index: number): void => {
      const own = fields[index]!.map((f) => ({ type: this.valueType(f) }));
      target.fields = [...(target.parent?.fields ?? []), ...own];
    };
    if (layout.kind === "tagged") layout.structs.forEach(fill);
    else if (layout.kind !== "enum") fill(layout.struct, full);
    return layout;
  }

  private closureType(type: Mono): ClosureTypes {
    if (type.kind !== "fn") throw new Error("only functions have closures");
    const known = this.closureTypes.get(type);
    if (known) return known;
    const struct: StructType = { kind: "struct", name: "closure", fields: [], open: true };
    const code: FuncType = { kind: "func", name: "code", params: [], results: [] };
    const types = { struct, code };
    this.closureTypes.set(type, types);
    struct.fields = [{ type: { ref: code, nullable: false } }];
    code.params = [{ ref: struct, nullable: false }, ...type.params.map((p) => this.valueType(p))];
    code.results = [this.valueType(type.result)];
    return types;
  }

  // Functions

  private frame(fn: Fn | undefined, params: readonly WasmLocal[]): Frame {
    return { fn, params, loop: { name: "again" }, loops: false, locals: new Map(), joins: new Map(), known: new Map() };
  }

  private wasmLocal(l: Local): WasmLocal {
    return { name: l.name, type: this.valueType(l.type) };
  }

  private func(fn: Fn): Func {
    const known = this.funcs.get(fn);
    if (known) return known;
    const params = fn.params.map((p) => this.wasmLocal(p));
    const type: FuncType = {
      kind: "func",
      name: fn.name,
      params: params.map((p) => p.type),
      results: [this.valueType(fn.result)],
    };
    const func: Func = { name: fn.name, type, params, body: [] };
    this.funcs.set(fn, func);
    this.pending.push(() => {
      const frame = this.frame(fn, params);
      fn.params.forEach((p, i) => frame.locals.set(p, params[i]!));
      const body = this.exp(fn.body, frame, true);
      func.body = frame.loops ? [{ op: "loop", label: frame.loop, result: type.results[0], body }] : body;
    });
    return func;
  }

  /**
   * The code behind a closure takes the closure itself as its first parameter and reads what was captured from
   * it. If the function is only ever used as a value, its body goes right there.
   */
  private closure(fn: Fn, captured: number, type: Mono): { func: Func; struct: StructType } {
    const known = this.closures.get(fn);
    if (known) return known;
    const { struct: parent, code } = this.closureType(type);
    const all = fn.params.map((p) => this.wasmLocal(p));
    const struct: StructType = {
      kind: "struct",
      name: `closure.${fn.name}`,
      fields: [...parent.fields, ...all.slice(0, captured).map((l) => ({ type: l.type }))],
      parent,
    };
    const self: WasmLocal = { name: "closure", type: code.params[0]! };
    const func: Func = { name: `${fn.name}.code`, type: code, params: [self, ...all.slice(captured)], body: [] };
    const result = { func, struct };
    this.closures.set(fn, result);

    const read = (i: number): Instr[] => [
      ["local.get", self],
      ["ref.cast", { ref: struct, nullable: false }],
      ["struct.get", struct, i + 1],
    ];
    if (this.called.has(fn)) {
      func.body = [
        ...all.flatMap((l, i): Instr[] => (i < captured ? read(i) : [["local.get", l]])),
        ["return_call", this.func(fn)],
      ];
    } else {
      this.pending.push(() => {
        const frame = this.frame(undefined, []);
        fn.params.forEach((p, i) => frame.locals.set(p, all[i]!));
        const load = all.slice(0, captured).flatMap((l, i): Instr[] => [...read(i), ["local.set", l]]);
        func.body = [...load, ...this.exp(fn.body, frame, true)];
      });
    }
    return result;
  }

  // Constants

  private global(global: Global): WasmGlobal {
    let found = this.globals.get(global);
    if (!found) {
      const type = this.valueType(global.type);
      found =
        typeof type === "string"
          ? {
              name: global.name,
              type,
              mutable: true,
              init: [type === "i64" ? ["i64.const", 0n] : [`${type}.const`, 0]],
            }
          : { name: global.name, type: { ...type, nullable: true }, mutable: true, init: [["ref.null", type.ref]] };
      this.globals.set(global, found);
    }
    return found;
  }

  /** A value that never changes and needs no work, so that one copy is enough. */
  private constant(key: unknown, name: string, type: ValueType, init: readonly Instr[]): Instr {
    let found = this.constants.get(key);
    if (!found) {
      found = { name, type, mutable: false, init };
      this.constants.set(key, found);
    }
    return ["global.get", found];
  }

  private string(value: string): Instr[] {
    if (value.length > maxLiteral) {
      return [
        ...this.string(value.slice(0, maxLiteral)),
        ...this.string(value.slice(maxLiteral)),
        ["call", runtime.concat],
      ];
    }
    let found = this.strings.get(value);
    if (!found) {
      const units = Array.from({ length: value.length }, (_, i): Instr => ["i32.const", value.charCodeAt(i)]);
      const name = `text.${value.slice(0, 20)}`;
      found = {
        name,
        type: stringRef,
        mutable: false,
        init: [...units, ["array.new_fixed", stringType, value.length]],
      };
      this.strings.set(value, found);
    }
    return [["global.get", found]];
  }

  // Expressions

  /** Code that leaves the value of `exp` on the stack. In tail position, calls replace the current function. */
  private exp(exp: Exp, frame: Frame, tail: boolean): Instr[] {
    const go = (e: Exp): Instr[] => this.exp(e, frame, false);
    switch (exp.kind) {
      case "int":
        return [["i64.const", exp.value]];
      case "float":
        return [["f64.const", exp.value]];
      case "bool":
        return [["i32.const", exp.value ? 1 : 0]];
      case "unit":
        return [["i32.const", 0]];
      case "string":
        return this.string(exp.value);
      case "local":
        return this.read(exp.local, frame);
      case "global": {
        const global = this.global(exp.global);
        const nonNull = typeof global.type === "object" && this.isNonNull(exp.global.type);
        return nonNull ? [["global.get", global], ["ref.as_non_null"]] : [["global.get", global]];
      }
      case "let": {
        const value = go(exp.value);
        if (exp.local.name === "_") return [...value, ["drop"], ...this.exp(exp.body, frame, tail)];
        const l = this.wasmLocal(exp.local);
        frame.locals.set(exp.local, l);
        return [...value, ["local.set", l], ...this.exp(exp.body, frame, tail)];
      }
      case "prim":
        return this.prim(exp, go);
      case "if": {
        const result = this.valueType(typeOf(exp, this.monos));
        return [
          ...go(exp.condition),
          { op: "if", result, then: this.exp(exp.then, frame, tail), else: this.exp(exp.else, frame, tail) },
        ];
      }
      case "switch":
        return this.switch_(exp, frame, tail);
      case "make":
        return this.make(exp, go);
      case "field":
        return this.field(exp, frame, go);
      case "call":
        return this.call(exp, frame, tail);
      case "callClosure": {
        const { struct, code } = this.closureType(typeOf(exp.callee, this.monos));
        const callee: WasmLocal = { name: "callee", type: { ref: struct, nullable: false } };
        return [
          ...go(exp.callee),
          ["local.tee", callee],
          ...exp.args.flatMap(go),
          ["local.get", callee],
          ["struct.get", struct, 0],
          [tail ? "return_call_ref" : "call_ref", code],
        ];
      }
      case "closure": {
        const { func, struct } = this.closure(exp.fn, exp.captured.length, exp.type);
        if (exp.captured.length === 0) {
          const type = this.valueType(exp.type);
          return [
            this.constant(exp.fn, `function.${exp.fn.name}`, type, [
              ["ref.func", func],
              ["struct.new", struct],
            ]),
          ];
        }
        return [["ref.func", func], ...exp.captured.flatMap(go), ["struct.new", struct]];
      }
      case "join": {
        const { join } = exp;
        const label: Label = { name: join.name };
        const done: Label = { name: "done" };
        // Set in one block and read in another, which is only allowed for locals that start out as something.
        const params = join.params.map((p): WasmLocal => {
          const type = this.valueType(p.type);
          return { name: p.name, type: typeof type === "object" ? { ...type, nullable: true } : type };
        });
        frame.joins.set(join, { label, params });
        join.params.forEach((p, i) => frame.locals.set(p, params[i]!));
        const body = this.exp(exp.body, frame, tail);
        const result = this.valueType(typeOf(exp, this.monos));
        const inner: Instr = { op: "block", label, result: undefined, body: [...body, ["br", done]] };
        return [{ op: "block", label: done, result, body: [inner, ...this.exp(exp.target, frame, tail)] }];
      }
      case "jump": {
        const { label, params } = frame.joins.get(exp.join)!;
        const stores = params.map((p): Instr => ["local.set", p]).reverse();
        return [...exp.args.flatMap(go), ...stores, ["br", label]];
      }
      case "letFns":
        throw new Error("closure conversion comes before code generation");
    }
  }

  private isNonNull(type: Mono): boolean {
    const t = this.valueType(type);
    return typeof t === "object" && !t.nullable;
  }

  private read(l: Local, frame: Frame): Instr[] {
    const found = frame.locals.get(l);
    if (!found) throw new Error(`\`${l.name}\` is used where it does not exist`);
    const nonNull = typeof found.type === "object" && found.type.nullable && this.isNonNull(l.type);
    return nonNull ? [["local.get", found], ["ref.as_non_null"]] : [["local.get", found]];
  }

  private call(exp: Exp & { kind: "call" }, frame: Frame, tail: boolean): Instr[] {
    const go = (e: Exp): Instr[] => this.exp(e, frame, false);
    if (tail && exp.fn === frame.fn && this.options.loops) {
      frame.loops = true;
      // All arguments are computed before the first parameter changes.
      const changed = exp.args
        .map((arg, i) => ({ arg, param: frame.params[i]! }))
        .filter(({ arg, param }) => !(arg.kind === "local" && frame.locals.get(arg.local) === param));
      const stores = changed.map(({ param }): Instr => ["local.set", param]).reverse();
      return [...changed.flatMap(({ arg }) => go(arg)), ...stores, ["br", frame.loop]];
    }
    return [...exp.args.flatMap(go), [tail ? "return_call" : "call", this.func(exp.fn)]];
  }

  private make(exp: Exp & { kind: "make" }, go: (e: Exp) => Instr[]): Instr[] {
    const layout = this.layout(exp.type);
    switch (layout.kind) {
      case "enum":
        return [["i32.const", exp.index]];
      case "single":
        return [...exp.args.flatMap(go), ["struct.new", layout.struct]];
      case "nullable":
        return exp.index === layout.full
          ? [...exp.args.flatMap(go), ["struct.new", layout.struct]]
          : [["ref.null", layout.struct]];
      case "tagged": {
        const struct = layout.structs[exp.index]!;
        const type: ValueType = { ref: layout.base, nullable: false };
        const tag: Instr = ["i32.const", exp.index];
        if (exp.args.length === 0) return [this.constant(struct, struct.name, type, [tag, ["struct.new", struct]])];
        return [tag, ...exp.args.flatMap(go), ["struct.new", struct]];
      }
    }
  }

  private field(exp: Exp & { kind: "field" }, frame: Frame, go: (e: Exp) => Instr[]): Instr[] {
    const layout = this.layout(typeOf(exp.target, this.monos));
    if (layout.kind === "enum") throw new Error("an enum has no fields");
    if (layout.kind !== "tagged") return [...go(exp.target), ["struct.get", layout.struct, exp.field]];
    const struct = layout.structs[exp.index]!;
    const known = exp.target.kind === "local" ? frame.known.get(exp.target.local) : undefined;
    const target: Instr[] = known
      ? [["local.get", known]]
      : [...go(exp.target), ["ref.cast", { ref: struct, nullable: false }]];
    return [...target, ["struct.get", struct, exp.field + 1]];
  }

  private switch_(exp: Exp & { kind: "switch" }, frame: Frame, tail: boolean): Instr[] {
    const layout = this.layout(typeOf(exp.on, this.monos));
    const result = this.valueType(typeOf(exp, this.monos));
    const subject = this.exp(exp.on, frame, false);
    const inside = (index: number, body: Exp): Instr[] => {
      if (layout.kind !== "tagged" || exp.on.kind !== "local") return this.exp(body, frame, tail);
      const on = exp.on.local;
      const reads = (e: Exp): boolean =>
        e.kind === "field" && e.index === index && e.target.kind === "local" && e.target.local === on;
      let read = false;
      walk(body, (e) => (read ||= reads(e)));
      if (!read) return this.exp(body, frame, tail);
      const type: ValueType & object = { ref: layout.structs[index]!, nullable: false };
      const known: WasmLocal = { name: `${on.name}.${type.ref.name}`, type };
      const before = frame.known.get(on);
      frame.known.set(on, known);
      const code = this.exp(body, frame, tail);
      if (before) frame.known.set(on, before);
      else frame.known.delete(on);
      return [...subject, ["ref.cast", type], ["local.set", known], ...code];
    };
    const cases = exp.cases.map((c) => ({ index: c.index, body: () => inside(c.index, c.body) }));
    // Without a default, the last case is what is left when it is none of the others.
    const last = exp.otherwise ? undefined : cases.pop();
    const otherwise = last ? last.body : (): Instr[] => this.exp(exp.otherwise!, frame, tail);
    const [first] = cases;
    if (!first) return otherwise();
    if (layout.kind === "nullable") {
      const [empty, full] = first.index === layout.full ? [otherwise, first.body] : [first.body, otherwise];
      return [...subject, ["ref.is_null"], { op: "if", result, then: empty(), else: full() }];
    }
    const tag: Instr[] = layout.kind === "tagged" ? [...subject, ["struct.get", layout.base, 0]] : subject;
    if (cases.length === 1) {
      return [
        ...tag,
        ["i32.const", first.index],
        ["i32.eq"],
        { op: "if", result, then: first.body(), else: otherwise() },
      ];
    }
    // One block for each case, nested so that leaving a block leads to the code of its case.
    const done: Label = { name: "done" };
    const fallback: Label = { name: "otherwise" };
    const labels = cases.map((c): Label => ({ name: `case${c.index}` }));
    const count = Math.max(...cases.map((c) => c.index)) + 1;
    const table = Array.from({ length: count }, (_, i) => labels[cases.findIndex((c) => c.index === i)] ?? fallback);
    let code: Instr[] = [...tag, ["br_table", [...table, fallback]]];
    cases.forEach((c, i) => {
      code = [{ op: "block", label: labels[i]!, result: undefined, body: code }, ...c.body(), ["br", done]];
    });
    return [
      {
        op: "block",
        label: done,
        result,
        body: [{ op: "block", label: fallback, result: undefined, body: code }, ...otherwise()],
      },
    ];
  }

  private prim(exp: Exp & { kind: "prim" }, go: (e: Exp) => Instr[]): Instr[] {
    const args = exp.args.flatMap(go);
    const simple = instructions[exp.op];
    if (simple) return [...args, simple];
    const call = (name: keyof typeof runtime): Instr => ["call", runtime[name]];
    /** Calls something that returns nothing. In Lark it returns `()`. */
    const act = (name: keyof typeof runtime): Instr[] => [...args, call(name), ["i32.const", 0]];
    const compare = (op: Instr): Instr[] => [...args, call("compare"), ["i32.const", 0], op];
    switch (exp.op) {
      case "int.div":
      case "int.rem": {
        const name = exp.op === "int.div" ? "div" : "rem";
        const by = exp.args[1]!;
        // A known divisor needs no checks, unless it is one of the two that are special.
        if (by.kind === "int" && by.value !== 0n && by.value !== -1n) return [...args, [`i64.${name}_s`]];
        return [...args, ...position(exp.at), call(name)];
      }
      case "int.neg":
        return [["i64.const", 0n], ...args, ["i64.sub"]];
      case "string.concat":
        return [...args, call("concat")];
      case "string.eq":
        return [...args, call("equal")];
      case "string.ne":
        return [...args, call("equal"), ["i32.eqz"]];
      case "string.lt":
        return compare(["i32.lt_s"]);
      case "string.le":
        return compare(["i32.le_s"]);
      case "string.gt":
        return compare(["i32.gt_s"]);
      case "string.ge":
        return compare(["i32.ge_s"]);
      case "string.length":
        return [...args, call("length")];
      case "string.slice":
        return [...args, call("slice")];
      case "string.code":
        return [...args, ...position(exp.at), call("code")];
      case "string.from_code":
        return [...args, ...position(exp.at), call("fromCode")];
      case "print":
        return act("print");
      case "fail":
        return [...args, ...position(exp.at), call("fail"), ["unreachable"]];
      case "text.write":
        return act("write");
      case "text.write_quoted":
        return act("writeQuoted");
      case "text.write_int":
        return act("writeInt");
      case "text.write_float":
        return act("writeFloat");
      case "text.take":
        return [...args, call("take")];
      default:
        throw new Error(`no code for ${exp.op}`);
    }
  }
}

/** The operations that are a single instruction. */
const instructions: { readonly [K in Prim]?: Instr } = {
  "int.add": ["i64.add"],
  "int.sub": ["i64.sub"],
  "int.mul": ["i64.mul"],
  "int.eq": ["i64.eq"],
  "int.ne": ["i64.ne"],
  "int.lt": ["i64.lt_s"],
  "int.le": ["i64.le_s"],
  "int.gt": ["i64.gt_s"],
  "int.ge": ["i64.ge_s"],
  "int.and": ["i64.and"],
  "int.or": ["i64.or"],
  "int.xor": ["i64.xor"],
  "int.shl": ["i64.shl"],
  "int.shr": ["i64.shr_s"],
  "int.to_float": ["f64.convert_i64_s"],
  "float.add": ["f64.add"],
  "float.sub": ["f64.sub"],
  "float.mul": ["f64.mul"],
  "float.div": ["f64.div"],
  "float.neg": ["f64.neg"],
  "float.eq": ["f64.eq"],
  "float.ne": ["f64.ne"],
  "float.lt": ["f64.lt"],
  "float.le": ["f64.le"],
  "float.gt": ["f64.gt"],
  "float.ge": ["f64.ge"],
  "float.truncate": ["i64.trunc_sat_f64_s"],
  "float.floor": ["f64.floor"],
  "float.ceil": ["f64.ceil"],
  "float.sqrt": ["f64.sqrt"],
  "bool.not": ["i32.eqz"],
  "enum.eq": ["i32.eq"],
  unreachable: ["unreachable"],
};
