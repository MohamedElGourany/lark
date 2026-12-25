#!/usr/bin/env node
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { type CheckResult, check } from "./check/check.js";
import { TypePrinter } from "./check/types.js";
import {
  CompileError,
  type Options,
  allOptimizations,
  compileChecked,
  noOptimizations,
  optimizations,
} from "./compile.js";
import { type Diagnostic, ansi, render } from "./diagnostics.js";
import { format } from "./format/format.js";
import { fuzz } from "./fuzz/fuzz.js";
import { RuntimeError, runModule } from "./host.js";
import { Source } from "./syntax/source.js";
import { printWat } from "./wasm/print.js";

const usage = `usage: lark <command> [options]

  run <file>              run a program (.lark) or a compiled one (.wasm)
  build <file>            compile a program to WebAssembly
      -o <file>             where to put it; by default next to the source
      --wat                 write the text form instead
  check <file>...         report errors and warnings
      --types               also print the type of each definition
  fmt <file>...           rewrite files in the standard layout
      --check               only say which files would change
  bench [name]...         compare compiled programs with JavaScript
  fuzz                    compare the compiler with the interpreter on random programs
      --count <n>           how many programs (1000)
      --seed <n>            where to start, to repeat a run (a random place)

  \`-\` as a file name reads from the standard input.

  run and build take --no-opt to turn off all optimizations, or
  ${optimizations.map((name) => `--no-${name}`).join(", ")} to turn off one.`;

/** The command was used in the wrong way. */
class UsageError extends Error {}

const colors = process.stderr.isTTY && !process.env["NO_COLOR"] ? ansi : undefined;

/** Writes at once, so that output shows up while a program is still running. */
function write(fd: number, content: string | Uint8Array): void {
  let bytes = Buffer.from(content);
  while (bytes.length > 0) {
    try {
      bytes = bytes.subarray(writeSync(fd, bytes));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // The reader has gone away, as with `lark run x.lark | head`.
      if (code === "EPIPE") process.exit(0);
      if (code !== "EAGAIN") throw error;
    }
  }
}

const say = (text: string): void => write(1, `${text}\n`);
const complain = (text: string): void => write(2, `${text}\n`);

function read(file: string): Buffer {
  try {
    return readFileSync(file === "-" ? 0 : file);
  } catch (error) {
    throw new UsageError(`cannot read ${file}: ${(error as Error).message}`);
  }
}

const readSource = (file: string): Source => new Source(file === "-" ? "<stdin>" : file, read(file).toString("utf8"));

function report(diagnostics: readonly Diagnostic[], source: Source): void {
  for (const diagnostic of diagnostics) complain(`${render(diagnostic, source, colors)}\n`);
}

/** Checks a program that is going to be compiled. Returns undefined, after saying why, if it cannot be. */
function checkToCompile(source: Source): CheckResult | undefined {
  const result = check(source.text, { needsMain: true });
  report(result.diagnostics, source);
  return result.ok ? result : undefined;
}

const optimizationFlags = Object.fromEntries(
  ["opt", ...optimizations].map((name) => [`no-${name}`, { type: "boolean" as const }]),
);

function chosenOptimizations(values: Record<string, unknown>): Options {
  if (values["no-opt"]) return noOptimizations;
  const off = optimizations.filter((name) => values[`no-${name}`]);
  return { ...allOptimizations, ...Object.fromEntries(off.map((name) => [name, false])) };
}

function one(files: readonly string[]): string {
  const [file, ...more] = files;
  if (file === undefined || more.length > 0) throw new UsageError("this command takes one file");
  return file;
}

function run(args: string[]): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: optimizationFlags });
  const file = one(positionals);
  let source: Source | undefined;
  let wasm: Uint8Array<ArrayBuffer>;
  if (file.endsWith(".wasm")) {
    wasm = new Uint8Array(read(file));
  } else {
    source = readSource(file);
    const result = checkToCompile(source);
    if (!result) return 1;
    wasm = compileChecked(result, source, chosenOptimizations(values)).wasm;
  }
  // Lines are collected for a moment, because writing each one on its own is slow.
  let waiting = "";
  let last = 0;
  const flush = (): void => {
    write(1, waiting);
    waiting = "";
    last = performance.now();
  };
  try {
    runModule(new WebAssembly.Module(wasm), (line) => {
      waiting += `${line}\n`;
      if (waiting.length > 65536 || performance.now() - last > 50) flush();
    });
    flush();
    return 0;
  } catch (error) {
    flush();
    if (error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError) {
      complain(`error: ${file} is not a program that this version of Lark can run`);
      return 1;
    }
    if (!(error instanceof RuntimeError)) throw error;
    const start = error.at && source?.offset(error.at);
    if (source && start !== undefined) {
      const length = /^(\w+|.)/.exec(source.text.slice(start))?.[0].length ?? 1;
      const at = { span: { start, end: start + length }, text: "it stopped here" };
      complain(render({ severity: "error", message: error.message, at, related: [], help: [] }, source, colors));
    } else {
      complain(`error: ${error.message}`);
    }
    return 1;
  }
}

function build(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...optimizationFlags, output: { type: "string", short: "o" }, wat: { type: "boolean" } },
  });
  const file = one(positionals);
  const source = readSource(file);
  const result = checkToCompile(source);
  if (!result) return 1;
  const { wasm, module } = compileChecked(result, source, chosenOptimizations(values));
  const name = file === "-" ? "out" : file.replace(/\.lark$/, "");
  const output = (values["output"] as string | undefined) ?? `${name}.${values["wat"] ? "wat" : "wasm"}`;
  const content = values["wat"] ? printWat(module) : wasm;
  if (output === "-") {
    write(1, content);
    return 0;
  }
  writeFileSync(output, content);
  say(
    `${basename(output)}: ${content.length.toLocaleString("en")} ${typeof content === "string" ? "characters" : "bytes"}`,
  );
  return 0;
}

function checkFiles(args: string[]): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { types: { type: "boolean" } } });
  if (positionals.length === 0) throw new UsageError("this command takes at least one file");
  let ok = true;
  for (const file of positionals) {
    const source = readSource(file);
    const result = check(source.text);
    report(result.diagnostics, source);
    ok &&= result.ok;
    if (!values.types) continue;
    const bindings = [...result.checked.bindings].filter(([node]) => node.kind === "fn" || node.kind === "constant");
    const defined = new Set<unknown>(result.program.definitions);
    for (const [node, { name, scheme }] of bindings.sort(([a], [b]) => a.span.start - b.span.start)) {
      if (defined.has(node)) say(`${name} : ${new TypePrinter().withClasses(scheme.type)}`);
    }
  }
  return ok ? 0 : 1;
}

function formatFiles(args: string[]): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { check: { type: "boolean" } } });
  if (positionals.length === 0) throw new UsageError("this command takes at least one file");
  let status = 0;
  for (const file of positionals) {
    const source = readSource(file);
    const { diagnostics, syntaxOk, program, comments } = check(source.text);
    // Type errors do not get in the way of the layout, but text that cannot be read does.
    if (!syntaxOk) {
      report(
        diagnostics.filter((d) => d.severity === "error"),
        source,
      );
      status = 1;
      continue;
    }
    const text = format(program, comments, source.text);
    if (values.check) {
      if (text === source.text) continue;
      say(`${source.name} is not in the standard layout`);
      status = 1;
    } else if (file === "-") {
      write(1, text);
    } else if (text !== source.text) {
      writeFileSync(file, text);
      say(`formatted ${file}`);
    }
  }
  return status;
}

function number(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(value)) throw new UsageError(`--${name} takes a number`);
  return Number(value);
}

function fuzzCompiler(args: string[]): number {
  const { values } = parseArgs({ args, options: { count: { type: "string" }, seed: { type: "string" } } });
  const count = number(values.count, 1000, "count");
  const seed = number(values.seed, Math.floor(Math.random() * 1e9), "seed");
  const started = performance.now();
  say(`${count} random programs, starting with seed ${seed}`);
  const { isTTY } = process.stderr;
  const result = fuzz({
    count,
    seed,
    progress: (done) => {
      if (isTTY && done % 20 === 0) write(2, `\r${done} of ${count}`);
    },
  });
  if (isTTY) write(2, "\r\x1b[K");
  const seconds = (performance.now() - started) / 1000;
  const n = (value: number): string => value.toLocaleString("en");
  say(`${n(result.programs)} programs with ${n(result.lines)} lines in ${seconds.toFixed(1)} s`);
  say(`  ${n(result.finished)} ran to the end, ${n(result.stopped)} stopped with an error, as both sides agree`);
  say(`  ${n(result.skipped)} were left out because they take too long`);
  say(`  ${n(result.comparisons)} runs of compiled code compared with the interpreter`);
  say(`  ${n(result.failures.length)} differences or other problems`);
  for (const { seed: failed, problem, text } of result.failures) say(`\nseed ${failed}: ${problem}\n\n${text}`);
  return result.failures.length === 0 ? 0 : 1;
}

async function main([command, ...args]: string[]): Promise<number> {
  switch (command) {
    case "run":
      return run(args);
    case "build":
      return build(args);
    case "check":
      return checkFiles(args);
    case "fmt":
      return formatFiles(args);
    case "fuzz":
      return fuzzCompiler(args);
    case "bench": {
      const { bench } = await import("./bench/bench.js");
      return bench(args, say);
    }
    case "help":
    case "--help":
    case "-h":
      say(usage);
      return 0;
    case "--version": {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string;
      };
      say(version);
      return 0;
    }
    default:
      throw new UsageError(command === undefined ? "which command?" : `there is no command \`${command}\``);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const badArguments = (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ?? false;
  if (error instanceof UsageError || badArguments) {
    complain(`${(error as Error).message}\n\n${usage}`);
    process.exitCode = 2;
  } else if (error instanceof CompileError) {
    complain(`error: ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
