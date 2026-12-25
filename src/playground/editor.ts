import { type Mark, highlight } from "./highlight.js";

/**
 * A text field with a colored copy of the text behind it. The field does everything an editor has to do, such as
 * undo, selection and input methods, and the copy shows the colors and messages.
 */
export class Editor {
  private marks: readonly Mark[] = [];
  private onChange: () => void = () => {};
  private onPoint: (offset: number | undefined, x: number, y: number) => void = () => {};
  private onCaret: (offset: number) => void = () => {};

  constructor(
    private readonly field: HTMLTextAreaElement,
    private readonly copy: HTMLElement,
  ) {
    field.addEventListener("input", () => {
      // The old messages may point at the wrong places now. New ones follow in a moment.
      this.marks = [];
      this.draw();
      this.onChange();
    });
    field.addEventListener("keydown", (event) => this.key(event));
    field.addEventListener("mousemove", (event) => this.onPoint(this.offsetAt(event), event.clientX, event.clientY));
    field.addEventListener("mouseleave", () => this.onPoint(undefined, 0, 0));
    document.addEventListener("selectionchange", () => {
      if (document.activeElement === field) this.onCaret(field.selectionStart);
    });
  }

  listen(handlers: {
    change: () => void;
    point: (offset: number | undefined, x: number, y: number) => void;
    caret: (offset: number) => void;
  }): void {
    this.onChange = handlers.change;
    this.onPoint = handlers.point;
    this.onCaret = handlers.caret;
  }

  get text(): string {
    return this.field.value;
  }

  get caret(): number {
    return this.field.selectionStart;
  }

  /** Replaces the text in a way that can be undone. */
  replace(text: string): void {
    if (text === this.text) return;
    const caret = Math.min(this.caret, text.length);
    this.field.focus();
    this.field.select();
    this.insert(text);
    this.field.setSelectionRange(caret, caret);
  }

  /** Sets the first text, before there is anything to undo. */
  start(text: string): void {
    this.field.value = text;
    this.field.setSelectionRange(0, 0);
    this.draw();
    this.onChange();
  }

  mark(marks: readonly Mark[]): void {
    this.marks = marks;
    this.draw();
  }

  select(start: number, end: number): void {
    this.field.focus();
    this.field.setSelectionRange(start, Math.max(end, start));
    const line = this.text.slice(0, start).split("\n").length - 1;
    this.copy.children[line]?.scrollIntoView({ block: "nearest" });
  }

  private insert(text: string): void {
    // This is the only way to change a text field that keeps its undo history.
    if (document.execCommand("insertText", false, text)) return;
    this.field.setRangeText(text, this.field.selectionStart, this.field.selectionEnd, "end");
    this.field.dispatchEvent(new Event("input"));
  }

  private key(event: KeyboardEvent): void {
    if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.isComposing) return;
    event.preventDefault();
    const line = this.text.slice(0, this.caret).split("\n").at(-1)!;
    const indentation = /^ */.exec(line)![0];
    const opens = /([{([=]|=>|\bthen|\belse)\s*$/.test(line);
    this.insert(`\n${indentation}${opens ? "  " : ""}`);
  }

  private offsetAt(event: MouseEvent): number | undefined {
    const [first] = this.copy.children;
    const probe = this.copy.querySelector(".probe");
    if (!first || !probe) return undefined;
    const style = getComputedStyle(first);
    const box = first.getBoundingClientRect();
    const row = Math.floor((event.clientY - box.top) / box.height);
    const column = Math.floor(
      (event.clientX - box.left - parseFloat(style.paddingLeft)) / (probe.getBoundingClientRect().width / 10),
    );
    const lines = this.text.split("\n");
    const line = lines[row];
    if (line === undefined || column < 0 || column >= line.length) return undefined;
    return lines.slice(0, row).reduce((sum, l) => sum + l.length + 1, 0) + column;
  }

  private draw(): void {
    const probe = document.createElement("span");
    probe.className = "probe";
    probe.textContent = "0123456789";
    const lines = highlight(this.text, this.marks).map(({ pieces, mark }) => {
      const line = document.createElement("div");
      line.className = "line";
      for (const { text, classes } of pieces) {
        const span = document.createElement("span");
        span.className = classes.join(" ");
        span.textContent = text;
        line.append(span);
      }
      if (mark) {
        const message = document.createElement("span");
        message.className = `message of-${mark.severity}`;
        message.textContent = mark.message;
        line.append(message);
      }
      return line;
    });
    this.copy.replaceChildren(...lines, probe);
  }
}
