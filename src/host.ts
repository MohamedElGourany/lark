import { Stop } from "./backend/runtime.js";
import type { Position } from "./syntax/source.js";

/** The program stopped because of something it did. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    /** Where in the source, if that is known. */
    readonly at?: Position,
  ) {
    super(message);
  }
}

const reasons: Record<Stop, string> = {
  [Stop.Failed]: "the program failed",
  [Stop.DivisionByZero]: "division by zero",
  [Stop.NoSuchPosition]: "there is no character at this position",
  [Stop.NotACharacterCode]: "a character code is between 0 and 65535",
};

/** How a `Float` is written: always with a point or an exponent, so that it reads back as a `Float`. */
export function formatFloat(value: number): string {
  if (Object.is(value, -0)) return "-0.0";
  const text = String(value);
  return /^-?[0-9]+$/.test(text) ? `${text}.0` : text;
}

/** Runs a compiled program. `print` gets each line it prints. */
export function runModule(module: WebAssembly.Module, print: (line: string) => void): void {
  load(module, print)();
}

/** Prepares a compiled program. The result runs it from the start, each time it is called. */
export function load(module: WebAssembly.Module, print: (line: string) => void): () => void {
  let memory: Uint16Array | undefined;
  const units = (): Uint16Array =>
    (memory ??= new Uint16Array((instance.exports["memory"] as WebAssembly.Memory).buffer));
  let text = "";
  const takeText = (): string => {
    const taken = text;
    text = "";
    return taken;
  };
  const instance = new WebAssembly.Instance(module, {
    lark: {
      text: (length: number) => {
        // In pieces, because each unit is an argument and there is a limit to how many a call can have.
        for (let i = 0; i < length; i += 8192) {
          text += String.fromCharCode(...units().subarray(i, Math.min(length, i + 8192)));
        }
      },
      print: () => print(takeText()),
      format_float: (value: number) => {
        const formatted = formatFloat(value);
        for (let i = 0; i < formatted.length; i++) units()[i] = formatted.charCodeAt(i);
        return formatted.length;
      },
      stop: (reason: Stop, line: number, column: number) => {
        const message = reason === Stop.Failed ? takeText() : reasons[reason];
        throw new RuntimeError(message, line > 0 ? { line, column } : undefined);
      },
    },
  });
  const main = instance.exports["main"] as () => void;
  return () => {
    // Left over from a run that stopped halfway.
    text = "";
    try {
      main();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new RuntimeError(
        "the stack is full: this recursion is too deep. Calls in tail position do not use the stack",
      );
    }
  };
}
