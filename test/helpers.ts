import { expect } from "vitest";
import { allOptimizations, compileChecked, noOptimizations } from "../src/compile.js";
import { RuntimeError, runModule } from "../src/host.js";
import { interpret } from "../src/interpret.js";
import { check } from "../src/check/check.js";
import { TypePrinter } from "../src/check/types.js";
import { Diagnostics, render } from "../src/diagnostics.js";
import type { ConstantDef, FnDef } from "../src/syntax/ast.js";
import { parse } from "../src/syntax/parser.js";
import { Source } from "../src/syntax/source.js";

/** Every message for a program that should not parse, as a user would see it. */
export function syntaxErrors(text: string): string {
  const diagnostics = new Diagnostics();
  parse(text, diagnostics);
  const source = new Source("test.lark", text);
  return diagnostics.sorted().map((d) => render(d, source)).join("\n\n");
}

/** Every message for a program, including those of the type checker. */
export function messages(text: string): string {
  const source = new Source("test.lark", text);
  return check(text)
    .diagnostics.map((d) => render(d, source))
    .join("\n\n");
}

/** The types of the definitions of a program that has no errors. */
export function typesOf(text: string): Record<string, string> {
  const { checked, diagnostics } = check(text);
  expect(diagnostics.map((d) => d.message)).toEqual([]);
  const defs = checked.groups.flatMap((g): (FnDef | ConstantDef)[] => (g.kind === "fns" ? [...g.defs] : [g.def]));
  return Object.fromEntries(
    defs.map((d) => [d.name.text, new TypePrinter().withClasses(checked.bindings.get(d)!.scheme.type)]),
  );
}

/** What a program prints, and the message it stops with if it fails. */
export function outputOf(run: (print: (line: string) => void) => void): string[] {
  const lines: string[] = [];
  try {
    run((line) => lines.push(line));
  } catch (error) {
    if (!(error instanceof RuntimeError)) throw error;
    lines.push(`stopped: ${error.message}${error.at ? ` at ${error.at.line}:${error.at.column}` : ""}`);
  }
  return lines;
}

/** Runs a program compiled in every way and interpreted, and expects the same from all of them. */
export function run(text: string): string[] {
  const result = check(text, { needsMain: true });
  expect(result.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
  const source = new Source("test.lark", text);
  const interpreted = outputOf((print) => interpret(result, source, print));
  for (const options of [noOptimizations, allOptimizations]) {
    const { wasm } = compileChecked(result, source, options);
    const compiled = outputOf((print) => runModule(new WebAssembly.Module(wasm), print));
    expect(compiled, JSON.stringify(options)).toEqual(interpreted);
  }
  return interpreted;
}
