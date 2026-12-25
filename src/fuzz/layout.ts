import { Diagnostics } from "../diagnostics.js";
import { format } from "../format/format.js";
import type { Program } from "../syntax/ast.js";
import { lex } from "../syntax/lexer.js";
import { parse } from "../syntax/parser.js";
import type { Random } from "./random.js";

/**
 * Checks the formatter on a program that is laid out in the standard way: after its line breaks, spaces and
 * comments have been changed at random, formatting must give the same syntax tree, keep every comment, and
 * change nothing the second time. Returns what is wrong, if anything is.
 */
export function checkLayout(text: string, random: Random): string | undefined {
  try {
    return compareLayouts(text, random);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function compareLayouts(text: string, random: Random): string | undefined {
  if (reformat(text) !== text) return "formatting its own output changes it";
  const messy = disturb(text, random);
  const once = reformat(messy);
  if (meaning(once) !== meaning(text)) return "formatting changes the meaning";
  if (comments(once) !== comments(messy)) return "formatting loses comments";
  if (reformat(once) !== once) return "formatting twice is not the same as formatting once";
  return undefined;
}

function read(text: string): { program: Program; comments: ReturnType<typeof parse>["comments"] } {
  const diagnostics = new Diagnostics();
  const parsed = parse(text, diagnostics);
  const [first] = diagnostics.list;
  if (first) throw new Error(`cannot be read again at ${first.at.span.start}: ${first.message}`);
  return parsed;
}

function reformat(text: string): string {
  const parsed = read(text);
  return format(parsed.program, parsed.comments, text);
}

/** Sorted, because a comment that moves up out of an expression can pass another one. */
function comments(text: string): string {
  return JSON.stringify(
    read(text)
      .comments.map((c) => c.text)
      .sort(),
  );
}

/** The syntax tree as text, without the positions. */
function meaning(text: string): string {
  return JSON.stringify(read(text).program, (key, value: unknown) => {
    if (key === "span" || key === "opSpan") return undefined;
    if (typeof value === "bigint") return `${value}n`;
    return Object.is(value, -0) ? "-0" : value;
  });
}

/** Changes the space between tokens, and adds comments, without changing what the text means. */
function disturb(text: string, random: Random): string {
  const { tokens } = lex(text, new Diagnostics());
  let count = 0;
  let out = "";
  let end = 0;
  for (const token of tokens) {
    const gap = text.slice(end, token.span.start);
    end = token.span.end;
    out += token.kind === "end" ? "\n" : space(gap);
    out += text.slice(token.span.start, token.span.end);
  }
  return out;

  function space(gap: string): string {
    const comment = (): string => (random.chance(0.5) ? `// note ${++count}` : "");
    if (gap === "") return "";
    if (!gap.includes("\n")) {
      // Where there is a space there can be a line break too. The line after it must be indented.
      if (random.chance(0.03)) return ` ${comment()}\n${" ".repeat(random.int(1, 9))}`;
      return " ".repeat(random.chance(0.1) ? 3 : 1);
    }
    // Definitions start in the first column, and nothing else does.
    const isDefinition = gap.endsWith("\n");
    if (random.chance(0.8)) return gap;
    const lines = [
      ` ${comment()}`,
      ...random.many(0, 2, () => `    ${comment()}`),
      isDefinition ? "" : " ".repeat(random.int(1, 9)),
    ];
    return lines.join("\n");
  }
}
