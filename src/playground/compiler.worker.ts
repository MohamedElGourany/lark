import { type CheckResult, check } from "../check/check.js";
import { typeAt } from "../check/hover.js";
import { CompileError, compileChecked } from "../compile.js";
import { render } from "../diagnostics.js";
import { format } from "../format/format.js";
import { Source } from "../syntax/source.js";
import { printWat } from "../wasm/print.js";
import type { Numbered, Reply, Request } from "./messages.js";

/** Checks and compiles for the page, which stays responsive while this takes its time. */

let latest: CheckResult | undefined;

function answer(request: Request): Reply {
  switch (request.kind) {
    case "check": {
      const source = new Source("program", request.text);
      latest = check(request.text, { needsMain: true });
      const problems = latest.diagnostics.map((d) => ({
        ...d,
        position: source.position(d.at.span.start),
        rendered: render(d, source),
      }));
      return { kind: "check", problems };
    }
    case "type": {
      const found = latest && typeAt(latest, request.offset);
      return {
        kind: "type",
        found: found && { span: found.span, text: found.name ? `${found.name} : ${found.type}` : found.type },
      };
    }
    case "format": {
      const { syntaxOk, program, comments } = check(request.text);
      return { kind: "format", text: syntaxOk ? format(program, comments, request.text) : undefined };
    }
    case "wat": {
      const result = check(request.text, { needsMain: true });
      if (!result.ok) return { kind: "refused", message: "The program has errors, so there is no code for it yet." };
      const { wasm, module } = compileChecked(result, new Source("program", request.text), request.options);
      return { kind: "wat", text: printWat(module), bytes: wasm.length };
    }
  }
}

addEventListener("message", ({ data }: MessageEvent<Numbered<Request>>) => {
  let body: Reply;
  try {
    body = answer(data.body);
  } catch (error) {
    if (!(error instanceof CompileError)) throw error;
    body = { kind: "refused", message: error.message };
  }
  const reply: Numbered<Reply> = { id: data.id, body };
  postMessage(reply);
});
