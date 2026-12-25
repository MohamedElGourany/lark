import { generate } from "./backend/codegen.js";
import { type CheckResult, check } from "./check/check.js";
import type { Module } from "./ir/ir.js";
import { lift } from "./ir/lift.js";
import { lower } from "./ir/lower.js";
import { Source } from "./syntax/source.js";
import { encode } from "./wasm/encode.js";
import type { WasmModule } from "./wasm/module.js";

export interface Options {
  /** Turn calls of a function to itself in tail position into jumps. */
  readonly loops: boolean;
}

export const allOptimizations: Options = { loops: true };
export const noOptimizations: Options = { loops: false };
export const optimizations = Object.keys(allOptimizations) as (keyof Options)[];

export interface Compiled {
  readonly wasm: Uint8Array<ArrayBuffer>;
  readonly module: WasmModule;
  readonly ir: Module;
}

/** Compiles a program that was checked and has no errors. */
export function compileChecked(result: CheckResult, source: Source, options: Options = allOptimizations): Compiled {
  if (!result.ok) throw new Error("a program with errors cannot be compiled");
  const ir = lower(result.checked, source);
  lift(ir);
  const module = generate(ir, options);
  return { wasm: encode(module), module, ir };
}

export function compile(text: string, options: Options = allOptimizations): Compiled {
  const result = check(text, { needsMain: true });
  if (!result.ok) throw new Error(result.diagnostics.find((d) => d.severity === "error")!.message);
  return compileChecked(result, new Source("program", text), options);
}
