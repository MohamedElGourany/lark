import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Diagnostics, closest } from "../src/diagnostics.js";
import { lex, quote } from "../src/syntax/lexer.js";
import { parse } from "../src/syntax/parser.js";
import { syntaxErrors } from "./helpers.js";

/** The tree of an expression, written with every pair of parentheses. */
function shape(expression: string): string {
  const diagnostics = new Diagnostics();
  const { program } = parse(`let x = ${expression}`, diagnostics);
  expect(diagnostics.list).toEqual([]);
  const show = (e: any): string => {
    switch (e.kind) {
      case "int":
        return String(e.value);
      case "float":
        return e.text;
      case "var":
      case "con":
        return e.name;
      case "unary":
        return `(${e.op}${show(e.operand)})`;
      case "binary":
        return `(${show(e.left)} ${e.op} ${show(e.right)})`;
      case "pipe":
        return `(${show(e.left)} |> ${show(e.right)})`;
      case "call":
        return `${show(e.callee)}(${e.args.map(show).join(", ")})`;
      case "field":
        return `${show(e.target)}.${e.label.text}`;
      case "if":
        return `(if ${show(e.condition)} then ${show(e.then)} else ${show(e.else)})`;
      case "lambda":
        return `(fn => ${show(e.body)})`;
      case "block":
        return `{${[...e.statements.map((s: any) => show(s.value)), show(e.result)].join("; ")}}`;
      default:
        throw new Error(e.kind);
    }
  };
  return show((program.definitions[0] as any).value);
}

describe("lexer", () => {
  it("reads escapes and writes them back", () => {
    const { tokens } = lex(String.raw`"a\n\t\"\\\u{1F426}"`, new Diagnostics());
    expect(tokens[0]!.text).toBe('a\n\t"\\🐦');
    const awkward = 'tab\t quote" slash\\ bell\u0007 bird🐦\r\n';
    expect(lex(quote(awkward), new Diagnostics()).tokens[0]!.text).toBe(awkward);
  });

  it("keeps comments out of the tokens and notes whether they stand alone", () => {
    const { tokens, comments } = lex("// one\nlet x // two\n", new Diagnostics());
    expect(tokens.map((t) => t.text)).toEqual(["let", "x", ""]);
    expect(comments.map((c) => [c.text, c.ownLine])).toEqual([
      ["// one", true],
      ["// two", false],
    ]);
  });
});

describe("parser", () => {
  it.each([
    ["1 + 2 * 3 - 4", "((1 + (2 * 3)) - 4)"],
    ["a || b && c == d ++ e + f", "(a || (b && (c == (d ++ (e + f)))))"],
    ["a ++ b ++ c", "(a ++ (b ++ c))"],
    ["-x.y(1) * !b", "((-x.y(1)) * (!b))"],
    ["-9223372036854775808", "-9223372036854775808"],
    ["x |> f(1) |> g", "((x |> f(1)) |> g)"],
    ["1 + if a then b else c + d", "(1 + (if a then b else (c + d)))"],
    ["fn(x) => x |> f", "(fn => (x |> f))"],
  ])("reads %s", (text, expected) => {
    expect(shape(text)).toBe(expected);
  });

  it("uses line breaks to tell statements apart", () => {
    expect(shape("{\n  f\n  (1, 2) |> g\n }".replace("(1, 2)", "(1)"))).toBe("{f; (1 |> g)}");
    expect(shape("{\n  x\n  -1\n }")).toBe("{x; -1}");
    expect(shape("{\n  x\n  - 1\n }")).toBe("{(x - 1)}");
    expect(shape("{ f(1); 2 }")).toBe("{f(1); 2}");
  });

  it("reads the tour", () => {
    const diagnostics = new Diagnostics();
    const text = readFileSync(new URL("../examples/tour.lark", import.meta.url), "utf8");
    expect(parse(text, diagnostics).program.definitions).toHaveLength(6);
    expect(diagnostics.list).toEqual([]);
  });

  it("refuses very deep nesting instead of overflowing the stack", () => {
    expect(syntaxErrors(`let x = ${"(".repeat(100_000)}`)).toContain("nested more than");
    expect(syntaxErrors(`let x = ${"-".repeat(100_000)}x`)).toContain("nested more than");
  });
});

describe("syntax errors", () => {
  it("reports each mistake once and goes on", () => {
    expect(
      syntaxErrors(`fn first() = {
  let x = 
  let y = 2 +
  x + y
}

fn second(a, a) = match a {
  1.5 => "no"
  [..rest, 1] => "no"
  other => "fine"
}

let list = [1, 2
fn third() = 12abc + 'x'
`),
    ).toMatchSnapshot();
  });

  it("points at the brace that was never closed", () => {
    expect(syntaxErrors("fn f(x) = {\n  let y = x\n  y\n\nfn g() = 1\n")).toMatchSnapshot();
  });

  it.each([
    ["return", "fn f(x) = {\n  return x\n}"],
    ["chained comparison", "let x = 1 < 2 < 3"],
    ["missing else", "let x = if a then b"],
    ["single quotes", "let x = 'a'"],
    ["unclosed string", 'let x = "abc\nlet y = 1'],
    ["number out of range", "let x = 9223372036854775808"],
    ["function with braces", "fn f(x) {\n  x\n}"],
    ["block without a value", "fn f() = {\n  let x = 1\n}"],
    ["code outside main", 'print("hi")'],
    ["mixed labels", "type P = P(x: Int, Int)"],
    ["value called _", "let x = _"],
  ])("explains: %s", (_, text) => {
    expect(syntaxErrors(text)).toMatchSnapshot();
  });
});

describe("suggestions", () => {
  it("finds likely misspellings only", () => {
    expect(closest("lenght", ["length", "list", "left"])).toBe("length");
    expect(closest("Print", ["print"])).toBe("print");
    expect(closest("x", ["y", "z"])).toBeUndefined();
    expect(closest("banana", ["orange"])).toBeUndefined();
  });
});
