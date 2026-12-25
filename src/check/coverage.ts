import type { Diagnostics } from "../diagnostics.js";
import type { Pattern } from "../syntax/ast.js";
import { quote } from "../syntax/lexer.js";
import type { Checked } from "./infer.js";
import {
  type Constructor,
  type Type,
  boolType,
  cons,
  floatType,
  intType,
  nil,
  prune,
  stringType,
  substitute,
} from "./types.js";

/**
 * Finds cases that a `match` does not cover, and cases that can never be reached. This is the algorithm of
 * Luc Maranget, "Warnings for pattern matching" (2007): patterns form a matrix with a row for each case, and
 * both questions come down to whether a further row could still match something.
 */

/** What a pattern looks at first. Two heads with the same key accept the same values. */
interface Head {
  readonly key: string;
  readonly constructor: Constructor | undefined;
  readonly fields: readonly Type[];
}

type Simple = undefined | { readonly head: Head; readonly args: readonly Simple[] };
type Row = readonly Simple[];

export function checkCoverage(checked: Checked, diagnostics: Diagnostics): void {
  for (const { arms, span, type } of checked.matches) {
    const rows: Row[] = [];
    for (const arm of arms) {
      const row = [simplify(arm.pattern, type, checked)];
      if (!useful(rows, row, [type])) {
        diagnostics.warning("this case is never reached", arm.pattern.span, {
          label: "the cases before it cover everything it matches",
        });
      }
      // A condition can turn a case down, so it covers nothing for certain.
      if (!arm.guard) rows.push(row);
    }
    const missing = uncovered(rows, type);
    if (missing.length === 0) continue;
    const listed = missing.slice(0, shown).map((m) => `\`${m}\``);
    diagnostics.error("this `match` does not cover every case", span, {
      label: `${listed.join(", ")}${missing.length > shown ? " and more" : ""} not covered`,
      help: "add the missing cases, or a last case `_ => ...` for everything else",
    });
  }
  for (const { pattern, type } of checked.patterns) {
    const [missing] = uncovered([[simplify(pattern, type, checked)]], type);
    if (missing === undefined) continue;
    diagnostics.error("this pattern does not fit every value", pattern.span, {
      label: `\`${missing}\` does not fit`,
      help: "use `match` to say what happens in the other cases",
    });
  }
}

const shown = 3;

/** Examples of values that no row matches, one more than are shown. */
function uncovered(rows: readonly Row[], type: Type): string[] {
  const all = [...rows];
  const found: string[] = [];
  while (found.length <= shown) {
    const example = counterexample(all, [type]);
    if (!example) break;
    found.push(print(example[0]));
    all.push(example);
  }
  return found;
}

function simplify(pattern: Pattern, type: Type, checked: Checked): Simple {
  const literal = (key: string): Simple => ({ head: { key, constructor: undefined, fields: [] }, args: [] });
  const go = (p: Pattern, t: Type): Simple => simplify(p, t, checked);
  switch (pattern.kind) {
    case "any":
    case "name":
      return undefined;
    case "int":
      return literal(String(pattern.value));
    case "string":
      return literal(quote(pattern.value));
    case "bool":
      return literal(String(pattern.value));
    case "tuple": {
      const head = heads(type)![0]!;
      return { head, args: pattern.items.map((item, i) => go(item, head.fields[i]!)) };
    }
    case "list": {
      const [empty, more] = heads(type)! as [Head, Head];
      const end: Simple = pattern.rest ? go(pattern.rest, type) : { head: empty, args: [] };
      return pattern.items.reduceRight<Simple>(
        (rest, item) => ({ head: more, args: [go(item, more.fields[0]!), rest] }),
        end,
      );
    }
    case "con":
    case "make": {
      const constructor = checked.constructors.get(pattern)!;
      const head = heads(type)!.find((h) => h.constructor === constructor)!;
      const args = head.fields.map((field, i) => {
        const inner =
          pattern.kind === "con"
            ? pattern.args[i]
            : pattern.fields.find((f) => f.label.text === constructor.labels?.[i])?.pattern;
        return inner && go(inner, field);
      });
      return { head, args };
    }
  }
}

/** All the heads a type has, or undefined if there is no end to them. */
function heads(type: Type): Head[] | undefined {
  const t = prune(type);
  if (t.kind === "tuple") return [{ key: "tuple", constructor: undefined, fields: t.items }];
  if (t.kind !== "data" || t.type === intType || t.type === floatType || t.type === stringType) return undefined;
  if (t.type === boolType) return ["true", "false"].map((key) => ({ key, constructor: undefined, fields: [] }));
  const map = new Map(t.type.params.map((p, i) => [p, t.args[i]!]));
  return t.type.constructors.map((constructor) => ({
    key: constructor.name,
    constructor,
    fields: constructor.fields.map((f) => substitute(f, map)),
  }));
}

/** The rows that still match once the first value is known to have this head, with its fields in front. */
function specialize(rows: readonly Row[], head: Head): Row[] {
  return rows.flatMap(([first, ...rest]) => {
    if (!first) return [[...head.fields.map(() => undefined), ...rest]];
    return first.head.key === head.key ? [[...first.args, ...rest]] : [];
  });
}

/** The rows that do not look at the first value, without it. */
function others(rows: readonly Row[]): Row[] {
  return rows.flatMap(([first, ...rest]) => (first ? [] : [rest]));
}

function headsIn(rows: readonly Row[]): Map<string, Head> {
  return new Map(rows.flatMap(([first]) => (first ? [[first.head.key, first.head]] : [])));
}

/** Whether `row` matches a value that no other row matches. */
function useful(rows: readonly Row[], row: Row, types: readonly Type[]): boolean {
  const [type, ...rest] = types;
  if (!type) return rows.length === 0;
  const [first] = row;
  if (first) {
    return useful(specialize(rows, first.head), specialize([row], first.head)[0]!, [...first.head.fields, ...rest]);
  }
  const used = headsIn(rows);
  const all = heads(type);
  if (all && all.length > 0 && all.every((head) => used.has(head.key))) {
    return all.some((head) => useful(specialize(rows, head), specialize([row], head)[0]!, [...head.fields, ...rest]));
  }
  return useful(others(rows), row.slice(1), rest);
}

/** Values that no row matches, written as a row, or undefined if there are none. */
function counterexample(rows: readonly Row[], types: readonly Type[]): Row | undefined {
  const [type, ...rest] = types;
  if (!type) return rows.length === 0 ? [] : undefined;
  const used = headsIn(rows);
  const all = heads(type);
  const absent = all?.find((head) => !used.has(head.key));
  if (all && !absent) {
    for (const head of all) {
      const found = counterexample(specialize(rows, head), [...head.fields, ...rest]);
      if (!found) continue;
      const count = head.fields.length;
      return [{ head, args: found.slice(0, count) }, ...found.slice(count)];
    }
    return undefined;
  }
  const found = counterexample(others(rows), rest);
  if (!found) return undefined;
  // Name the missing constructor only if others are listed. Otherwise anything at all is missing.
  const first = absent && used.size > 0 ? { head: absent, args: absent.fields.map(() => undefined) } : undefined;
  return [first, ...found];
}

function print(pattern: Simple): string {
  if (!pattern) return "_";
  const { head, args } = pattern;
  const { constructor } = head;
  if (constructor === nil) return "[]";
  if (constructor === cons) {
    const items: string[] = [];
    let rest: Simple = pattern;
    for (; rest?.head.constructor === cons; rest = rest.args[1]) items.push(print(rest.args[0]));
    return `[${items.join(", ")}${rest ? "" : ", .."}]`;
  }
  if (!constructor && head.key !== "tuple") return head.key;
  const name = constructor?.name ?? "";
  if (constructor && args.length === 0) return name;
  if (constructor && args.length > 1 && args.every((arg) => !arg)) return `${name}(..)`;
  if (constructor?.labels) {
    const labelled = args.flatMap((arg, i) => (arg ? [`${constructor.labels![i]}: ${print(arg)}`] : []));
    return `${name}(${[...labelled, ...(labelled.length < args.length ? [".."] : [])].join(", ")})`;
  }
  return `${name}(${args.map(print).join(", ")})`;
}
