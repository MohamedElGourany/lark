import { describe, expect, it } from "vitest";
import { compileChecked } from "../src/compile.js";
import { fuzz } from "../src/fuzz/fuzz.js";
import { encode } from "../src/wasm/encode.js";
import { type Instr, contentsOf, isPlain } from "../src/wasm/module.js";

describe("random programs", () => {
  it("give the same result compiled and interpreted, and survive formatting", { timeout: 120_000 }, () => {
    const report = fuzz({ count: 300, seed: 1 });
    expect(report.failures).toEqual([]);
    expect(report.finished).toBeGreaterThan(200);
  });

  it("find a bug in the compiler and reduce it to a small program", { timeout: 120_000 }, () => {
    /** Turns every multiplication into an addition, in a compiled module. */
    const breakBody = (body: readonly Instr[]): Instr[] =>
      body.map((instr): Instr => {
        if (isPlain(instr)) return instr[0] === "i64.mul" ? ["i64.add"] : instr;
        if (instr.op === "if") return { ...instr, then: breakBody(instr.then), else: breakBody(instr.else) };
        return { ...instr, body: breakBody(instr.body) };
      });
    const report = fuzz({
      count: 40,
      seed: 1,
      compiler: (result, source, options) => {
        const { module } = compileChecked(result, source, options);
        for (const func of contentsOf(module).funcs) func.body = breakBody(func.body);
        return { wasm: encode(module) };
      },
    });
    expect(report.failures.length).toBeGreaterThan(0);
    const smallest = report.failures.map((f) => f.text).sort((a, b) => a.length - b.length)[0]!;
    expect(smallest).toContain("*");
    expect(smallest.split("\n").length).toBeLessThan(12);
  });
});
