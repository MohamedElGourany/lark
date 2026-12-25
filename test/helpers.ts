import { Diagnostics, render } from "../src/diagnostics.js";
import { parse } from "../src/syntax/parser.js";
import { Source } from "../src/syntax/source.js";

/** Every message for a program that should not parse, as a user would see it. */
export function syntaxErrors(text: string): string {
  const diagnostics = new Diagnostics();
  parse(text, diagnostics);
  const source = new Source("test.lark", text);
  return diagnostics.sorted().map((d) => render(d, source)).join("\n\n");
}
