import type { Opcode, OperandKinds } from "./opcodes.js";

/** A WebAssembly module as data. Things refer to each other directly; the encoder gives them their numbers. */

export type ValueType = "i32" | "i64" | "f64" | RefType;
export interface RefType {
  readonly ref: TypeDef;
  readonly nullable: boolean;
}

export interface FieldType {
  readonly type: ValueType | "i16";
  readonly mutable?: boolean;
}

export interface FuncType {
  readonly kind: "func";
  readonly name: string;
  params: readonly ValueType[];
  results: readonly ValueType[];
}
export interface StructType {
  readonly kind: "struct";
  readonly name: string;
  /** Assigned after creation, since types can contain each other. */
  fields: readonly FieldType[];
  /** The type this one extends. */
  parent?: StructType;
  /** Whether other types may extend this one. */
  open?: boolean;
}
export interface ArrayType {
  readonly kind: "array";
  readonly name: string;
  readonly element: FieldType;
}
export type TypeDef = FuncType | StructType | ArrayType;

export interface WasmLocal {
  readonly name: string;
  readonly type: ValueType;
}
export interface Label {
  readonly name: string;
}

export interface Func {
  readonly name: string;
  readonly type: FuncType;
  readonly params: readonly WasmLocal[];
  /** Undefined for a function that the host provides. */
  body: readonly Instr[] | undefined;
}
export interface WasmGlobal {
  readonly name: string;
  readonly type: ValueType;
  readonly mutable: boolean;
  readonly init: readonly Instr[];
}

interface OperandTypes {
  local: WasmLocal;
  global: WasmGlobal;
  func: Func;
  type: TypeDef;
  refType: RefType;
  label: Label;
  labels: readonly Label[];
  i32: number;
  i64: bigint;
  f64: number;
  count: number;
  /** An offset in bytes. */
  memory: number;
}
type Operands<K extends readonly (keyof OperandTypes)[]> = { readonly [I in keyof K]: OperandTypes[K[I]] };

export type Plain = { [K in Opcode]: readonly [K, ...Operands<OperandKinds<K>>] }[Opcode];
export type Instr =
  | Plain
  | {
      readonly op: "block" | "loop";
      readonly label: Label;
      readonly result: ValueType | undefined;
      readonly body: readonly Instr[];
    }
  | {
      readonly op: "if";
      readonly result: ValueType | undefined;
      readonly then: readonly Instr[];
      readonly else: readonly Instr[];
    };

export interface WasmModule {
  /** The host's functions come from this module name. */
  readonly importModule: string;
  readonly exports: readonly { readonly name: string; readonly func: Func }[];
  /** The number of memory pages, which are exported as `memory`. */
  readonly memoryPages: number;
}

/** Everything a module needs, starting from its exports. */
export interface Contents {
  readonly types: readonly TypeDef[];
  readonly imports: readonly Func[];
  readonly funcs: readonly (Func & { body: readonly Instr[] })[];
  readonly globals: readonly WasmGlobal[];
  /** Functions whose reference is taken, which a module has to declare. */
  readonly referenced: readonly Func[];
}

export function isPlain(instr: Instr): instr is Plain {
  return Array.isArray(instr);
}

export function localsOf(func: Func): WasmLocal[] {
  const locals = new Set<WasmLocal>();
  visit(func.body ?? [], (instr) => {
    if (instr[0] === "local.set" || instr[0] === "local.tee" || instr[0] === "local.get") locals.add(instr[1]);
  });
  for (const param of func.params) locals.delete(param);
  return [...locals];
}

function visit(body: readonly Instr[], plain: (instr: Plain) => void, block?: (type: ValueType) => void): void {
  for (const instr of body) {
    if (isPlain(instr)) {
      plain(instr);
      continue;
    }
    if (instr.result) block?.(instr.result);
    if (instr.op === "if") {
      visit(instr.then, plain, block);
      visit(instr.else, plain, block);
    } else {
      visit(instr.body, plain, block);
    }
  }
}

export function contentsOf(module: WasmModule): Contents {
  const types = new Set<TypeDef>();
  const funcs = new Set<Func>();
  const globals = new Set<WasmGlobal>();
  const referenced = new Set<Func>();

  const addType = (type: TypeDef): void => {
    if (types.has(type)) return;
    // A type comes after the one it extends.
    if (type.kind === "struct" && type.parent) addType(type.parent);
    types.add(type);
    if (type.kind === "func") [...type.params, ...type.results].forEach(addValueType);
    else if (type.kind === "struct") type.fields.forEach((f) => f.type !== "i16" && addValueType(f.type));
    else if (type.element.type !== "i16") addValueType(type.element.type);
  };
  const addValueType = (type: ValueType): void => {
    if (typeof type === "object") addType(type.ref);
  };
  const addBody = (body: readonly Instr[]): void =>
    visit(
      body,
      (instr) => {
        if (instr[0] === "ref.func") referenced.add(instr[1]);
        for (const operand of instr.slice(1)) {
          if (typeof operand !== "object" || Array.isArray(operand)) continue;
          const thing = operand as Func | WasmGlobal | TypeDef | RefType | WasmLocal | Label;
          if ("ref" in thing) addType(thing.ref);
          else if ("kind" in thing) addType(thing);
          else if ("body" in thing) funcs.add(thing);
          else if ("init" in thing) addGlobal(thing);
        }
      },
      addValueType,
    );
  const addGlobal = (global: WasmGlobal): void => {
    if (globals.has(global)) return;
    addValueType(global.type);
    // Its value may use other globals, which have to come first.
    addBody(global.init);
    globals.add(global);
  };

  for (const { func } of module.exports) funcs.add(func);
  // The loop sees the functions that are added while it runs.
  for (const func of funcs) {
    addType(func.type);
    localsOf(func).forEach((l) => addValueType(l.type));
    addBody(func.body ?? []);
  }
  const all = [...funcs];
  return {
    types: [...types],
    imports: all.filter((f) => !f.body),
    funcs: all.filter((f): f is Func & { body: readonly Instr[] } => f.body !== undefined),
    globals: [...globals],
    referenced: [...referenced],
  };
}
