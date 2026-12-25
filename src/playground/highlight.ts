import { Diagnostics } from "../diagnostics.js";
import { type Token, lex } from "../syntax/lexer.js";
import type { Span } from "../syntax/source.js";

export type Mark = Span & { readonly severity: "error" | "warning"; readonly message: string };

/** A stretch of text that looks the same throughout. */
export interface Piece {
  readonly text: string;
  readonly classes: readonly string[];
}

export interface Line {
  readonly pieces: readonly Piece[];
  /** The first message about this line. */
  readonly mark: Mark | undefined;
}

function classOf(token: Token, next: Token | undefined): string | undefined {
  switch (token.kind) {
    case "keyword":
      return "keyword";
    case "int":
    case "float":
      return "number";
    case "string":
      return "string";
    case "upper":
      return "upper";
    case "lower":
      return next?.text === "(" && !next.spaceBefore ? "call" : undefined;
    default:
      return undefined;
  }
}

/** Splits a program into lines of pieces, with a class for each kind of token and for what is marked. */
export function highlight(text: string, marks: readonly Mark[]): Line[] {
  const { tokens, comments } = lex(text, new Diagnostics());
  const colored: (Span & { name: string })[] = [
    ...tokens.flatMap((token, i) => {
      const name = classOf(token, tokens[i + 1]);
      return name === undefined ? [] : [{ ...token.span, name }];
    }),
    ...comments.map((c) => ({ ...c.span, name: "comment" })),
  ].sort((a, b) => a.start - b.start);
  // A mark needs some width to be seen, also if it is at the end of a line.
  const visible = marks.map((m) => ({ ...m, end: Math.max(m.end, m.start + 1) }));
  const cuts = new Set([0, text.length]);
  for (const { start, end } of [...colored, ...visible]) cuts.add(start).add(Math.min(end, text.length));
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) cuts.add(i).add(i + 1);

  const lines: { pieces: Piece[]; mark: Mark | undefined }[] = [{ pieces: [], mark: undefined }];
  const points = [...cuts].sort((a, b) => a - b);
  let color = 0;
  points.forEach((start, i) => {
    const line = lines.at(-1)!;
    line.mark ??= visible.find((m) => m.start === start);
    const end = points[i + 1];
    if (end === undefined) return;
    const piece = text.slice(start, end);
    if (piece === "\n") {
      lines.push({ pieces: [], mark: undefined });
      return;
    }
    while (colored[color] && colored[color]!.end <= start) color++;
    const token = colored[color];
    const classes = token && token.start <= start ? [token.name] : [];
    const mark = visible.find((m) => m.start <= start && start < m.end);
    line.pieces.push({ text: piece, classes: mark ? [...classes, mark.severity] : classes });
  });
  return lines;
}
