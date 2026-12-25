import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { preludeText } from "../src/check/prelude.js";
import { formatted } from "./helpers.js";

describe("format", () => {
  it("leaves programs in the standard layout alone", () => {
    const tour = readFileSync(new URL("../examples/tour.lark", import.meta.url), "utf8");
    expect(formatted(tour)).toBe(tour);
    expect(formatted(preludeText)).toBe(preludeText);
  });

  it("lays out a program", () => {
    expect(
      formatted(`type   Shape<a> =Circle(a)|Box(width:a,height:a)
type Long = FirstConstructor(Int, String) | SecondConstructor(Int, String) | ThirdConstructor(Int)
let x=1;
fn f(x:Int,(a,b)):Int=match x{0=>{let y=1;y},1 if a=>b,n=>f(n-1,(a,b))}
fn g(value) = if value > 100 then "a rather long string for this" else if value > 10 then "another long string" else "short"
fn h(xs) = { let (a, b) = { 1; (2, 3) }
 xs |> map(fn(x) => { x + 1 }) |> filter(fn(x) => x > 2) |> fold(0, fn(total, x) => total + x) |> show }


fn long() = some_function(first_argument_with_a_name, second_argument_with_a_name, [1, 2, 3], another)
fn sum() = first_operand_with_a_name + second_operand_with_a_name - third_operand_with_a_name * fourth_operand
fn b(x) = if x then { 1 } else { 2 }
`),
    ).toMatchSnapshot();
  });

  it("writes only the parentheses that are needed", () => {
    const line = (expression: string): string => formatted(`let x = ${expression}`).trim().slice("let x = ".length);
    expect(line("((a + b)) * (c * d) + (e)")).toBe("(a + b) * (c * d) + e");
    expect(line("(a - b) - (c - d)")).toBe("a - b - (c - d)");
    expect(line('("a" ++ b) ++ (c ++ d)')).toBe('("a" ++ b) ++ c ++ d');
    expect(line("(fn(x) => x)(1) + (if a then b else c)")).toBe("(fn(x) => x)(1) + (if a then b else c)");
    expect(line("-(5) + -(-5) + -(x.y) + -(x + y)")).toBe("-(5) + -(-5) + -x.y + -(x + y)");
    expect(line("(a |> f) |> (g |> h)")).toBe("a |> f |> (g |> h)");
    expect(line("!(a && b) || (c == d) == e")).toBe("!(a && b) || (c == d) == e");
  });

  it("keeps every comment, close to where it was", () => {
    expect(
      formatted(`// About the file.

// About f.
fn f(x) = { // at the brace
  let y = x // behind y

  // above z
  let z = y + // inside z
    1
  z // the result
  // at the end
}
type T // odd place
  = A // about A
  // above B
  | B(Int)
type U = C | D // behind U
fn g(x) = match x { // which one
  0 => 1, // zero
  // any other
  n => (n // in parentheses
    + 1)
}
// The end.`),
    ).toMatchSnapshot();
  });

  it("keeps numbers as they are written", () => {
    expect(formatted("let x = (1_000, 1.50, 1e3, -2.5e-7)")).toBe("let x = (1000, 1.50, 1e3, -2.5e-7)\n");
  });
});
