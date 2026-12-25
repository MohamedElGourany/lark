import { readFileSync } from "node:fs";
import binaryen from "binaryen";
import { describe, expect, it } from "vitest";
import { allOptimizations, compile, noOptimizations } from "../src/compile.js";
import { runModule } from "../src/host.js";
import { printWat } from "../src/wasm/print.js";
import { outputOf } from "./helpers.js";

const tour = readFileSync(new URL("../examples/tour.lark", import.meta.url), "utf8");

const { Features } = binaryen;
/** What current engines support without a flag. */
const features =
  Features.GC | Features.ReferenceTypes | Features.TailCall | Features.BulkMemory | Features.NontrappingFPToInt;

/** A second opinion on the output, from a tool that did not make it. */
function reads(input: Uint8Array | string): Uint8Array {
  const module = typeof input === "string" ? binaryen.parseText(input, features) : binaryen.readBinary(input, features);
  try {
    expect(module.validate()).toBe(1);
    return module.emitBinary();
  } finally {
    module.dispose();
  }
}

describe("the generated module", () => {
  it.each([
    ["optimized", allOptimizations],
    ["not optimized", noOptimizations],
  ])("is valid for another WebAssembly tool, %s", (_, options) => {
    const { wasm, module } = compile(tour, options);
    reads(wasm);
    // The text is only for reading, so assembling it is the way to know that it says the same.
    const fromText = reads(printWat(module)) as Uint8Array<ArrayBuffer>;
    const output = (bytes: Uint8Array<ArrayBuffer>): string[] =>
      outputOf((print) => runModule(new WebAssembly.Module(bytes), print));
    expect(output(fromText)).toEqual(output(wasm));
  });

  it("contains nothing the program does not use", () => {
    const text = printWat(compile("fn main() = ()").module);
    expect(text).toMatchSnapshot();
  });

  it("stores numbers directly, also in data types and in general functions", () => {
    const text = printWat(
      compile(
        "type P<a> = P(a, a)\nfn swap(p) = { let P(x, y) = p; P(y, x) }\nfn main() = (swap(P(1.0, 2.0)), swap(P(1, 2)))",
        noOptimizations,
      ).module,
    );
    expect(text).toContain("(struct (field f64) (field f64))");
    expect(text).toContain("(struct (field i64) (field i64))");
  });
});
