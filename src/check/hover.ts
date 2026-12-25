import type * as ast from "../syntax/ast.js";
import type { Span } from "../syntax/source.js";
import type { CheckResult } from "./check.js";
import { type Type, TypePrinter } from "./types.js";

export interface Hover {
  readonly span: Span;
  /** The name at this place, if it is one. */
  readonly name: string | undefined;
  readonly type: string;
}

/** The type of the smallest thing at an offset. For the name of a definition, its general type. */
export function typeAt({ checked }: CheckResult, offset: number): Hover | undefined {
  let best: { span: Span; name: string | undefined; type: Type } | undefined;
  const consider = (span: Span, name: string | undefined, type: Type): void => {
    if (offset < span.start || offset >= span.end) return;
    if (!best || span.end - span.start < best.span.end - best.span.start) best = { span, name, type };
  };
  for (const [node, binding] of checked.bindings) {
    const span = node.kind === "name" ? node.span : node.name.span;
    consider(span, binding.name, binding.scheme.type);
  }
  for (const [node, type] of checked.typeOf) consider(node.span, nameOf(node), type);
  return best && { span: best.span, name: best.name, type: new TypePrinter().withClasses(best.type) };
}

function nameOf(node: ast.Expr | ast.Pattern): string | undefined {
  if (node.kind === "var") return node.name;
  if (node.kind === "con" && typeof node.name === "string") return node.name;
  return node.kind === "field" ? node.label.text : undefined;
}
