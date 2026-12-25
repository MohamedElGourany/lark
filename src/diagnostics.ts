import type { Source, Span } from "./syntax/source.js";

export interface Label {
  readonly span: Span;
  readonly text: string;
}

export interface Diagnostic {
  readonly severity: "error" | "warning";
  readonly message: string;
  /** The place the message is about, and what to say about it. */
  readonly at: Label;
  /** Other places that explain the problem. */
  readonly related: readonly Label[];
  readonly help: readonly string[];
}

export interface Extra {
  label?: string;
  related?: readonly Label[];
  help?: string | readonly string[] | undefined;
}

export class Diagnostics {
  readonly list: Diagnostic[] = [];

  error(message: string, span: Span, extra: Extra = {}): void {
    this.add("error", message, span, extra);
  }

  warning(message: string, span: Span, extra: Extra = {}): void {
    this.add("warning", message, span, extra);
  }

  get errorCount(): number {
    return this.list.filter((d) => d.severity === "error").length;
  }

  /** In the order of the source, which is the order in which people fix things. */
  sorted(): Diagnostic[] {
    return [...this.list].sort((a, b) => a.at.span.start - b.at.span.start);
  }

  private add(severity: Diagnostic["severity"], message: string, span: Span, extra: Extra): void {
    // One mistake can be noticed twice. The first report is the more specific one.
    const seen = this.list.some(
      (d) => d.severity === severity && d.at.span.start === span.start && d.at.span.end === span.end,
    );
    if (seen) return;
    const help = extra.help === undefined ? [] : typeof extra.help === "string" ? [extra.help] : extra.help;
    this.list.push({ severity, message, at: { span, text: extra.label ?? "" }, related: extra.related ?? [], help });
  }
}

export interface Colors {
  error(text: string): string;
  warning(text: string): string;
  strong(text: string): string;
  dim(text: string): string;
}

const plain: Colors = { error: (t) => t, warning: (t) => t, strong: (t) => t, dim: (t) => t };

export const ansi: Colors = {
  error: (t) => `\x1b[1;31m${t}\x1b[0m`,
  warning: (t) => `\x1b[1;33m${t}\x1b[0m`,
  strong: (t) => `\x1b[1m${t}\x1b[0m`,
  dim: (t) => `\x1b[36m${t}\x1b[0m`,
};

/** Shows a diagnostic with the source lines it talks about. */
export function render(diagnostic: Diagnostic, source: Source, colors: Colors = plain): string {
  const paint = diagnostic.severity === "error" ? colors.error : colors.warning;
  const labels = [
    { ...diagnostic.at, primary: true },
    ...diagnostic.related.map((label) => ({ ...label, primary: false })),
  ].map((label) => ({ ...label, position: source.position(label.span.start) }));
  const lines = [...new Set(labels.map((l) => l.position.line))].sort((a, b) => a - b);
  const width = String(lines.at(-1)!).length;
  const gutter = (text: string): string => colors.dim(`${text.padStart(width)} |`);

  const here = labels[0]!.position;
  const out = [
    `${paint(diagnostic.severity)}${colors.strong(`: ${diagnostic.message}`)}`,
    `${" ".repeat(width)}${colors.dim("-->")} ${source.name}:${here.line}:${here.column}`,
    gutter(""),
  ];
  let previous: number | undefined;
  for (const number of lines) {
    if (previous !== undefined && number > previous + 1) {
      if (number === previous + 2) out.push(`${gutter(String(previous + 1))} ${source.line(previous + 1)}`.trimEnd());
      else out.push(colors.dim("..."));
    }
    previous = number;
    const text = source.line(number);
    out.push(`${gutter(String(number))} ${text}`.trimEnd());
    const onLine = labels.filter((l) => l.position.line === number);
    onLine.sort((a, b) => a.position.column - b.position.column || Number(b.primary) - Number(a.primary));
    for (const label of onLine) {
      const column = label.position.column - 1;
      // A range that goes on to the next lines is marked to the end of its first line.
      const length = Math.max(1, Math.min(label.span.end - label.span.start, text.length - column));
      const marks = (label.primary ? "^" : "-").repeat(length);
      const indent = text.slice(0, column).replace(/[^\t]/g, " ");
      out.push(`${gutter("")} ${indent}${(label.primary ? paint : colors.dim)(`${marks} ${label.text}`.trimEnd())}`);
    }
  }
  for (const help of diagnostic.help) out.push(`${" ".repeat(width)} ${colors.dim("=")} ${help}`);
  return out.join("\n");
}

/** Edit distance in which swapping two neighbours counts as one step. */
function distance(a: string, b: string): number {
  const rows: number[][] = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let best = Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      row.push(best);
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** The candidate that looks like a misspelling of `name`, if there is a convincing one. */
export function closest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of new Set(candidates)) {
    if (candidate === name) continue;
    const steps =
      candidate.toLowerCase() === name.toLowerCase() ? 0 : distance(name.toLowerCase(), candidate.toLowerCase());
    // For a name of one or two letters, everything is one step away from everything.
    if (steps > 0 && Math.min(name.length, candidate.length) < 3) continue;
    if (steps < bestDistance) {
      best = candidate;
      bestDistance = steps;
    }
  }
  return best;
}
