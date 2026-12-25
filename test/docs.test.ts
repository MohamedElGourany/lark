import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prelude } from "../src/check/prelude.js";
import { formatted, messages, run } from "./helpers.js";

const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

describe("the documentation", () => {
  const examples = ["README.md", "docs/language.md"].flatMap((name) =>
    [...read(name).matchAll(/```lark\n([\s\S]*?)```/g)].map((m) => [name, m[1]!] as const),
  );

  it.each(examples)("%s has working examples", (_, text) => {
    expect(messages(text)).toBe("");
    expect(formatted(text)).toBe(text);
    if (text.includes("fn main()")) run(text);
  });

  it("lists every built-in function", () => {
    const table = read("docs/language.md").split("## Built-in functions")[1]!;
    const missing = [...prelude().globals.values.keys()].filter((name) => !new RegExp(`\`${name}\\b`).test(table));
    // A helper of `reverse` and `append` that is not worth a mention.
    expect(missing).toEqual(["onto"]);
  });
});
