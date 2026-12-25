import { expect } from "vitest";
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
