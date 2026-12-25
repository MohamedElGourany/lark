import type { Expr, Program } from "../syntax/ast.js";

const span = { start: 0, end: 0 };

/** The simplest expressions of some common types. The checker throws out the ones that do not fit. */
const simplest: readonly Expr[] = [
  { kind: "int", value: 0n, span },
  { kind: "tuple", items: [], span },
  { kind: "bool", value: true, span },
  { kind: "bool", value: false, span },
  { kind: "string", value: "", span },
  { kind: "float", value: 0, text: "0.0", span },
  { kind: "list", items: [], rest: undefined, span },
];

/** Keys under which no expressions are found. */
const skipped = new Set(["span", "opSpan", "pattern", "params", "type", "name", "label", "constructors"]);

/**
 * Makes a program smaller for as long as `fails` still holds. It takes away definitions, statements, cases and
 * items, and replaces expressions by one of their parts or by a simple value. The first change that works is
 * kept, and it starts over until none does or the attempts run out.
 */
export function shrink(program: Program, fails: (program: Program) => boolean, maxAttempts = 5000): Program {
  const current = structuredClone(program);
  let attempts = 0;
  const holds = (): boolean => {
    attempts++;
    try {
      return fails(current);
    } catch {
      return false;
    }
  };
  for (let changed = true; changed && attempts < maxAttempts;) {
    changed = false;
    for (const change of changes(current)) {
      if (attempts >= maxAttempts) break;
      const undo = change();
      if (holds()) changed = true;
      else undo();
    }
  }
  return current;
}

/** A change of the program in place. It returns how to take it back. */
type Change = () => () => void;

function* changes(program: Program): Generator<Change> {
  for (const { holder, key } of slots(program)) {
    const value = holder[key];
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        yield () => {
          const [removed] = value.splice(i, 1);
          return () => void value.splice(i, 0, removed);
        };
      }
    } else {
      const old = value as Expr;
      const replace =
        (other: Expr): Change =>
        () => {
          holder[key] = other;
          return () => void (holder[key] = old);
        };
      if (!simplest.some((s) => s.kind === old.kind)) for (const other of simplest) yield replace(other);
      for (const part of partsOf(old)) yield replace(part);
    }
  }
}

type Holder = Record<string, unknown>;

/** Every place that holds an expression or a list of things that can be left out. */
function* slots(node: object): Generator<{ holder: Holder; key: string }> {
  const holder = node as Holder;
  for (const [key, value] of Object.entries(holder)) {
    if (skipped.has(key) || typeof value !== "object" || value === null) continue;
    if (Array.isArray(value) || isExpr(value)) yield { holder, key };
    // What was there may have been replaced in the meantime.
    const now = holder[key];
    if (typeof now === "object" && now !== null) yield* slots(now);
  }
}

const notExprs = new Set(["fn", "let", "expr", "constant", "type"]);

function isExpr(value: object): value is Expr {
  return "kind" in value && !notExprs.has(value.kind as string);
}

function partsOf(expr: Expr): Expr[] {
  const found: Expr[] = [];
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    if (Array.isArray(value)) value.forEach(visit);
    else if (isExpr(value)) found.push(value);
    else for (const [key, inner] of Object.entries(value)) if (!skipped.has(key)) visit(inner);
  };
  for (const [key, value] of Object.entries(expr)) if (!skipped.has(key)) visit(value);
  return found;
}
