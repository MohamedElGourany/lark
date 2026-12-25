import { expect, it } from "vitest";
import { check } from "../src/check/check.js";
import { typeAt } from "../src/check/hover.js";

const text = `type P = P(x: Int, y: Float)
fn twice(f, x) = f(f(x))
fn main() = {
  let p = P(1, 2.5)
  twice(fn(n) => n + p.x, 3)
}`;

/** The type at the first place where `needle` occurs, moved by `skip` characters. */
function at(needle: string, skip = 0): string | undefined {
  const hover = typeAt(check(text), text.indexOf(needle) + skip);
  return hover && `${hover.name ?? text.slice(hover.span.start, hover.span.end)} : ${hover.type}`;
}

it("gives the type of what is under the cursor", () => {
  expect(at("twice")).toBe("twice : ((a) -> a, a) -> a");
  expect(at("twice(fn")).toBe("twice : ((Int) -> Int, Int) -> Int");
  expect(at("p =")).toBe("p : P");
  expect(at(".x", 1)).toBe("x : Int");
  expect(at("n + p", 2)).toBe("n + p.x : Int");
  expect(at("2.5")).toBe("2.5 : Float");
  expect(at("type")).toBeUndefined();
});

it("still knows types in a program with errors", () => {
  const broken = 'fn f(x) = x + 1\nfn g() = f("a"';
  expect(typeAt(check(broken), 3)?.type).toBe("(Int) -> Int");
});
