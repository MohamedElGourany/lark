import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// These tests use the built command, as a user does. `npm test` builds it first.
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const examples = fileURLToPath(new URL("../examples/", import.meta.url));

function lark(args: string[], input = ""): { status: number | null; out: string; err: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8" });
  return { status, out: stdout, err: stderr };
}

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "lark-"));
});
afterAll(() => rmSync(folder, { recursive: true }));

function file(name: string, text: string): string {
  const path = join(folder, name);
  writeFileSync(path, text);
  return path;
}

describe("run", () => {
  it("prints what the program prints, and its result", () => {
    expect(lark(["run", "-"], 'fn main() = { print("hello"); 6 * 7 }')).toEqual({
      status: 0,
      out: "hello\n42\n",
      err: "",
    });
  });

  it("shows where a program stopped, after what it printed", () => {
    const { status, out, err } = lark(["run", "-"], 'fn f(n) = 10 / n\nfn main() = {\n  print("first")\n  f(0)\n}');
    expect({ status, out }).toEqual({ status: 1, out: "first\n" });
    expect(err).toMatchInlineSnapshot(`
      "error: division by zero
       --> <stdin>:1:14
        |
      1 | fn f(n) = 10 / n
        |              ^ it stopped here
      "
    `);
  });

  it("explains recursion that is too deep", () => {
    const { status, err } = lark(["run", "-"], "fn f(n) = 1 + f(n + 1)\nfn main() = f(0)");
    expect(status).toBe(1);
    expect(err).toContain("the stack is full");
  });

  it("does not run a program with errors", () => {
    const { status, out, err } = lark(["run", "-"], 'fn main() = { print("no"); 1 + "a" }');
    expect({ status, out }).toEqual({ status: 1, out: "" });
    expect(err).toContain("`+` does not work on `String`");
  });
});

describe("build", () => {
  it("writes a module that runs on its own", () => {
    const source = file("hello.lark", 'fn main() = print("built")');
    expect(lark(["build", source]).out).toMatch(/^hello\.wasm: [0-9,]+ bytes\n$/);
    expect(lark(["run", join(folder, "hello.wasm")]).out).toBe("built\n");
  });

  it("does not run what is not a Lark module", () => {
    expect(lark(["run", file("junk.wasm", "junk")]).err).toMatch(/junk\.wasm is not a program/);
    expect(lark(["run", "missing.wasm"]).status).toBe(2);
  });

  it("writes the text form, with or without optimizations", () => {
    const source = 'fn double(x) = x * 2\nfn main() = double(string_length("abc"))';
    expect(lark(["build", "--wat", "-o", "-", "-"], source).out).not.toContain("func $double");
    expect(lark(["build", "--wat", "--no-inline", "-o", "-", "-"], source).out).toContain("func $double");
  });
});

describe("check and fmt", () => {
  it("prints the types of definitions", () => {
    const { out, status } = lark(
      ["check", "--types", "-"],
      "fn pair(x) = (x, x)\nlet two = pair(1)\nfn total(xs) = fold(xs, 0, fn(a, b) => a + b)",
    );
    expect(out).toBe("pair : (a) -> (a, a)\ntwo : (Int, Int)\ntotal : (List<Int>) -> Int\n");
    expect(status).toBe(0);
  });

  it("rewrites files, or says which ones would change", () => {
    const path = file("messy.lark", "fn  main( )=1 // one");
    expect(lark(["fmt", "--check", path]).status).toBe(1);
    expect(lark(["fmt", path]).status).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("fn main() = 1 // one\n");
    expect(lark(["fmt", "--check", path])).toEqual({ status: 0, out: "", err: "" });
  });

  it("leaves a file alone that it cannot read", () => {
    const path = file("broken.lark", "fn main( = 1");
    expect(lark(["fmt", path]).status).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("fn main( = 1");
  });
});

describe("the command line itself", () => {
  it.each([
    [[]],
    [["nope"]],
    [["run"]],
    [["run", "a", "b"]],
    [["run", "--what", "x"]],
    [["check", "missing.lark"]],
    [["fuzz", "--count", "many"]],
  ])("answers %j with the usage", (args) => {
    const { status, err } = lark(args);
    expect(status).toBe(2);
    expect(err).toContain("usage: lark");
  });

  it("compares random programs", () => {
    const { status, out } = lark(["fuzz", "--count", "5", "--seed", "1"]);
    expect(status).toBe(0);
    expect(out).toContain("5 programs");
    expect(out).toContain("0 differences");
  });
});

describe("the examples", () => {
  const all = readdirSync(examples);
  it.each(all)("%s is in the standard layout", (name) => {
    expect(lark(["fmt", "--check", join(examples, name)])).toEqual({ status: 0, out: "", err: "" });
  });
  it.each(all.filter((name) => name !== "mistakes.lark"))("%s prints what it should", (name) => {
    const { status, out, err } = lark(["run", join(examples, name)]);
    expect({ status, err }).toEqual({ status: 0, err: "" });
    expect(out).toMatchSnapshot();
  });
  it("mistakes.lark shows every mistake", () => {
    expect(lark(["check", join(examples, "mistakes.lark")]).err.replaceAll(examples, "")).toMatchSnapshot();
  });
});
