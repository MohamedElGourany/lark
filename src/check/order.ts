import type { Expr, FnDef, Param, Pattern, Statement } from "../syntax/ast.js";
import { boundNames } from "../syntax/ast.js";

/** The names an expression uses but does not bind itself. */
export function freeNames(expr: Expr): Set<string> {
  const free = new Set<string>();
  visit(expr, new Set(), free);
  return free;
}

export function freeNamesOfFn(def: Pick<FnDef, "params" | "body">): Set<string> {
  const free = new Set<string>();
  visit(def.body, withParams(def.params, new Set()), free);
  return free;
}

function withPattern(pattern: Pattern, bound: ReadonlySet<string>): Set<string> {
  return new Set([...bound, ...[...boundNames(pattern)].map((n) => n.name)]);
}

function withParams(params: readonly Param[], bound: ReadonlySet<string>): Set<string> {
  return new Set([...bound, ...params.flatMap((p) => [...boundNames(p.pattern)].map((n) => n.name))]);
}

function visit(expr: Expr, bound: ReadonlySet<string>, free: Set<string>): void {
  const go = (e: Expr): void => visit(e, bound, free);
  switch (expr.kind) {
    case "var":
      if (!bound.has(expr.name)) free.add(expr.name);
      return;
    case "tuple":
      return expr.items.forEach(go);
    case "list":
      expr.items.forEach(go);
      if (expr.rest) go(expr.rest);
      return;
    case "call":
      go(expr.callee);
      return expr.args.forEach(go);
    case "make":
      if (expr.base) go(expr.base);
      return expr.fields.forEach((f) => go(f.value));
    case "field":
      return go(expr.target);
    case "unary":
      return go(expr.operand);
    case "binary":
    case "pipe":
      go(expr.left);
      return go(expr.right);
    case "if":
      go(expr.condition);
      go(expr.then);
      return go(expr.else);
    case "match":
      go(expr.subject);
      for (const arm of expr.arms) {
        const inner = withPattern(arm.pattern, bound);
        if (arm.guard) visit(arm.guard, inner, free);
        visit(arm.body, inner, free);
      }
      return;
    case "lambda":
      return visit(expr.body, withParams(expr.params, bound), free);
    case "block": {
      let inner = bound;
      for (const step of steps(expr.statements)) {
        if (step.kind === "fns") {
          inner = new Set([...inner, ...step.defs.map((d) => d.name.text)]);
          for (const def of step.defs) visit(def.body, withParams(def.params, inner), free);
        } else {
          visit(step.value, inner, free);
          if (step.kind === "let") inner = withPattern(step.pattern, inner);
        }
      }
      return visit(expr.result, inner, free);
    }
  }
}

export type Step = Exclude<Statement, FnDef> | { kind: "fns"; defs: FnDef[] };

/** Functions defined on consecutive lines can call each other, so they are taken together. */
export function steps(statements: readonly Statement[]): Step[] {
  const result: Step[] = [];
  for (const statement of statements) {
    const last = result.at(-1);
    if (statement.kind !== "fn") result.push(statement);
    else if (last?.kind === "fns") last.defs.push(statement);
    else result.push({ kind: "fns", defs: [statement] });
  }
  return result;
}

/**
 * Tarjan's algorithm: groups of items that depend on each other, dependencies first and otherwise in the
 * given order.
 */
export function dependencyGroups<T>(items: readonly T[], dependencies: (item: T) => Iterable<T>): T[][] {
  const index = new Map<T, number>();
  const low = new Map<T, number>();
  const open = new Set<T>();
  const stack: T[] = [];
  const groups: T[][] = [];
  const position = new Map(items.map((item, i) => [item, i]));

  const enter = (item: T): void => {
    index.set(item, index.size);
    low.set(item, index.get(item)!);
    stack.push(item);
    open.add(item);
  };
  const lower = (item: T, value: number): void => void low.set(item, Math.min(low.get(item)!, value));

  // An explicit stack, since a chain of definitions can be longer than the call stack is deep.
  for (const root of items) {
    if (index.has(root)) continue;
    enter(root);
    const work = [{ item: root, rest: [...dependencies(root)] }];
    while (work.length > 0) {
      const { item, rest } = work.at(-1)!;
      const next = rest.shift();
      if (next !== undefined) {
        if (!index.has(next)) {
          enter(next);
          work.push({ item: next, rest: [...dependencies(next)] });
        } else if (open.has(next)) {
          lower(item, index.get(next)!);
        }
        continue;
      }
      work.pop();
      if (work.length > 0) lower(work.at(-1)!.item, low.get(item)!);
      if (low.get(item) !== index.get(item)) continue;
      const group = stack.splice(stack.indexOf(item));
      for (const member of group) open.delete(member);
      groups.push(group.sort((a, b) => position.get(a)! - position.get(b)!));
    }
  }
  return groups;
}
