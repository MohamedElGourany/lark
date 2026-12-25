/**
 * Text that can be laid out in more than one way, after Philip Wadler, "A prettier printer" (2003). A group
 * goes on one line if it fits, and otherwise every line break directly in it is taken.
 */
export type Doc =
  | string
  | readonly Doc[]
  /** A line break, or `flat` if the group around it fits on one line. */
  | { readonly kind: "line"; readonly flat: string }
  /** A line break in any case, also for the groups around it. */
  | { readonly kind: "hardLine" }
  | { readonly kind: "indent"; readonly doc: Doc }
  | { readonly kind: "group"; readonly doc: Doc }
  /** Takes no part in deciding what fits. A line break has to follow. */
  | { readonly kind: "comment"; readonly text: string };

export const line: Doc = { kind: "line", flat: " " };
export const softLine: Doc = { kind: "line", flat: "" };
export const hardLine: Doc = { kind: "hardLine" };
export const indent = (...doc: Doc[]): Doc => ({ kind: "indent", doc });
export const group = (...doc: Doc[]): Doc => ({ kind: "group", doc });

export function join(docs: readonly Doc[], separator: Doc): Doc {
  return docs.flatMap((doc, i) => (i === 0 ? [doc] : [separator, doc]));
}

interface Task {
  readonly doc: Doc;
  readonly indent: number;
  readonly flat: boolean;
  /** The next task to the right. */
  readonly next: Task | undefined;
}

const isList = (doc: Doc): doc is readonly Doc[] => Array.isArray(doc);

export function layout(doc: Doc, width: number): string {
  let out = "";
  let column = 0;
  let indentation = 0;
  let task: Task | undefined = { doc, indent: 0, flat: false, next: undefined };
  const newLine = (depth: number): void => {
    out += "\n";
    column = 0;
    indentation = depth;
  };
  const write = (text: string): void => {
    // Indentation waits for text, so that empty lines stay empty.
    if (column === 0) {
      out += "  ".repeat(indentation);
      column = indentation * 2;
    }
    out += text;
    column += text.length;
  };
  while (task) {
    const { doc: d, indent: depth, flat, next }: Task = task;
    task = next;
    if (typeof d === "string") {
      if (d !== "") write(d);
    } else if (isList(d)) {
      for (const part of d.toReversed()) task = { doc: part, indent: depth, flat, next: task };
    } else if (d.kind === "indent") {
      task = { doc: d.doc, indent: depth + 1, flat, next };
    } else if (d.kind === "group") {
      const start = column === 0 ? depth * 2 : column;
      const inner: Task = { doc: d.doc, indent: depth, flat: true, next };
      task = flat || fits(inner, width - start) ? inner : { ...inner, flat: false };
    } else if (d.kind === "comment") {
      write(d.text);
    } else if (d.kind === "line" && flat) {
      if (d.flat !== "") write(d.flat);
    } else {
      newLine(depth);
    }
  }
  return out;
}

/** Whether the text up to the next line break fits. */
function fits(first: Task, space: number): boolean {
  let task: Task | undefined = first;
  while (task && space >= 0) {
    const { doc, indent: depth, flat, next }: Task = task;
    task = next;
    if (typeof doc === "string") space -= doc.length;
    else if (isList(doc)) for (const part of doc.toReversed()) task = { doc: part, indent: depth, flat, next: task };
    else if (doc.kind === "indent" || doc.kind === "group") task = { doc: doc.doc, indent: depth, flat, next };
    else if (doc.kind === "hardLine") return !flat;
    else if (doc.kind === "line") {
      if (!flat) return true;
      space -= doc.flat.length;
    }
  }
  return space >= 0;
}
