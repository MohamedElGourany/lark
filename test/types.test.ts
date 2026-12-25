import { describe, expect, it } from "vitest";
import { messages, typesOf } from "./helpers.js";

/** The type of one expression. */
const typeOf = (expression: string): string => typesOf(`let it = ${expression}`)["it"]!;

describe("inference", () => {
  it.each([
    ["fn(x) => x", "(a) -> a"],
    ["fn(f, g) => fn(x) => f(g(x))", "((a) -> b, (c) -> a) -> (c) -> b"],
    ["fn(x, y) => x * y + x", "(a, a) -> a where a: Num"],
    ["fn(x, y) => x == y && x < y", "(a, a) -> Bool where a: Ord"],
    ["fn(x) => x * 2.0", "(Float) -> Float"],
    ["[Some(1), None]", "List<Option<Int>>"],
    ["fn(p) => { let (a, b) = p; (b, a) }", "((a, b)) -> (b, a)"],
    ["[1, 2] |> map(fn(x) => to_float(x)) |> fold(0.0, fn(a, b) => a + b)", "Float"],
  ])("%s has type %s", (expression, type) => {
    expect(typeOf(expression)).toBe(type);
  });

  it("lets a local definition be used at several types", () => {
    expect(typeOf("{ let pair = fn(x) => (x, x); (pair(1), pair(true)) }")).toBe("((Int, Int), (Bool, Bool))");
    expect(typeOf("{ let none = []; ([1, ..none], [true, ..none]) }")).toBe("(List<Int>, List<Bool>)");
  });

  it("does not generalize a value that takes work", () => {
    expect(messages("let xs = reverse([])\nlet a = [1, ..xs]\nlet b = [true, ..xs]")).toMatchSnapshot();
  });

  it("finds the most general type of functions in any order", () => {
    // `even` and `odd` depend on each other, `twice` on neither. Both of its uses must be possible.
    expect(
      typesOf(`fn use() = (twice(1), twice("a"), even(3))
fn even(n) = n == 0 || odd(n - 1)
fn odd(n) = n != 0 && even(n - 1)
fn twice(x) = (x, x)`),
    ).toEqual({
      twice: "(a) -> (a, a)",
      even: "(Int) -> Bool",
      odd: "(Int) -> Bool",
      use: "() -> ((Int, Int), (String, String), Bool)",
    });
  });

  it("reads, updates and matches labelled fields", () => {
    expect(
      typesOf(`type Point<a> = Point(x: a, y: a)
fn norm(p) = p.x * p.x + p.y * p.y
fn right(p) = Point(..p, x: p.x + 1)
fn flat(p) = match p { Point(y: 0, ..) => true, _ => false }`),
    ).toEqual({
      norm: "(Point<a>) -> a where a: Num",
      right: "(Point<Int>) -> Point<Int>",
      flat: "(Point<Int>) -> Bool",
    });
  });

  it("gives lambdas the types their context asks for", () => {
    expect(
      typesOf(`type A = A(name: String)
type B = B(name: Int)
fn names(xs: List<A>) = xs |> map(fn(x) => x.name)`)["names"],
    ).toBe("(List<A>) -> List<String>");
  });

  it("accepts annotations and keeps the names in them", () => {
    expect(typesOf("fn first(pair: (left, right)): left = { let (a, _) = pair; a }")["first"]).toBe(
      "((left, right)) -> left",
    );
  });
});

describe("type errors", () => {
  it("reports several at once", () => {
    expect(
      messages(`fn total(prices) = fold(prices, 0, fn(a, b) => a + b)

fn main() = {
  let price = 12
  let label = "price: " + price
  let sum = total([1, 2, "3"])
  if sum then print(sum) else ()
  pritn("done")
}`),
    ).toMatchSnapshot();
  });

  it.each([
    ["both types, and where each came from", 'fn area(r) = 3.14 * r\n\nlet a = area("2")'],
    ["mixed numbers", "let x = 1.5 * 2"],
    ["branches", 'fn f(x) = if x then 1 else "one"'],
    ["cases", 'fn f(x) = match x {\n  0 => "zero"\n  n => n\n}'],
    ["pattern of another type", "fn f(x: Int) = match x {\n  Some(n) => n\n  None => 0\n}"],
    ["part of a type", 'let xs: List<(Int, String)> = [(1, "a"), (2, 3)]'],
    ["infinite type", "fn f(x) = f([x])"],
    ["too few arguments", "fn add(a, b) = a + b\nlet inc = add(1)"],
    ["not a function", "let x = 5\nlet y = x(1)"],
    ["comparing functions", "let same = abs == abs"],
    ["comparing a type that holds functions", "type T = T((Int) -> Int)\nfn f(a: T, b) = a == b"],
    ["ordering lists", "let x = [1] < [2]"],
    ["annotation too general", "fn f(x: a): a = x + 1"],
    ["annotations that are the same", "fn f(x: a, y: b) = [x, y]"],
    ["wrong annotation", 'fn f(x: Int): String = x\n\nlet s: Int = "a"'],
    ["recursive function with two results", "fn f(n) = if f(n - 1) == 0 then true else false"],
    ["unused value", "fn f() = {\n  1 + 1\n  2\n}"],
    ["print of a number", "fn main() = print(42)"],
    ["pipe", 'let n = "abc" |> length'],
    ["constant that depends on itself", "let a = f()\nfn f() = b\nlet b = a + 1"],
    ["duplicate definitions", "fn f() = 1\nfn f() = 2"],
    ["main with parameters", "fn main(args) = args"],
  ])("explains: %s", (_, text) => {
    expect(messages(text)).toMatchSnapshot();
  });
});

describe("names", () => {
  it.each([
    ["misspelled variable", "fn f(value) = valeu + 1"],
    ["misspelled constructor", "let x = Soem(1)"],
    ["misspelled type", "fn f(x: Strin) = x"],
    ["type used as constructor", "type Shape = Circle(Int) | Square(Int)\nlet x = Shape(1)"],
    ["misspelled field", "type P = P(width: Int)\nfn f(p: P) = p.widht"],
    ["missing and repeated fields", "type P = P(x: Int, y: Int)\nlet a = P(x: 1)\nlet b = P(x: 1, x: 2, y: 3)"],
    ["ambiguous field", "type A = A(id: Int)\ntype B = B(id: Int)\nfn f(v) = v.id"],
    ["type arguments", "fn f(x: List) = x\nfn g(x: Int<Int>) = x"],
    ["growing type", "type Nest<a> = End | More(a, Nest<(a, a)>)"],
    ["unknown type variable", "type Box<a> = Box(b)"],
  ])("explains: %s", (_, text) => {
    expect(messages(text)).toMatchSnapshot();
  });
});

describe("coverage", () => {
  const missing = (type: string, cases: string): string | undefined =>
    /(?:\^ )(.*) not covered/.exec(messages(`${shapes}fn f(x: ${type}) = match x {\n  ${cases}\n}`))?.[1];
  const shapes = "type Shape = Circle(Int) | Box(width: Int, height: Int) | Dot\n";

  it.each([
    ["Bool", "true => 1", "`false`"],
    ["Option<Bool>", "None => 1\n  Some(true) => 2", "`Some(false)`"],
    ["List<Int>", "[] => 1\n  [_] => 2", "`[_, _, ..]`"],
    ["List<Bool>", "[] => 1\n  [true, ..] => 2", "`[false, ..]`"],
    ["(Bool, Bool)", "(true, _) => 1\n  (_, true) => 2", "`(false, false)`"],
    ["Shape", "Circle(0) => 1", "`Box(..)`, `Dot`, `Circle(_)`"],
    ["Shape", "Circle(_) => 1\n  Dot => 2\n  Box(width: 1, ..) => 3", "`Box(..)`"],
    ["(Shape, Shape)", "(Dot, Dot) => 1", "`(Circle(_), _)`, `(Box(..), _)`, `(Dot, Circle(_))` and more"],
    ["Int", "0 => 1", "`_`"],
    ["String", '"a" => 1\n  s if s == "b" => 2', "`_`"],
    ["Shape", "Circle(_) => 1\n  Dot => 2\n  Box(..) => 3", undefined],
    ["(List<Int>, List<Int>)", "([], _) => 1\n  (_, []) => 2\n  ([_, ..], [_, ..]) => 3", undefined],
  ])("%s with %j lacks %s", (type, cases, expected) => {
    expect(missing(type, cases)).toBe(expected);
  });

  it("points out cases that are never reached", () => {
    expect(
      messages("fn f(x) = match x {\n  (true, _) => 1\n  (_, false) => 2\n  (true, true) => 3\n  _ => 4\n  _ => 5\n}"),
    ).toMatchSnapshot();
  });

  it("wants patterns outside of a match to fit everything", () => {
    expect(messages("fn f(x) = {\n  let Some(y) = x\n  y\n}\nlet g = fn([a]) => a")).toMatchSnapshot();
  });
});
