import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run } from "./helpers.js";

/** The value of one expression, as text. */
const value = (expression: string): string => run(`fn main() = show(${expression}) |> print`)[0]!;

describe("values", () => {
  it.each([
    ["7 / 2, -7 / 2, 7 % -2, -7 % 2", "(3, -3, 1, -1)"],
    ["9223372036854775807 + 1", "-9223372036854775808"],
    ["-9223372036854775808 / (0 - 1)", "-9223372036854775808"],
    ["-9223372036854775808 % (0 - 1)", "0"],
    ["bit_and(12, 10), bit_or(12, 10), bit_xor(12, 10), shift_left(1, 65), shift_right(-8, 1)", "(8, 14, 6, 2, -4)"],
    ["1.0 / 3.0, 2.0, -0.0, 1e300 * 1e10, 1e21, 0.0 / 0.0", "(0.3333333333333333, 2.0, -0.0, Infinity, 1e+21, NaN)"],
    ["0.0 / 0.0 == 0.0 / 0.0, [0.0] == [-0.0]", "(false, true)"],
    [
      "truncate(-2.7), truncate(1e300), truncate(0.0 / 0.0), to_float(3), floor(-0.5), round(2.5)",
      "(-2, 9223372036854775807, 0, 3.0, -1.0, 3.0)",
    ],
    ['"tab\\t \\"quoted\\" \\\\ \\u{7} \\u{1F426}"', '"tab\\t \\"quoted\\" \\\\ \\u{7} 🐦"'],
    ['"a" < "b", "a" < "B", "ab" < "a", "" < "a", "b" >= "a"', "(true, false, false, true, true)"],
    ['substring("hello", 1, 3), substring("hello", -5, 99), substring("hello", 3, 1)', '("el", "hello", "")'],
    [
      'split("a,b,,c", ","), join(["x", "y"], "-"), split("abc", ""), repeat("ab", 3)',
      '(["a", "b", "", "c"], "x-y", ["a", "b", "c"], "ababab")',
    ],
    [
      'map(["12", "-7", "", "-", "1x", "9223372036854775807", "9223372036854775808", "-9223372036854775808"], parse_int)',
      "[Some(12), Some(-7), None, None, None, Some(9223372036854775807), None, Some(-9223372036854775808)]",
    ],
    ['(), (1, (2, [])), Some(None), [Some((true, "x"))]', '((), (1, (2, [])), Some(None), [Some((true, "x"))])'],
    ["fn(x) => x + 1, print", "(<function>, <function>)"],
    [
      "sort([3, 1, 2]), sort_by([(1, 9), (0, 8), (1, 7)], fn((a, _), (b, _)) => a < b)",
      "([1, 2, 3], [(0, 8), (1, 9), (1, 7)])",
    ],
    [
      "take([1, 2, 3], 2), drop([1, 2, 3], 2), zip([1, 2, 3], [true, false]), flat_map([1, 2], fn(x) => [x, x])",
      "([1, 2], [3], [(1, true), (2, false)], [1, 1, 2, 2])",
    ],
    [
      'any([1, 2], fn(x) => x > 1), all([1, 2], fn(x) => x > 1), find([1, 2], fn(x) => x > 1), contains(["a"], "a")',
      "(true, false, Some(2), true)",
    ],
  ])("%s", (expression, expected) => {
    expect(value(expression.includes(",") ? `(${expression})` : expression)).toBe(expected);
  });
});

describe("data types", () => {
  const types = `type Color = Red | Green | Blue
type Shape = Dot | Circle(radius: Float) | Box(Int, Int) | Named(String, Shape)
type Pair<a, b> = Pair(first: a, second: b)
`;

  it("stores every kind of type and shows it", () => {
    expect(
      run(`${types}fn main() = {
  print(show([Red, Green, Blue]))
  print(show([Dot, Circle(1.5), Box(1, -2), Named("x", Dot)]))
  let p = Pair(first: 1, second: "one")
  print(show((p, Pair(..p, first: 2), p.second)))
}`),
    ).toEqual([
      "[Red, Green, Blue]",
      '[Dot, Circle(radius: 1.5), Box(1, -2), Named("x", Dot)]',
      '(Pair(first: 1, second: "one"), Pair(first: 2, second: "one"), "one")',
    ]);
  });

  it("compares by structure", () => {
    expect(
      run(`${types}fn main() = {
  print(show((Red == Red, Red == Blue, Box(1, 2) == Box(1, 2), Box(1, 2) == Box(1, 3), Dot == Circle(0.0))))
  print(show((Pair([1], Some("a")) == Pair([1], Some("a")), [1, 2] == [1], () == ())))
}`),
    ).toEqual(["(true, false, true, false, false)", "(true, false, true)"]);
  });

  it("computes fields in the order they are written", () => {
    expect(
      run(`${types}fn say(x) = { print(show(x)); x }
fn main() = {
  let p = Pair(second: say(1), first: say(2))
  let q = Pair(..{ print("base"); p }, second: say(3))
  print(show(q))
}`),
    ).toEqual(["1", "2", "base", "3", "Pair(first: 2, second: 3)"]);
  });
});

describe("pattern matching", () => {
  it("tries the cases in order", () => {
    expect(
      run(`fn describe(x) = match x {
  (0, _) => "zero first"
  (_, [a, b, ..rest]) if a == b => "twins, then " ++ show(rest)
  (n, [_, ..]) if n > 10 => "large"
  (_, [only]) => "only " ++ show(only)
  (1, _) => "one"
  _ => "other"
}
fn main() = each([(0, []), (5, [2, 2, 3]), (11, [1]), (3, [7]), (1, [1, 2]), (2, [1, 2])], fn(x) => print(describe(x)))`),
    ).toEqual(["zero first", "twins, then [3]", "large", "only 7", "one", "other"]);
  });

  it("matches literals of every kind", () => {
    expect(
      run(`fn f(x) = match x {
  ("yes", true) => 1
  ("yes", false) => 2
  (_, true) => 3
  ("no", _) => 4
  (s, _) => string_length(s)
}
fn g(n) = match n { -1 => "minus", 0 => "zero", 1 => "one", _ => "many" }
fn main() = {
  print(show(map([("yes", true), ("yes", false), ("no", true), ("no", false), ("maybe", false)], f)))
  print(show(map([-1, 0, 1, 2], g)))
}`),
    ).toEqual(["[1, 2, 3, 4, 5]", '["minus", "zero", "one", "many"]']);
  });

  it("uses the same body for an arm that is reached in several ways", () => {
    expect(
      run(`type T = A | B | C | D
fn f(x, y) = match (x, y) {
  (A, A) => "same"
  (_, B) => "second is B"
  (B, z) => "first is B, then " ++ show(z)
  (z, _) => "first is " ++ show(z)
}
fn main() = each([A, B, C, D], fn(x) => print(show(map([A, B, C, D], fn(y) => f(x, y)))))`),
    ).toMatchSnapshot();
  });
});

describe("functions", () => {
  it("closes over what is around it", () => {
    expect(
      run(`fn counter(start) = {
  let step = start * 2
  fn up(n) = if n > 100 then n else down(n + step)
  fn down(n) = up(n - start)
  (up, fn() => step, down)
}
fn main() = {
  let (up, step, down) = counter(3)
  print(show((up(0), step(), down(200))))
}`),
    ).toEqual(["(102, 6, 197)"]);
  });

  it("makes a version for each type a definition is used at", () => {
    expect(
      run(`fn main() = {
  let empty = []
  let twice = fn(f) => fn(x) => f(f(x))
  fn pair(x) = (x, x)
  fn both(x, y) = (pair(x), pair(y))
  print(show((both(1, "a"), both(2.5, [()]), [1, ..empty], ["a", ..empty])))
  print(show((twice(fn(x) => x * 3)(2), twice(fn(s) => s ++ "!")("hey"))))
}`),
    ).toEqual(['(((1, 1), ("a", "a")), ((2.5, 2.5), ([()], [()])), [1], ["a"])', '(18, "hey!!")']);
  });

  it("passes built-in functions and constructors as values", () => {
    expect(
      run(`fn main() = {
  each(["a", "b"], print)
  print(show(map([1, 2], Some)))
  print(show(zip([1, 2], [3, 4]) |> map(fn((a, b)) => bit_or(a, b))))
}`),
    ).toEqual(["a", "b", "[Some(1), Some(2)]", "[3, 6]"]);
  });

  it("computes constants in the order they depend on each other", () => {
    expect(
      run(`let a = { print("a"); b + 1 }
let b = { print("b"); double(20) }
let c = { print("c"); 0 }
fn double(x) = x * 2
fn main() = a`),
    ).toEqual(["b", "a", "c", "41"]);
  });

  it("computes arguments from left to right, a piped value first", () => {
    expect(
      run(`fn say(name, x) = { print(name); x }
fn pick(a, b, c) = b
fn main() = {
  let _ = say("x", 1) |> pick(say("y", 2), say("z", 3))
  let _ = say("x", 1) |> say("f", fn(n, m) => n + m)(say("m", 2))
  ()
}`),
    ).toEqual(["x", "y", "z", "x", "f", "m"]);
  });
});

describe("failures", () => {
  it.each([
    ["division", "fn main() = {\n  let zero = 0\n  1 / zero\n}", "stopped: division by zero at 3:5"],
    ["remainder", "fn main() = 1 % (1 - 1)", "stopped: division by zero at 1:15"],
    ["fail", 'fn main() = {\n  print("before")\n  fail("it broke")\n}', "stopped: it broke at 3:3"],
    ["character code", 'fn main() = char_code("abc", 3)', "stopped: there is no character at this position at 1:13"],
    ["not a character", "fn main() = from_char_code(-1)", "stopped: a character code is between 0 and 65535 at 1:13"],
    [
      "passed as a value",
      'fn main() = {\n  let _ = map(["a"], fail)\n  map([""], fn(s) => s) |> each(fail)\n}',
      "stopped: a at 2:22",
    ],
  ])("%s", (_, text, message) => {
    expect(run(text).at(-1)).toBe(message);
  });
});

describe("the stack", () => {
  it("does not grow with calls in tail position", () => {
    expect(
      run(`fn even(n) = n == 0 || odd(n - 1)
fn odd(n) = n != 0 && even(n - 1)
fn count(n, f) = match n { 0 => f(n), _ => count(n - 1, f) }
type Next = Next((Int, Next) -> String)
fn bounce(n, next) = match next {
  Next(f) => if n == 0 then "done" else f(n - 1, next)
}
fn main() = {
  print(show(even(100001)))
  print(show(count(100000, fn(x) => x)))
  print(bounce(100000, Next(bounce)))
  let big = range(0, 50000)
  print(show(sum(big)))
  print(show(big == map(big, fn(x) => x)))
}`),
    ).toEqual(["false", "0", "done", "1249975000", "true"]);
  });
});

describe("text output", () => {
  it("passes on strings that are larger than the memory", () => {
    const [line] = run('fn main() = print(repeat("0123456789", 7000))');
    expect(line).toBe("0123456789".repeat(7000));
  });

  it("takes string literals of any length", () => {
    const text = "lark ".repeat(5000);
    expect(run(`fn main() = print("${text}")`)).toEqual([text]);
  });
});

describe("unusual programs", () => {
  it.each([
    `type Option<a> = Nothing | Just(a)
fn map(x, f) = match x { Nothing => Nothing, Just(v) => Just(f(v)) }
fn main() = (map(Just(1), fn(x) => x + 1), find([1], fn(x) => x == 1))`,
    `let empty = []
let pair = ([], None)
fn main() = ([1, ..empty], ["a", ..empty], pair, { let (a, b) = pair; ([true, ..a], b) })`,
    `fn outer(x) = {
  let k = x
  fn poly(y) = (k, y, inner(3))
  fn inner(n) = if n == 0 then [k] else [k, ..inner(n - 1)]
  (poly(1), poly("s"), map([1, 2], poly))
}
fn main() = (outer("o"), outer(2.5))`,
    `fn main() = [Some(fn(x) => x + 1), None] |> map(fn(o) => match o { Some(f) => f(1), None => 0 })`,
    `fn compose(fs) = fold(fs, fn(x) => x, fn(acc, f) => fn(x) => f(acc(x)))
fn main() = compose([fn(x) => x + 1, fn(x) => x * 2, abs])(-5)`,
    `type Unit = Unit
type T = A(Bool, ()) | B(Unit) | C
fn main() = (A(true, ()) == A(true, ()), B(Unit) == B(Unit), B(Unit) == C, [A(false, ()), B(Unit), C], Unit)`,
    `fn f(x) = match x { [[a, ..], [b], ..] => a + b, [[], ..rest] => length(rest), [[a]] => a, _ => -1 }
fn main() = map([[[1, 2], [3]], [[], [1]], [[7]], [[1, 2]], []], f)`,
    `type R = R(f: (Int) -> Int, n: Int)
fn main() = { let r = R(f: fn(x) => x * 2, n: 4); (r.f)(r.n) + r.f(1) }`,
    `fn show(x) = "mine"
fn main() = print(show(1))`,
    `type E = E(E2) | L
type E2 = E2(E, Int)
fn d(e) = match e { L => 0, E(E2(x, n)) => n + d(x) }
fn main() = d(E(E2(E(E2(L, 3)), 4)))`,
    `fn ack(m, n) = if m == 0 then n + 1 else if n == 0 then ack(m - 1, 1) else ack(m - 1, ack(m, n - 1))
fn main() = ack(2, 9)`,
    `fn main() = { fn a(x) = b(x); fn b(x) = if x > 3 then x else a(x + 1); let z = a; (z(0), a(1)) }`,
    `fn main() = truncate(-9223372036854775808.0) == -9223372036854775808 && 1_000 == 1000`,
    `fn apply(f) = f()
fn main() = apply(fn() => apply(fn() => apply))`,
    `type W<a> = W(value: a)
fn get(w) = w.value
fn main() = (get(W(1)), get(W("x")), W(..W(1), value: 2), W(value: W(3)).value.value)`,
  ])("%s", (text) => {
    expect(run(text)).toMatchSnapshot();
  });
});

it("runs the tour", () => {
  const text = readFileSync(new URL("../examples/tour.lark", import.meta.url), "utf8");
  expect(run(text)).toEqual([
    "areas: [3.14159, 7.0]",
    "sorted: [1, 3, 4, 5, 8]",
    "multiples of three up to 100 add up to 1683",
  ]);
});
