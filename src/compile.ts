import { type CodegenOptions, generate } from "./backend/codegen.js";
import { type CheckResult, check } from "./check/check.js";
import type { Module } from "./ir/ir.js";
import { lift } from "./ir/lift.js";
import { TooLarge, lower } from "./ir/lower.js";
import { type OptimizeOptions, optimize } from "./ir/optimize.js";
import { Source } from "./syntax/source.js";
import { encode } from "./wasm/encode.js";
import type { WasmModule } from "./wasm/module.js";

/** Each can be turned off, to see what it brings. */
export interface Options extends OptimizeOptions, CodegenOptions {}

export const allOptimizations: Options = { fold: true, inline: true, specialize: true, loops: true };
export const noOptimizations: Options = { fold: false, inline: false, specialize: false, loops: false };
export const optimizations = Object.keys(allOptimizations) as (keyof Options)[];

export interface Compiled {
  readonly wasm: Uint8Array<ArrayBuffer>;
  readonly module: WasmModule;
  readonly ir: Module;
}

/** A program without errors that is too much for the compiler. */
export class CompileError extends Error {}

/** Compiles a program that was checked and has no errors. */
export function compileChecked(result: CheckResult, source: Source, options: Options = allOptimizations): Compiled {
  if (!result.ok) throw new Error("a program with errors cannot be compiled");
  try {
    const ir = lower(result.checked, source);
    lift(ir);
    optimize(ir, options);
    const module = generate(ir, options);
    return { wasm: encode(module), module, ir };
  } catch (error) {
    if (error instanceof RangeError)
      throw new CompileError("this program has an expression that is too long to compile");
    if (error instanceof TooLarge) throw new CompileError(error.message);
    throw error;
  }
}

/** Compiles a program from its text. Throws with the first error if there is one. */
export function compile(text: string, options: Options = allOptimizations): Compiled {
  const result = check(text, { needsMain: true });
  if (!result.ok) throw new Error(result.diagnostics.find((d) => d.severity === "error")!.message);
  return compileChecked(result, new Source("program", text), options);
}
