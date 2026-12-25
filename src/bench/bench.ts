import { type Options, allOptimizations, compile, noOptimizations, optimizations } from "../compile.js";
import { load } from "../host.js";
import { type Benchmark, benchmarks } from "./programs.js";

/** Both sides run until they are fully optimized by the engine, and then for this long. */
const warmUp = 400;
const measured = 600;

/**
 * Measures compiled Lark next to JavaScript in the same process. With `--switches`, measures what each
 * optimization of the compiler brings instead.
 */
export function bench(args: readonly string[], say: (line: string) => void): number {
  const switches = args.includes("--switches");
  const names = args.filter((a) => a !== "--switches");
  const unknown = names.find((name) => !benchmarks.some((b) => b.name === name));
  if (unknown !== undefined) {
    say(`there is no benchmark \`${unknown}\`; there are: ${benchmarks.map((b) => b.name).join(", ")}`);
    return 2;
  }
  const chosen = benchmarks.filter((b) => names.length === 0 || names.includes(b.name));
  say(`Node ${process.version}, V8 ${process.versions.v8}, ${process.arch}. Median times in milliseconds.\n`);
  if (switches) compareSwitches(chosen, say);
  else compareWithJs(chosen, say);
  return 0;
}

function compareWithJs(chosen: readonly Benchmark[], say: (line: string) => void): void {
  say(row("", "Lark", "JavaScript", "", ""));
  for (const { name, about, lark, js } of chosen) {
    const program = prepare(lark, allOptimizations);
    const expected = js();
    const actual = program();
    if (actual !== expected) throw new Error(`${name}: Lark gives ${actual} and JavaScript ${expected}`);
    const ours = median(program);
    const theirs = median(js);
    const ratio = theirs / ours;
    const verdict = ratio > 1.1 ? `${ratio.toFixed(1)}x faster` : ratio < 0.91 ? `${(1 / ratio).toFixed(1)}x slower` : "about equal";
    say(row(name, ours.toFixed(1), theirs.toFixed(1), verdict, about));
  }
}

function compareSwitches(chosen: readonly Benchmark[], say: (line: string) => void): void {
  const variants: [string, Options][] = [
    ["all", allOptimizations],
    ...optimizations.map((name): [string, Options] => [`no ${name}`, { ...allOptimizations, [name]: false }]),
    ["none", noOptimizations],
  ];
  const line = (cells: readonly string[]): string => cells.map((c, i) => (i === 0 ? c.padEnd(12) : c.padStart(14))).join("");
  say(line(["", ...variants.map(([name]) => name)]));
  for (const { name, lark } of chosen) {
    const times = variants.map(([, options]) => median(prepare(lark, options)).toFixed(1));
    say(line([name, ...times]));
  }
}

function row(name: string, lark: string, js: string, verdict: string, about: string): string {
  return `${name.padEnd(12)}${lark.padStart(8)}${js.padStart(12)}   ${verdict.padEnd(14)}${about}`.trimEnd();
}

function prepare(text: string, options: Options): () => string {
  const lines: string[] = [];
  const main = load(new WebAssembly.Module(compile(text, options).wasm), (line) => lines.push(line));
  return () => {
    lines.length = 0;
    main();
    return lines.join("\n");
  };
}

function median(work: () => unknown): number {
  const start = performance.now();
  while (performance.now() - start < warmUp) work();
  const times: number[] = [];
  const from = performance.now();
  while (performance.now() - from < measured || times.length < 5) {
    const before = performance.now();
    work();
    times.push(performance.now() - before);
  }
  times.sort((a, b) => a - b);
  return times[times.length >> 1]!;
}
