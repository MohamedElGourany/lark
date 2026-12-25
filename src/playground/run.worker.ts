import { check } from "../check/check.js";
import { CompileError, compileChecked } from "../compile.js";
import { RuntimeError, load } from "../host.js";
import { Source } from "../syntax/source.js";
import type { RunEvent } from "./messages.js";

/**
 * Runs one program and is then thrown away. A program that never ends keeps this worker busy and nothing
 * else, and the page can stop it at any time.
 */

const maxLines = 10_000;

const say = (event: RunEvent): void => postMessage(event);

function run(text: string): void {
  const result = check(text, { needsMain: true });
  if (!result.ok) {
    say({ kind: "stopped", message: "The program has errors. They are listed below the editor.", at: undefined });
    return;
  }
  let waiting: string[] = [];
  let count = 0;
  let last = performance.now();
  const flush = (): void => {
    if (waiting.length > 0) say({ kind: "lines", lines: waiting });
    waiting = [];
    last = performance.now();
  };
  const print = (line: string): void => {
    if (++count > maxLines) throw new RuntimeError(`only the first ${maxLines.toLocaleString("en")} lines are shown`);
    waiting.push(line);
    if (performance.now() - last > 50) flush();
  };
  try {
    const { wasm } = compileChecked(result, new Source("program", text));
    const main = load(new WebAssembly.Module(wasm), print);
    say({ kind: "started" });
    const start = performance.now();
    main();
    const milliseconds = performance.now() - start;
    flush();
    say({ kind: "finished", milliseconds });
  } catch (error) {
    flush();
    if (error instanceof RuntimeError) say({ kind: "stopped", message: error.message, at: error.at });
    else if (error instanceof CompileError) say({ kind: "stopped", message: error.message, at: undefined });
    else if (error instanceof WebAssembly.CompileError) {
      say({
        kind: "stopped",
        message: "This browser does not support WebAssembly garbage collection, which Lark needs.",
        at: undefined,
      });
    } else throw error;
  }
}

addEventListener("message", ({ data }: MessageEvent<string>) => run(data));
