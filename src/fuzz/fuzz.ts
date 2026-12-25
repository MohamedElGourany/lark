import { type CheckResult, check } from "../check/check.js";
import { type Options, allOptimizations, compileChecked, noOptimizations, optimizations } from "../compile.js";
import { format } from "../format/format.js";
import { RuntimeError, runModule } from "../host.js";
import { OutOfSteps, interpret } from "../interpret.js";
import { Source } from "../syntax/source.js";
import { generate } from "./generate.js";
import { checkLayout } from "./layout.js";
import { Random } from "./random.js";
import { shrink } from "./shrink.js";

/** Programs that take longer than this are left out, since they say little for the time they take. */
const maxSteps = 100_000;

type Compiler = (result: CheckResult, source: Source, options: Options) => { readonly wasm: Uint8Array<ArrayBuffer> };

export interface FuzzOptions {
  readonly count: number;
  readonly seed: number;
  /** Called after each program with the number of programs so far. */
  readonly progress?: (done: number) => void;
  /** The compiler to test. The tests of this fuzzer put a broken one here. */
  readonly compiler?: Compiler;
}

export interface Failure {
  readonly seed: number;
  readonly problem: string;
  /** The smallest program found that has the same kind of problem. */
  readonly text: string;
}

export interface FuzzReport {
  readonly programs: number;
  readonly lines: number;
  /** Programs that ran to their end, stopped with an error of their own, or were given up. */
  readonly finished: number;
  readonly stopped: number;
  readonly skipped: number;
  /** How often a compiled program was run and compared. */
  readonly comparisons: number;
  readonly failures: readonly Failure[];
}

/**
 * Makes random programs and compares what the interpreter says about them with what the compiled code does,
 * without optimizations, with all of them, and with each one alone left out.
 */
export function fuzz({ count, seed, progress, compiler = compileChecked }: FuzzOptions): FuzzReport {
  const report = {
    programs: 0,
    lines: 0,
    finished: 0,
    stopped: 0,
    skipped: 0,
    comparisons: 0,
    failures: [] as Failure[],
  };
  for (let i = 0; i < count; i++) {
    const programSeed = seed + i;
    const program = generate(new Random(programSeed));
    const text = format(program);
    const outcome = examine(text, programSeed, compiler);
    report.programs++;
    report.lines += text.split("\n").length - 1;
    report.comparisons += outcome.comparisons;
    if (outcome.kind === "problem") {
      const small = shrink(program, (candidate) => {
        const again = examine(format(candidate), programSeed, compiler);
        return again.kind === "problem" && again.stage === outcome.stage;
      });
      report.failures.push({ seed: programSeed, problem: outcome.problem, text: format(small) });
    } else {
      report[outcome.kind]++;
    }
    progress?.(report.programs);
  }
  return report;
}

type Outcome = { readonly comparisons: number } & (
  | { readonly kind: "finished" | "stopped" | "skipped" }
  /** `stage` says what kind of problem it is, so that shrinking does not end up with another one. */
  | { readonly kind: "problem"; readonly stage: string; readonly problem: string }
);

function examine(text: string, seed: number, compiler: Compiler): Outcome {
  const problem = (stage: string, message: string, comparisons = 0): Outcome => ({
    kind: "problem",
    stage,
    problem: message,
    comparisons,
  });
  const layoutProblem = checkLayout(text, new Random(seed));
  if (layoutProblem !== undefined) return problem("format", layoutProblem);

  const result = check(text, { needsMain: true });
  const error = result.diagnostics.find((d) => d.severity === "error");
  if (error) return problem("check", `the checker refuses it: ${error.message}`);

  const source = new Source("random", text);
  const expected = observe((print) => interpret(result, source, print, maxSteps));
  if (expected === undefined) return { kind: "skipped", comparisons: 0 };
  let comparisons = 0;
  for (const [name, options] of variants()) {
    let actual: readonly string[] | undefined;
    try {
      const { wasm } = compiler(result, source, options);
      actual = observe((print) => runModule(new WebAssembly.Module(wasm), print));
    } catch (e) {
      return problem(`compile, ${name}`, `${name}: ${e instanceof Error ? e.message : String(e)}`, comparisons);
    }
    comparisons++;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      const [ours, theirs] = [actual, expected].map((lines) => JSON.stringify(lines));
      return problem(`result, ${name}`, `${name}: compiled ${ours}, interpreted ${theirs}`, comparisons);
    }
  }
  const last = expected.at(-1);
  return { kind: last?.startsWith(stoppedPrefix) ? "stopped" : "finished", comparisons };
}

function variants(): [string, Options][] {
  return [
    ["no optimizations", noOptimizations],
    ["all optimizations", allOptimizations],
    ...optimizations.map((name): [string, Options] => [`without ${name}`, { ...allOptimizations, [name]: false }]),
  ];
}

const stoppedPrefix = "\u0000stopped: ";

/** What a run prints and how it ends, or undefined if it takes too long or too much of the stack. */
function observe(run: (print: (line: string) => void) => void): string[] | undefined {
  const lines: string[] = [];
  try {
    run((line) => lines.push(line));
  } catch (error) {
    if (error instanceof OutOfSteps || error instanceof RangeError) return undefined;
    if (!(error instanceof RuntimeError)) throw error;
    lines.push(`${stoppedPrefix}${error.message} at ${error.at?.line}:${error.at?.column}`);
  }
  return lines;
}
