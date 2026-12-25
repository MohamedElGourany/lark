import type { Diagnostics } from "../diagnostics.js";
import type { Span } from "./source.js";

export type TokenKind = "int" | "float" | "string" | "lower" | "upper" | "keyword" | "symbol" | "end";

export interface Token {
  readonly kind: TokenKind;
  /** The source text, except for strings, where it is the value. */
  readonly text: string;
  readonly span: Span;
  readonly newlineBefore: boolean;
  readonly spaceBefore: boolean;
}

export interface Comment {
  readonly text: string;
  readonly span: Span;
  /** True when nothing but space comes before it on its line. */
  readonly ownLine: boolean;
}

export const keywords = new Set(["fn", "let", "type", "match", "if", "then", "else", "true", "false"]);

// Longer symbols first, so that `=>` is not read as `=` and `>`.
const symbols = [
  ..."|> || && == != <= >= => -> ++ ..".split(" "),
  ..."< > + - * / % ! = | ( ) [ ] { } , ; : .".split(" "),
];

const lookalikes = new Map([
  ["'", 'strings are written with double quotes: "text"'],
  ["&", "for `and`, write `&&`"],
  ["“", 'use straight quotes: "text"'],
  ["”", 'use straight quotes: "text"'],
  ["#", "comments start with `//`"],
]);

export function lex(text: string, diagnostics: Diagnostics): { tokens: Token[]; comments: Comment[] } {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  let at = 0;
  let newlineBefore = true;
  let spaceBefore = true;

  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[0];
  };
  const push = (kind: TokenKind, value: string, end: number): void => {
    tokens.push({ kind, text: value, span: { start: at, end }, newlineBefore, spaceBefore });
    at = end;
    newlineBefore = false;
    spaceBefore = false;
  };

  while (at < text.length) {
    const space = match(/\s+/y);
    if (space !== undefined) {
      at += space.length;
      spaceBefore = true;
      if (space.includes("\n")) newlineBefore = true;
      continue;
    }
    const comment = match(/\/\/[^\n]*/y);
    if (comment !== undefined) {
      const end = at + comment.length;
      comments.push({ text: comment.trimEnd(), span: { start: at, end }, ownLine: newlineBefore });
      at = end;
      continue;
    }
    if (text[at] === '"') {
      const { value, end } = readString(text, at, diagnostics);
      push("string", value, end);
      continue;
    }
    const number = match(/[0-9][0-9_]*(\.[0-9][0-9_]*)?([eE][+-]?[0-9]+)?/y);
    if (number !== undefined) {
      const end = at + number.length;
      const tail = /[A-Za-z0-9_]+/y;
      tail.lastIndex = end;
      const junk = tail.exec(text)?.[0];
      if (junk !== undefined) {
        diagnostics.error(`\`${number}${junk}\` is not a number`, { start: at, end: end + junk.length });
      }
      push(/[.eE]/.test(number) ? "float" : "int", number, end + (junk?.length ?? 0));
      continue;
    }
    const word = match(/[A-Za-z_][A-Za-z0-9_]*/y);
    if (word !== undefined) {
      push(keywords.has(word) ? "keyword" : /[A-Z]/.test(word[0]!) ? "upper" : "lower", word, at + word.length);
      continue;
    }
    const symbol = symbols.find((s) => text.startsWith(s, at));
    if (symbol !== undefined) {
      push("symbol", symbol, at + symbol.length);
      continue;
    }
    const singleQuoted = match(/'[^'\n]*'/y);
    if (singleQuoted !== undefined) {
      const end = at + singleQuoted.length;
      diagnostics.error("strings are written with double quotes", { start: at, end });
      push("string", singleQuoted.slice(1, -1), end);
      continue;
    }
    const character = String.fromCodePoint(text.codePointAt(at)!);
    const end = at + character.length;
    diagnostics.error(`unexpected character \`${character}\``, { start: at, end }, { help: lookalikes.get(character) });
    at = end;
  }
  push("end", "", at);
  return { tokens, comments };
}

const escapes = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["r", "\r"],
  ['"', '"'],
  ["\\", "\\"],
]);

function readString(text: string, start: number, diagnostics: Diagnostics): { value: string; end: number } {
  let value = "";
  let at = start + 1;
  for (;;) {
    const character = text[at];
    if (character === undefined || character === "\n") {
      const end = text[at - 1] === "\r" ? at - 1 : at;
      diagnostics.error("this string is never closed", { start, end }, { help: 'add a `"` at its end' });
      return { value, end };
    }
    if (character === '"') return { value, end: at + 1 };
    if (character !== "\\") {
      value += character;
      at++;
      continue;
    }
    const next = text[at + 1];
    const simple = next === undefined ? undefined : escapes.get(next);
    if (simple !== undefined) {
      value += simple;
      at += 2;
      continue;
    }
    const unicode = /\\u\{([0-9a-fA-F]{1,6})\}/y;
    unicode.lastIndex = at;
    const found = unicode.exec(text);
    const code = found ? parseInt(found[1]!, 16) : -1;
    if (found && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
      value += String.fromCodePoint(code);
      at += found[0].length;
      continue;
    }
    const end = found ? at + found[0].length : at + (next === undefined || next === "\n" ? 1 : 2);
    diagnostics.error(
      found ? "this is not a Unicode character" : "unknown escape in a string",
      { start: at, end },
      { help: found ? undefined : 'the escapes are \\n \\t \\r \\" \\\\ and \\u{1F426}' },
    );
    at = end;
  }
}

/** Writes a string value as a literal that reads back as the same value. */
export function quote(value: string): string {
  const body = value.replace(/["\\\n\t\r]|[\x00-\x1f\x7f]/g, (c) => {
    switch (c) {
      case "\n":
        return "\\n";
      case "\t":
        return "\\t";
      case "\r":
        return "\\r";
      case '"':
      case "\\":
        return `\\${c}`;
      default:
        return `\\u{${c.charCodeAt(0).toString(16)}}`;
    }
  });
  return `"${body}"`;
}
