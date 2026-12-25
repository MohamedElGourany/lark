import { Diagnostics } from "../diagnostics.js";
import type { Program } from "../syntax/ast.js";
import { parse } from "../syntax/parser.js";
import { type Checked, type Globals, infer } from "./infer.js";
import {
  Class,
  Float,
  Fn,
  Int,
  type Scheme,
  Str,
  type Type,
  type TypeVar,
  Unit,
  freshVar,
  primitiveTypes,
  prune,
} from "./types.js";

/** The functions that are part of the language and not written in it. Those with `__` are for the prelude only. */
export type Primitive =
  | "print"
  | "show"
  | "fail"
  | "to_float"
  | "truncate"
  | "floor"
  | "ceiling"
  | "sqrt"
  | "bit_and"
  | "bit_or"
  | "bit_xor"
  | "shift_left"
  | "shift_right"
  | "string_length"
  | "substring"
  | "char_code"
  | "from_char_code"
  | "__write"
  | "__written";

const a = freshVar(1, Class.Any, "a");

const signatures: Record<Primitive, { type: Type; vars?: TypeVar[] }> = {
  print: { type: Fn([Str()], Unit()) },
  show: { type: Fn([a], Str()), vars: [a] },
  fail: { type: Fn([Str()], a), vars: [a] },
  to_float: { type: Fn([Int()], Float()) },
  truncate: { type: Fn([Float()], Int()) },
  floor: { type: Fn([Float()], Float()) },
  ceiling: { type: Fn([Float()], Float()) },
  sqrt: { type: Fn([Float()], Float()) },
  bit_and: { type: Fn([Int(), Int()], Int()) },
  bit_or: { type: Fn([Int(), Int()], Int()) },
  bit_xor: { type: Fn([Int(), Int()], Int()) },
  shift_left: { type: Fn([Int(), Int()], Int()) },
  shift_right: { type: Fn([Int(), Int()], Int()) },
  string_length: { type: Fn([Str()], Int()) },
  substring: { type: Fn([Str(), Int(), Int()], Str()) },
  char_code: { type: Fn([Str(), Int()], Int()) },
  from_char_code: { type: Fn([Int()], Str()) },
  __write: { type: Fn([Str()], Unit()) },
  __written: { type: Fn([], Str()) },
};

export const primitives = Object.keys(signatures) as Primitive[];

export const preludeText = `// Every program can use these definitions.

type Option<a> = None | Some(a)

type Result<a, e> = Ok(a) | Error(e)

// Lists

fn length(xs) = {
  fn count(xs, n) = match xs {
    [] => n
    [_, ..rest] => count(rest, n + 1)
  }
  count(xs, 0)
}

fn is_empty(xs) = match xs {
  [] => true
  _ => false
}

fn fold(xs, start, f) = match xs {
  [] => start
  [x, ..rest] => fold(rest, f(start, x), f)
}

fn onto(xs, ys) = match xs {
  [] => ys
  [x, ..rest] => onto(rest, [x, ..ys])
}

fn reverse(xs) = onto(xs, [])

fn append(xs, ys) = onto(reverse(xs), ys)

fn map(xs, f) = {
  fn go(xs, done) = match xs {
    [] => reverse(done)
    [x, ..rest] => go(rest, [f(x), ..done])
  }
  go(xs, [])
}

fn filter(xs, keep) = {
  fn go(xs, done) = match xs {
    [] => reverse(done)
    [x, ..rest] => go(rest, if keep(x) then [x, ..done] else done)
  }
  go(xs, [])
}

fn flat_map(xs, f) = {
  fn go(xs, done) = match xs {
    [] => reverse(done)
    [x, ..rest] => go(rest, onto(f(x), done))
  }
  go(xs, [])
}

fn each(xs, f: (a) -> ()): () = match xs {
  [] => ()
  [x, ..rest] => {
    f(x)
    each(rest, f)
  }
}

// The numbers from start up to but not including end.
fn range(start, end) = {
  fn go(n, done) = if n < start then done else go(n - 1, [n, ..done])
  if start < end then go(end - 1, []) else []
}

fn sum(xs) = fold(xs, 0, fn(total, x) => total + x)

fn any(xs, test) = match xs {
  [] => false
  [x, ..rest] => test(x) || any(rest, test)
}

fn all(xs, test) = match xs {
  [] => true
  [x, ..rest] => test(x) && all(rest, test)
}

fn find(xs, test) = match xs {
  [] => None
  [x, ..rest] => if test(x) then Some(x) else find(rest, test)
}

fn contains(xs, wanted) = match xs {
  [] => false
  [x, ..rest] => x == wanted || contains(rest, wanted)
}

fn take(xs, count) = {
  fn go(xs, n, done) = match xs {
    [x, ..rest] if n > 0 => go(rest, n - 1, [x, ..done])
    _ => reverse(done)
  }
  go(xs, count, [])
}

fn drop(xs, count) = match xs {
  [_, ..rest] if count > 0 => drop(rest, count - 1)
  _ => xs
}

fn zip(xs, ys) = {
  fn go(xs, ys, done) = match (xs, ys) {
    ([x, ..more], [y, ..others]) => go(more, others, [(x, y), ..done])
    _ => reverse(done)
  }
  go(xs, ys, [])
}

// A merge sort. Items that are equal keep their order.
fn sort_by(xs, before) = {
  fn merge(xs, ys, done) = match (xs, ys) {
    ([], _) => onto(done, ys)
    (_, []) => onto(done, xs)
    ([x, ..more], [y, ..others]) =>
      if before(y, x) then merge(xs, others, [y, ..done])
      else merge(more, ys, [x, ..done])
  }
  fn pass(lists, done) = match lists {
    [a, b, ..rest] => pass(rest, [merge(a, b, []), ..done])
    [a] => reverse([a, ..done])
    [] => reverse(done)
  }
  fn go(lists) = match lists {
    [] => []
    [only] => only
    _ => go(pass(lists, []))
  }
  go(map(xs, fn(x) => [x]))
}

fn sort(xs) = sort_by(xs, fn(x, y) => x < y)

// Options and results

fn with_default(option, default) = match option {
  Some(x) => x
  None => default
}

fn map_option(option, f) = match option {
  Some(x) => Some(f(x))
  None => None
}

// Numbers

fn abs(n) = if n < n - n then -n else n

fn min(x, y) = if y < x then y else x

fn max(x, y) = if y > x then y else x

fn round(x) = floor(x + 0.5)

// Strings

fn join(strings, separator) = match strings {
  [] => ""
  [first, ..rest] => {
    fn go(strings) = match strings {
      [] => __written()
      [s, ..rest] => {
        __write(separator)
        __write(s)
        go(rest)
      }
    }
    __write(first)
    go(rest)
  }
}

fn split(text, separator) = {
  let size = string_length(separator)
  let last = string_length(text) - size
  fn go(start, at, done) =
    if at > last then reverse([substring(text, start, string_length(text)), ..done])
    else if substring(text, at, at + size) == separator then
      go(at + size, at + size, [substring(text, start, at), ..done])
    else go(start, at + 1, done)
  if size == 0 then map(range(0, string_length(text)), fn(i) => substring(text, i, i + 1))
  else go(0, 0, [])
}

fn repeat(text, count) = join(map(range(0, count), fn(_) => text), "")

fn parse_int(text) = {
  let size = string_length(text)
  let negative = size > 0 && char_code(text, 0) == 45
  // Counting below zero reaches the smallest number, which has no positive counterpart.
  fn go(at, value) =
    if at == size then
      if negative then Some(value)
      else if value == -9223372036854775808 then None
      else Some(-value)
    else {
      let digit = char_code(text, at) - 48
      if digit < 0 || digit > 9 then None
      else if value < (digit + -9223372036854775808) / 10 then None
      else go(at + 1, value * 10 - digit)
    }
  let start = if negative then 1 else 0
  if start == size then None else go(start, 0)
}
`;

function builtins(): Globals {
  return {
    types: new Map(primitiveTypes.map((type) => [type.name, type])),
    constructors: new Map(),
    values: new Map(
      primitives.map((name) => {
        const { type, vars = [] } = signatures[name];
        return [name, { name, kind: "builtin", span: undefined, scheme: { vars, type } }];
      }),
    ),
  };
}

let checked: (Checked & { readonly program: Program }) | undefined;

/** The checked prelude. It is the same for every program, so it is read once. */
export function prelude(): Checked & { readonly program: Program } {
  if (checked) return checked;
  const diagnostics = new Diagnostics();
  const { program } = parse(preludeText, diagnostics);
  const result = infer(program, builtins(), diagnostics);
  const first = diagnostics.list[0];
  if (first) throw new Error(`the prelude is broken at ${first.at.span.start}: ${first.message}`);
  for (const name of primitives) if (name.startsWith("__")) result.globals.values.delete(name);
  // Its text is not shown to anyone, so error messages must not point into it.
  for (const binding of result.globals.values.values()) binding.scheme = withoutOrigins(binding.scheme);
  checked = { ...result, program };
  return checked;
}

function withoutOrigins({ vars, type }: Scheme): Scheme {
  const strip = (type: Type): Type => {
    const t = prune(type);
    switch (t.kind) {
      case "var":
        return t;
      case "data":
        return { ...t, args: t.args.map(strip), from: undefined };
      case "tuple":
        return { ...t, items: t.items.map(strip), from: undefined };
      case "fn":
        return { ...t, params: t.params.map(strip), result: strip(t.result), from: undefined };
    }
  };
  return { vars, type: strip(type) };
}
