import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Mark, highlight } from "../src/playground/highlight.js";
import { fromFragment, toFragment } from "../src/playground/share.js";

const tour = readFileSync(new URL("../examples/tour.lark", import.meta.url), "utf8");

describe("share links", () => {
  it("bring back the same program", async () => {
    for (const text of ["", 'fn main() = print("🐦 ü")', tour]) {
      const fragment = await toFragment(text);
      expect(fragment).toMatch(/^1\/[A-Za-z0-9_-]*$/);
      expect(await fromFragment(`#${fragment}`)).toBe(text);
    }
  });

  it("are ignored if they are damaged or something else", async () => {
    const good = await toFragment(tour);
    for (const bad of ["", "#", "#section", "#1/", "#1/%%%", `#${good.slice(0, 40)}`, "#2/abc"]) {
      expect(await fromFragment(bad), bad).toBeUndefined();
    }
  });

  it("cannot unpack into something huge", async () => {
    const bomb = await toFragment("a".repeat(5_000_000));
    expect(bomb.length).toBeLessThan(10_000);
    expect(await fromFragment(bomb)).toBeUndefined();
  });
});

describe("highlighting", () => {
  const textOf = (text: string, marks: Mark[] = []): string =>
    highlight(text, marks)
      .map((line) => line.pieces.map((p) => p.text).join(""))
      .join("\n");

  it("keeps the text exactly as it is, also with errors in it", () => {
    for (const text of ["", "\n", tour, 'let x = "open\n\n  // end', "é 'x' #\t1"]) expect(textOf(text)).toBe(text);
    expect(textOf("ab\ncd", [{ start: 1, end: 4, severity: "error", message: "m" }])).toBe("ab\ncd");
  });

  it("marks words and errors", () => {
    const [line, second] = highlight("let x = f(Some(1)) // c\ny", [
      { start: 8, end: 9, severity: "error", message: "wrong" },
      { start: 25, end: 25, severity: "warning", message: "at the end" },
    ]);
    const classes = Object.fromEntries(
      line!.pieces.filter((p) => p.classes.length > 0).map((p) => [p.text, p.classes.join(" ")]),
    );
    expect(classes).toEqual({ let: "keyword", f: "call error", Some: "upper", "1": "number", "// c": "comment" });
    expect(line!.mark?.message).toBe("wrong");
    expect(second!.mark?.message).toBe("at the end");
  });
});

describe("the page", () => {
  it("only loads modules that a browser has", () => {
    const seen = new Set<string>();
    const visit = (url: URL): void => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      const code = readFileSync(url, "utf8");
      const imports = [...code.matchAll(/(?:from|import\(|new URL\()\s*"([^"]+\.js|node:[^"]+)"/g)].map((m) => m[1]!);
      for (const name of imports) {
        expect(name, url.href).toMatch(/^\.\.?\//);
        visit(new URL(name, url));
      }
    };
    visit(new URL("../dist/playground/main.js", import.meta.url));
    expect([...seen].some((url) => url.endsWith("/run.worker.js"))).toBe(true);
    // These are left out of the site by `scripts/site.mjs`.
    expect([...seen].filter((url) => /\/dist\/(cli\.js|bench|fuzz|interpret\.js)/.test(url))).toEqual([]);
  });

  it("offers examples that exist", () => {
    const page = readFileSync(new URL("../playground/index.html", import.meta.url), "utf8");
    const names = [...page.matchAll(/<option value="(\w+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(4);
    for (const name of names) expect(existsSync(new URL(`../examples/${name}.lark`, import.meta.url)), name).toBe(true);
  });
});
