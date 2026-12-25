import type { Position } from "../syntax/source.js";
import type { ArrayType, Func, Instr, Label, RefType, ValueType, WasmGlobal, WasmLocal } from "../wasm/module.js";

/**
 * The part of every program that is written by hand: strings, text output and checked arithmetic. A module
 * only contains the functions it uses.
 *
 * Strings are arrays of UTF-16 code units, as in JavaScript. The host cannot look into them, so text is passed
 * to it through a page of linear memory, which is used for nothing else.
 */

export const stringType: ArrayType = { kind: "array", name: "string", element: { type: "i16", mutable: true } };
export const stringRef: RefType = { ref: stringType, nullable: false };

export const memoryPages = 1;
const memoryUnits = (memoryPages * 65536) / 2;

/** Why a program stopped. The host turns these into messages. */
export enum Stop {
  /** The program called `fail`, and its message was passed as text. */
  Failed,
  DivisionByZero,
  NoSuchPosition,
  NotACharacterCode,
}

function func(
  name: string,
  params: readonly WasmLocal[],
  results: readonly ValueType[],
  body: readonly Instr[] | undefined,
): Func {
  return { name, type: { kind: "func", name, params: params.map((p) => p.type), results }, params, body };
}

const variable = (name: string, type: ValueType): WasmLocal => ({ name, type });
const get = (l: WasmLocal): Instr => ["local.get", l];
const set = (l: WasmLocal): Instr => ["local.set", l];
const i32 = (value: number): Instr => ["i32.const", value];
const i64 = (value: number): Instr => ["i64.const", BigInt(value)];
const call = (f: Func): Instr => ["call", f];
const when = (then: readonly Instr[], otherwise: readonly Instr[] = []): Instr => ({
  op: "if",
  result: undefined,
  then,
  else: otherwise,
});
const choose = (result: ValueType, then: readonly Instr[], otherwise: readonly Instr[]): Instr => ({
  op: "if",
  result,
  then,
  else: otherwise,
});
const add = (l: WasmLocal, amount: number): Instr[] => [get(l), i32(amount), ["i32.add"], set(l)];

/** Repeats `body` for as long as `condition` holds. */
function loop(condition: readonly Instr[], body: readonly Instr[]): Instr {
  const label: Label = { name: "loop" };
  return { op: "loop", label, result: undefined, body: [...condition, when([...body, ["br", label]])] };
}

const byte = (character: string): number => character.charCodeAt(0);

// What the host provides

const hostText = func("text", [variable("length", "i32")], [], undefined);
const hostPrint = func("print", [], [], undefined);
const hostFloat = func("format_float", [variable("value", "f64")], ["i32"], undefined);
const hostStop = func(
  "stop",
  [variable("reason", "i32"), variable("line", "i32"), variable("column", "i32")],
  [],
  undefined,
);

const stop = (reason: Stop, line: WasmLocal, column: WasmLocal): Instr[] => [
  i32(reason),
  get(line),
  get(column),
  call(hostStop),
  ["unreachable"],
];

export const position = (at: Position | undefined): Instr[] => [i32(at?.line ?? 0), i32(at?.column ?? 0)];

// Strings

const concat = ((): Func => {
  const [a, b, result] = [variable("a", stringRef), variable("b", stringRef), variable("result", stringRef)];
  return func(
    "concat",
    [a, b],
    [stringRef],
    [
      get(a),
      ["array.len"],
      get(b),
      ["array.len"],
      ["i32.add"],
      ["array.new_default", stringType],
      ["local.tee", result],
      i32(0),
      get(a),
      i32(0),
      get(a),
      ["array.len"],
      ["array.copy", stringType, stringType],
      get(result),
      get(a),
      ["array.len"],
      get(b),
      i32(0),
      get(b),
      ["array.len"],
      ["array.copy", stringType, stringType],
      get(result),
    ],
  );
})();

const equal = ((): Func => {
  const [a, b, i] = [variable("a", stringRef), variable("b", stringRef), variable("i", "i32")];
  return func(
    "string_equal",
    [a, b],
    ["i32"],
    [
      get(a),
      ["array.len"],
      get(b),
      ["array.len"],
      ["i32.ne"],
      when([i32(0), ["return"]]),
      loop(
        [get(i), get(a), ["array.len"], ["i32.lt_u"]],
        [
          ...([get(a), get(i), ["array.get_u", stringType]] as const),
          ...([get(b), get(i), ["array.get_u", stringType]] as const),
          ["i32.ne"],
          when([i32(0), ["return"]]),
          ...add(i, 1),
        ],
      ),
      i32(1),
    ],
  );
})();

/** Less than zero if `a` comes first, more if `b` does. */
const compare = ((): Func => {
  const [a, b] = [variable("a", stringRef), variable("b", stringRef)];
  const [i, difference] = [variable("i", "i32"), variable("difference", "i32")];
  return func(
    "string_compare",
    [a, b],
    ["i32"],
    [
      loop(
        [get(i), get(a), ["array.len"], ["i32.lt_u"], get(i), get(b), ["array.len"], ["i32.lt_u"], ["i32.and"]],
        [
          ...([get(a), get(i), ["array.get_u", stringType]] as const),
          ...([get(b), get(i), ["array.get_u", stringType]] as const),
          ["i32.sub"],
          ["local.tee", difference],
          when([get(difference), ["return"]]),
          ...add(i, 1),
        ],
      ),
      get(a),
      ["array.len"],
      get(b),
      ["array.len"],
      ["i32.sub"],
    ],
  );
})();

const length = ((): Func => {
  const s = variable("s", stringRef);
  return func("string_length", [s], ["i64"], [get(s), ["array.len"], ["i64.extend_i32_u"]]);
})();

/** The part between two positions. Positions outside of the string count as its ends. */
const slice = ((): Func => {
  const [s, start, end] = [variable("s", stringRef), variable("start", "i64"), variable("end", "i64")];
  const [size, result] = [variable("size", "i64"), variable("result", stringRef)];
  const clamp = (l: WasmLocal): Instr[] => [
    ...([get(l), i64(0), ["i64.lt_s"], when([i64(0), set(l)])] as const),
    ...([get(l), get(size), ["i64.gt_s"], when([get(size), set(l)])] as const),
  ];
  return func(
    "substring",
    [s, start, end],
    [stringRef],
    [
      get(s),
      ["array.len"],
      ["i64.extend_i32_u"],
      set(size),
      ...clamp(start),
      ...clamp(end),
      get(end),
      get(start),
      ["i64.lt_s"],
      when([get(start), set(end)]),
      get(end),
      get(start),
      ["i64.sub"],
      ["i32.wrap_i64"],
      ["array.new_default", stringType],
      ["local.tee", result],
      i32(0),
      get(s),
      get(start),
      ["i32.wrap_i64"],
      get(end),
      get(start),
      ["i64.sub"],
      ["i32.wrap_i64"],
      ["array.copy", stringType, stringType],
      get(result),
    ],
  );
})();

const code = ((): Func => {
  const [s, at] = [variable("s", stringRef), variable("at", "i64")];
  const [line, column] = [variable("line", "i32"), variable("column", "i32")];
  return func(
    "char_code",
    [s, at, line, column],
    ["i64"],
    [
      // Unsigned, so that this also catches positions below zero.
      get(at),
      get(s),
      ["array.len"],
      ["i64.extend_i32_u"],
      ["i64.ge_u"],
      when(stop(Stop.NoSuchPosition, line, column)),
      get(s),
      get(at),
      ["i32.wrap_i64"],
      ["array.get_u", stringType],
      ["i64.extend_i32_u"],
    ],
  );
})();

const fromCode = ((): Func => {
  const [n, line, column] = [variable("code", "i64"), variable("line", "i32"), variable("column", "i32")];
  return func(
    "from_char_code",
    [n, line, column],
    [stringRef],
    [
      get(n),
      i64(0xffff),
      ["i64.gt_u"],
      when(stop(Stop.NotACharacterCode, line, column)),
      get(n),
      ["i32.wrap_i64"],
      ["array.new_fixed", stringType, 1],
    ],
  );
})();

// Text that is put together from many pieces goes into a buffer that doubles when it is full.

const buffer: WasmGlobal = {
  name: "buffer",
  type: stringRef,
  mutable: true,
  init: [["array.new_fixed", stringType, 0]],
};
const used: WasmGlobal = { name: "buffer_used", type: "i32", mutable: true, init: [i32(0)] };

const reserve = ((): Func => {
  const [extra, size, larger] = [variable("extra", "i32"), variable("size", "i32"), variable("larger", stringRef)];
  return func(
    "reserve",
    [extra],
    [],
    [
      ["global.get", used],
      get(extra),
      ["i32.add"],
      ["local.tee", size],
      ["global.get", buffer],
      ["array.len"],
      ["i32.gt_u"],
      when([
        get(size),
        i32(2),
        ["i32.mul"],
        i32(64),
        ["i32.add"],
        ["array.new_default", stringType],
        ["local.tee", larger],
        i32(0),
        ["global.get", buffer],
        i32(0),
        ["global.get", used],
        ["array.copy", stringType, stringType],
        get(larger),
        ["global.set", buffer],
      ]),
    ],
  );
})();

const write = ((): Func => {
  const s = variable("s", stringRef);
  return func(
    "write",
    [s],
    [],
    [
      get(s),
      ["array.len"],
      call(reserve),
      ["global.get", buffer],
      ["global.get", used],
      get(s),
      i32(0),
      get(s),
      ["array.len"],
      ["array.copy", stringType, stringType],
      ["global.get", used],
      get(s),
      ["array.len"],
      ["i32.add"],
      ["global.set", used],
    ],
  );
})();

/** Adds one code unit. There has to be room for it. */
const put = ((): Func => {
  const c = variable("c", "i32");
  return func(
    "put",
    [c],
    [],
    [
      ["global.get", buffer],
      ["global.get", used],
      get(c),
      ["array.set", stringType],
      ["global.get", used],
      i32(1),
      ["i32.add"],
      ["global.set", used],
    ],
  );
})();

const take = ((): Func => {
  const result = variable("result", stringRef);
  return func(
    "take",
    [],
    [stringRef],
    [
      ["global.get", used],
      ["array.new_default", stringType],
      ["local.tee", result],
      i32(0),
      ["global.get", buffer],
      i32(0),
      ["global.get", used],
      ["array.copy", stringType, stringType],
      i32(0),
      ["global.set", used],
      get(result),
    ],
  );
})();

const writeInt = ((): Func => {
  const [n, rest, at] = [variable("n", "i64"), variable("rest", "i64"), variable("at", "i32")];
  const nextDigit: Instr[] = [get(rest), i64(10), ["i64.div_u"], ["local.tee", rest], ["i64.eqz"], ["i32.eqz"]];
  const again: Label = { name: "digits" };
  const count: Label = { name: "count" };
  return func(
    "write_int",
    [n],
    [],
    [
      i32(20),
      call(reserve),
      get(n),
      i64(0),
      ["i64.lt_s"],
      // The smallest number has no positive counterpart, but read as unsigned its negation is right.
      when([i32(byte("-")), call(put), i64(0), get(n), ["i64.sub"], set(n)]),
      ["global.get", used],
      set(at),
      get(n),
      set(rest),
      { op: "loop", label: count, result: undefined, body: [...add(at, 1), ...nextDigit, ["br_if", count]] },
      get(at),
      ["global.set", used],
      get(n),
      set(rest),
      {
        op: "loop",
        label: again,
        result: undefined,
        body: [
          ...add(at, -1),
          ["global.get", buffer],
          get(at),
          get(rest),
          i64(10),
          ["i64.rem_u"],
          ["i32.wrap_i64"],
          i32(byte("0")),
          ["i32.add"],
          ["array.set", stringType],
          ...nextDigit,
          ["br_if", again],
        ],
      },
    ],
  );
})();

const writeFloat = ((): Func => {
  const [value, size, i] = [variable("value", "f64"), variable("size", "i32"), variable("i", "i32")];
  return func(
    "write_float",
    [value],
    [],
    [
      get(value),
      call(hostFloat),
      ["local.tee", size],
      call(reserve),
      loop(
        [get(i), get(size), ["i32.lt_u"]],
        [get(i), i32(1), ["i32.shl"], ["i32.load16_u", 0], call(put), ...add(i, 1)],
      ),
    ],
  );
})();

/** Writes a string as a literal, with the same escapes as `quote` in the lexer. */
const writeQuoted = ((): Func => {
  const [s, i, c] = [variable("s", stringRef), variable("i", "i32"), variable("c", "i32")];
  const is = (character: string): Instr[] => [get(c), i32(byte(character)), ["i32.eq"]];
  const letters = (characters: string): Instr[] => [...characters].flatMap((x) => [i32(byte(x)), call(put)]);
  const hex = (digit: readonly Instr[]): Instr[] => [
    ...digit,
    i32(10),
    ["i32.lt_u"],
    choose("i32", [...digit, i32(byte("0")), ["i32.add"]], [...digit, i32(byte("a") - 10), ["i32.add"]]),
    call(put),
  ];
  const high: Instr[] = [get(c), i32(4), ["i32.shr_u"]];
  const low: Instr[] = [get(c), i32(15), ["i32.and"]];
  const simple: [string, string][] = [
    ["\n", "\\n"],
    ["\t", "\\t"],
    ["\r", "\\r"],
    ['"', '\\"'],
    ["\\", "\\\\"],
  ];
  const control: Instr[] = [
    get(c),
    i32(0x20),
    ["i32.lt_u"],
    ...is("\x7f"),
    ["i32.or"],
    when([...letters("\\u{"), ...high, when(hex(high)), ...hex(low), ...letters("}")], [get(c), call(put)]),
  ];
  return func(
    "write_quoted",
    [s],
    [],
    [
      i32(2),
      call(reserve),
      ...letters('"'),
      loop(
        [get(i), get(s), ["array.len"], ["i32.lt_u"]],
        [
          // Room for the longest escape, and for the quote at the end.
          i32(8),
          call(reserve),
          get(s),
          get(i),
          ["array.get_u", stringType],
          set(c),
          ...simple.reduceRight<Instr[]>((rest, [from, to]) => [...is(from), when(letters(to), rest)], control),
          ...add(i, 1),
        ],
      ),
      ...letters('"'),
    ],
  );
})();

// Output

/** Hands a string to the host, in pieces if it is larger than the memory. */
const send = ((): Func => {
  const [s, i, at] = [variable("s", stringRef), variable("i", "i32"), variable("at", "i32")];
  return func(
    "send",
    [s],
    [],
    [
      loop(
        [get(i), get(s), ["array.len"], ["i32.lt_u"]],
        [
          get(at),
          i32(1),
          ["i32.shl"],
          get(s),
          get(i),
          ["array.get_u", stringType],
          ["i32.store16", 0],
          ...add(i, 1),
          ...add(at, 1),
          get(at),
          i32(memoryUnits),
          ["i32.eq"],
          when([get(at), call(hostText), i32(0), set(at)]),
        ],
      ),
      get(at),
      call(hostText),
    ],
  );
})();

const print = ((): Func => {
  const s = variable("s", stringRef);
  return func("print_line", [s], [], [get(s), call(send), call(hostPrint)]);
})();

const fail = ((): Func => {
  const [s, line, column] = [variable("message", stringRef), variable("line", "i32"), variable("column", "i32")];
  return func("fail", [s, line, column], [], [get(s), call(send), ...stop(Stop.Failed, line, column)]);
})();

// Arithmetic

const [dividend, divisor, line, column] = [
  variable("a", "i64"),
  variable("b", "i64"),
  variable("line", "i32"),
  variable("column", "i32"),
];
const checkDivisor: Instr[] = [get(divisor), ["i64.eqz"], when(stop(Stop.DivisionByZero, line, column))];

/** Dividing the smallest number by -1 overflows, which the machine treats as an error. Here it wraps around. */
const div = func(
  "div",
  [dividend, divisor, line, column],
  ["i64"],
  [
    ...checkDivisor,
    get(divisor),
    i64(-1),
    ["i64.eq"],
    choose("i64", [i64(0), get(dividend), ["i64.sub"]], [get(dividend), get(divisor), ["i64.div_s"]]),
  ],
);

const rem = func(
  "rem",
  [dividend, divisor, line, column],
  ["i64"],
  [...checkDivisor, get(dividend), get(divisor), ["i64.rem_s"]],
);

export const runtime = {
  concat,
  equal,
  compare,
  length,
  slice,
  code,
  fromCode,
  write,
  writeInt,
  writeFloat,
  writeQuoted,
  take,
  print,
  fail,
  div,
  rem,
};
