import { describe, expect, it } from "vitest";
import { type Options, allOptimizations, compile, noOptimizations } from "../src/compile.js";
import { printModule } from "../src/ir/print.js";
import { printWat } from "../src/wasm/print.js";
import { run } from "./helpers.js";

const ir = (text: string, options: Options = allOptimizations): string => printModule(compile(text, options).ir);

describe("optimizations", () => {
  it("compute what is known when the program is compiled", () => {
    const text =
      'fn main() = print("a" ++ show(match (2 * 3 + 4, Some(1)) { (n, Some(m)) => n == 10 + m - m, _ => false }))';
    expect(ir(text)).toMatchSnapshot();
  });

  it("leave no closure behind when a function is passed to a loop", () => {
    const text = `fn main() = {
  let factor = string_length("abc")
  range(0, 10) |> map(fn(x) => x * factor) |> filter(fn(x) => x > factor) |> fold(0, fn(a, b) => a + b)
}`;
    expect(ir(text, noOptimizations)).toContain("closure");
    expect(ir(text)).not.toContain("closure");
    // Without specializing, the loops still have to be told which function to call.
    expect(ir(text, { ...allOptimizations, specialize: false })).toContain("closure");
  });

  it("turn calls of a function to itself into a loop", () => {
    const text = "fn count(n) = if n == 0 then 0 else count(n - 1)\nfn main() = count(10)";
    expect(printWat(compile(text).module)).toMatch(/loop \$again/);
    expect(printWat(compile(text, { ...allOptimizations, loops: false }).module)).toMatch(/return_call \$count/);
  });

  it("keep effects and failures, even if the result is not used", () => {
    expect(
      run(`fn noisy(x) = { print(show(x)); x }
fn first(a, b) = a
fn main() = {
  let _ = first(noisy(1), noisy(2))
  let unused = (noisy(3), 0)
  let _ = 1 / (noisy(4) - 4)
  print("not reached")
}`),
    ).toEqual(["1", "2", "3", "4", "stopped: division by zero at 6:13"]);
  });

  it("do not change numbers", () => {
    expect(
      run(`fn id(x) = x
fn main() = {
  print(show((id(-0.0) + 0.0, id(-0.0) * 1.0, id(0.1) + 0.2, 0.1 + 0.2, 9223372036854775807 + 1, id(5) * 1 + 0)))
  print(show(((0.0 / 0.0) == (0.0 / 0.0), -7 / 2, -7 % 2, shift_left(1, 64), shift_right(-1, 70))))
}`),
    ).toEqual([
      "(0.0, -0.0, 0.30000000000000004, 0.30000000000000004, -9223372036854775808, 5)",
      "(false, -3, -1, 1, -1)",
    ]);
  });

  it("stop at some point, whatever the program", () => {
    // Each function calls the one before twice, so inlining everything would give 2^40 copies.
    const chain = Array.from({ length: 40 }, (_, i) => `fn f${i + 1}(x) = f${i}(x) + f${i}(x + 1)`).join("\n");
    expect(
      compile(`fn f0(x) = x\n${chain}\nfn main() = if char_code("a", 0) == 97 then 0 else f40(1)`).wasm.length,
    ).toBeLessThan(200_000);
    const doubling = Array.from({ length: 40 }, (_, i) => `  let s${i + 1} = s${i} ++ s${i}`).join("\n");
    expect(
      compile(
        `fn long() = {\n  let s0 = "ab"\n${doubling}\n  s40\n}\nfn main() = if char_code("a", 0) == 97 then "" else long()`,
      ).wasm.length,
    ).toBeLessThan(10_000);
  });
});
