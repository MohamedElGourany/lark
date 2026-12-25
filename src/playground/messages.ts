import type { Options } from "../compile.js";
import type { Diagnostic } from "../diagnostics.js";
import type { Position, Span } from "../syntax/source.js";

/** What the page asks a worker. Each question carries a number, and so does the answer. */
export type Request =
  | { readonly kind: "check"; readonly text: string }
  | { readonly kind: "type"; readonly offset: number }
  | { readonly kind: "format"; readonly text: string }
  | { readonly kind: "wat"; readonly text: string; readonly options: Options };

export type Reply =
  | { readonly kind: "check"; readonly problems: readonly Problem[] }
  | { readonly kind: "type"; readonly found: { readonly span: Span; readonly text: string } | undefined }
  | { readonly kind: "format"; readonly text: string | undefined }
  | { readonly kind: "wat"; readonly text: string; readonly bytes: number }
  /** The program has errors, or is too much for the compiler. */
  | { readonly kind: "refused"; readonly message: string };

export interface Problem extends Diagnostic {
  readonly position: Position;
  /** The message with the source lines it is about. */
  readonly rendered: string;
}

export interface Numbered<T> {
  readonly id: number;
  readonly body: T;
}

/** What a worker that runs a program says. */
export type RunEvent =
  | { readonly kind: "started" }
  | { readonly kind: "lines"; readonly lines: readonly string[] }
  | { readonly kind: "finished"; readonly milliseconds: number }
  | { readonly kind: "stopped"; readonly message: string; readonly at: Position | undefined };
