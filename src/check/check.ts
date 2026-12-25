import { type Diagnostic, Diagnostics } from "../diagnostics.js";
import type { Program } from "../syntax/ast.js";
import type { Comment } from "../syntax/lexer.js";
import { parse } from "../syntax/parser.js";
import { checkCoverage } from "./coverage.js";
import { type Checked, infer } from "./infer.js";
import { prelude } from "./prelude.js";
import { prune } from "./types.js";

export interface CheckResult {
  readonly program: Program;
  readonly comments: readonly Comment[];
  readonly checked: Checked;
  /** In the order of the source. The program can be compiled if none of them is an error. */
  readonly diagnostics: readonly Diagnostic[];
  readonly ok: boolean;
  /** Whether the text could at least be read, even if its types are wrong. */
  readonly syntaxOk: boolean;
}

/** Reads and checks a program. With `needsMain`, it must also have something to run. */
export function check(text: string, options: { needsMain?: boolean } = {}): CheckResult {
  const diagnostics = new Diagnostics();
  try {
    return checkWith(diagnostics, text, options.needsMain ?? false);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // The passes are recursive, so an expression with many thousands of parts can use up the stack.
    diagnostics.error(
      "this program has an expression that is too long to check",
      { start: 0, end: 0 },
      {
        help: "split it up with `let`",
      },
    );
    const checked = infer({ definitions: [] }, prelude().globals, new Diagnostics());
    return {
      program: { definitions: [] },
      comments: [],
      checked,
      diagnostics: diagnostics.sorted(),
      ok: false,
      syntaxOk: false,
    };
  }
}

function checkWith(diagnostics: Diagnostics, text: string, needsMain: boolean): CheckResult {
  const { program, comments } = parse(text, diagnostics);
  const syntaxOk = diagnostics.errorCount === 0;
  const checked = infer(program, prelude().globals, diagnostics);
  checkCoverage(checked, diagnostics);
  checkMain(program, checked, diagnostics, needsMain);
  return { program, comments, checked, diagnostics: diagnostics.sorted(), ok: diagnostics.errorCount === 0, syntaxOk };
}

function checkMain(program: Program, checked: Checked, diagnostics: Diagnostics, needed: boolean): void {
  const main = program.definitions.find((d) => d.kind !== "type" && d.name.text === "main");
  if (!main) {
    if (needed && diagnostics.errorCount === 0) {
      diagnostics.error(
        "this program has no `main`, so there is nothing to run",
        { start: 0, end: 0 },
        {
          help: "add a function `fn main() = ...`",
        },
      );
    }
    return;
  }
  const type =
    main.kind === "fn" && checked.bindings.has(main) ? prune(checked.bindings.get(main)!.scheme.type) : undefined;
  if (main.kind !== "fn" || (type?.kind === "fn" && type.params.length > 0)) {
    diagnostics.error("`main` is a function without parameters", main.name.span, { help: "write `fn main() = ...`" });
  }
}
