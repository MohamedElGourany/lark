import type * as ast from "../syntax/ast.js";
import { type Comment, quote } from "../syntax/lexer.js";
import { appendLevel, comparisonLevel, levelOf } from "../syntax/parser.js";
import type { Span } from "../syntax/source.js";
import { type Doc, group, hardLine, indent, join, layout, line, softLine } from "./doc.js";

const width = 90;

/**
 * Writes a program in the standard layout. Only the layout changes: reading the result gives the same syntax
 * tree, and formatting it again changes nothing.
 *
 * Without `source`, the program does not come from a file and has no positions to look at.
 */
export function format(program: ast.Program, comments: readonly Comment[] = [], source = ""): string {
  return new Formatter(comments, source).program(program);
}

/** How tightly an expression holds together, to decide where parentheses are needed. */
const pipeLevel = 0;
const firstBinaryLevel = 1;
const unaryLevel = 7;
const callLevel = 8;
const closed = 9;

/** Something that gets lines of its own, with the comments that belong to it. */
interface Item {
  readonly span: Span;
  readonly doc: () => Doc;
  /** Whether an empty line goes before it even if there is none in the source. */
  readonly apart?: boolean;
}

class Formatter {
  /** The comments that have not been written yet. */
  private readonly comments: Comment[];

  constructor(
    comments: readonly Comment[],
    private readonly source: string,
  ) {
    this.comments = [...comments];
  }

  program(program: ast.Program): string {
    const { definitions } = program;
    const items = definitions.map((def, i): Item => {
      const apart = def.kind === "fn" || definitions[i - 1]?.kind === "fn";
      return { span: def.span, doc: () => this.definition(def), apart };
    });
    const text = layout(this.lines(items, this.source.length + 1), width);
    return text === "" ? "" : `${text}\n`;
  }

  // Comments

  /**
   * Puts items on lines of their own. A comment stays above the item it is above and behind the one it is
   * behind. A comment from inside of an item, where no line ends, moves up above it.
   */
  private lines(items: readonly Item[], end: number): Doc {
    const out: Doc[] = [];
    const add = (doc: Doc, emptyBefore: boolean): void => {
      if (out.length > 0) out.push(hardLine, ...(emptyBefore ? [hardLine] : []));
      out.push(doc);
    };
    for (const item of items) {
      const above = this.takeComments(item.span.start);
      const doc = item.doc();
      const inside = this.takeComments(item.span.end);
      let apart = item.apart ?? false;
      for (const comment of above) {
        add({ kind: "comment", text: comment.text }, apart || this.emptyBefore(comment.span.start));
        apart = false;
      }
      let emptyBefore = apart || this.emptyBefore(item.span.start);
      for (const comment of inside) {
        add({ kind: "comment", text: comment.text }, emptyBefore);
        emptyBefore = false;
      }
      const behind = this.commentBehind(item.span.end);
      add(behind ? [doc, { kind: "comment", text: ` ${behind.text}` }] : doc, emptyBefore);
    }
    for (const comment of this.takeComments(end)) {
      add({ kind: "comment", text: comment.text }, this.emptyBefore(comment.span.start));
    }
    return out;
  }

  private takeComments(before: number): Comment[] {
    const count = this.comments.findIndex((c) => c.span.start >= before);
    return this.comments.splice(0, count < 0 ? this.comments.length : count);
  }

  /** A comment on the same line as the end of an item, with nothing but a separator or `)` between them. */
  private commentBehind(end: number): Comment | undefined {
    const [next] = this.comments;
    const isBehind = next && /^[ \t)]*[,;]?[ \t]*$/.test(this.source.slice(end, next.span.start));
    return isBehind ? this.comments.shift() : undefined;
  }

  private emptyBefore(offset: number): boolean {
    return /\n[ \t\r]*\n[ \t]*$/.test(this.source.slice(Math.max(0, offset - 1000), offset));
  }

  // Definitions

  private definition(def: ast.Definition): Doc {
    switch (def.kind) {
      case "fn":
        return this.fnDef(def);
      case "constant":
        return ["let ", def.name.text, this.annotation(def.type), " =", this.body(def.value)];
      case "type":
        return this.typeDef(def);
    }
  }

  private fnDef(def: ast.FnDef): Doc {
    return ["fn ", def.name.text, this.params(def.params), this.annotation(def.result), " =", this.body(def.body)];
  }

  private params(params: readonly ast.Param[]): Doc {
    return this.list(
      "(",
      params.map((p) => [this.pattern(p.pattern), this.annotation(p.type)]),
      ")",
    );
  }

  private annotation(type: ast.TypeExpr | undefined): Doc {
    return type ? [": ", this.type(type)] : "";
  }

  private typeDef(def: ast.TypeDef): Doc {
    const params = def.params.length > 0 ? `<${def.params.map((p) => p.text).join(", ")}>` : "";
    const head = `type ${def.name.text}${params}`;
    const constructors = def.constructors.map((c): Doc => {
      const fields = c.fields.map((f): Doc => [f.label ? `${f.label.text}: ` : "", this.type(f.type)]);
      return fields.length > 0 ? [c.name.text, this.list("(", fields, ")")] : c.name.text;
    });
    const next = this.comments[0];
    if (next && next.span.start < def.span.end) {
      const items = def.constructors.map((c, i): Item => ({
        span: c.span,
        doc: () => [i === 0 ? "= " : "| ", constructors[i]!],
      }));
      return [head, indent(hardLine, this.lines(items, def.span.end))];
    }
    if (constructors.length === 1) return [head, " = ", constructors[0]!];
    return group(head, indent(line, "= ", join(constructors, [line, "| "])));
  }

  /** What follows `=` or `=>`: on the same line if it fits or has braces, and otherwise on the next. */
  private body(expr: ast.Expr): Doc {
    return this.hugs(expr) ? [" ", this.expr(expr)] : group(indent(line, this.expr(expr)));
  }

  /** Whether an expression ends with a bracket, so that its first line can stay where it is. */
  private hugs(expr: ast.Expr): boolean {
    switch (expr.kind) {
      case "block":
      case "match":
      case "list":
      case "tuple":
      case "make":
        return true;
      case "call":
        return hangs(expr.args.at(-1));
      default:
        return false;
    }
  }

  // Types and patterns

  private type(type: ast.TypeExpr): Doc {
    switch (type.kind) {
      case "variable":
        return type.name;
      case "named":
        return type.args.length > 0
          ? [
              type.name,
              this.list(
                "<",
                type.args.map((t) => this.type(t)),
                ">",
              ),
            ]
          : type.name;
      case "tuple":
        return this.list(
          "(",
          type.items.map((t) => this.type(t)),
          ")",
        );
      case "function":
        return [
          this.list(
            "(",
            type.params.map((t) => this.type(t)),
            ")",
          ),
          " -> ",
          this.type(type.result),
        ];
    }
  }

  private list(open: string, items: readonly Doc[], close: string): Doc {
    if (items.length === 0) return open + close;
    return group(open, indent(softLine, join(items, [",", line])), softLine, close);
  }

  private pattern(pattern: ast.Pattern): Doc {
    const all = (patterns: readonly ast.Pattern[]): Doc[] => patterns.map((p) => this.pattern(p));
    switch (pattern.kind) {
      case "any":
        return "_";
      case "name":
        return pattern.name;
      case "int":
      case "bool":
        return String(pattern.value);
      case "string":
        return quote(pattern.value);
      case "tuple":
        return this.list("(", all(pattern.items), ")");
      case "list": {
        const { rest } = pattern;
        const end: Doc[] = rest ? [rest.kind === "any" ? ".." : ["..", this.pattern(rest)]] : [];
        return this.list("[", [...all(pattern.items), ...end], "]");
      }
      case "con":
        return pattern.args.length > 0
          ? [pattern.name.text, this.list("(", all(pattern.args), ")")]
          : pattern.name.text;
      case "make": {
        const fields = pattern.fields.map((f): Doc => [f.label.text, ": ", this.pattern(f.pattern)]);
        return [pattern.name.text, this.list("(", [...fields, ...(pattern.rest ? [".."] : [])], ")")];
      }
    }
  }

  // Expressions

  /** Writes an expression, in parentheses if it is not held together as tightly as its place asks for. */
  private expr(expr: ast.Expr, needed = pipeLevel): Doc {
    const doc = this.bare(expr);
    // A lambda and an `if` go on as far as possible, so as a part of something they always need parentheses.
    const open = expr.kind === "lambda" || expr.kind === "if";
    const parentheses = open ? needed > pipeLevel : levelOfExpr(expr) < needed;
    return parentheses ? ["(", doc, ")"] : doc;
  }

  private bare(expr: ast.Expr): Doc {
    switch (expr.kind) {
      case "int":
      case "bool":
        return String(expr.value);
      case "float":
        return expr.text;
      case "string":
        return quote(expr.value);
      case "var":
      case "con":
        return expr.name;
      case "bad":
        throw new Error("a program with syntax errors cannot be formatted");
      case "tuple":
        return this.list(
          "(",
          expr.items.map((e) => this.expr(e)),
          ")",
        );
      case "list": {
        const items = expr.items.map((e) => this.expr(e));
        return this.list("[", expr.rest ? [...items, ["..", this.expr(expr.rest)]] : items, "]");
      }
      case "call":
        return [this.expr(expr.callee, callLevel), this.args(expr.args)];
      case "make": {
        const base: Doc[] = expr.base ? [["..", this.expr(expr.base)]] : [];
        const fields = expr.fields.map((f): Doc => [f.label.text, ": ", this.expr(f.value)]);
        return [expr.name.text, this.list("(", [...base, ...fields], ")")];
      }
      case "field":
        return [this.expr(expr.target, callLevel), ".", expr.label.text];
      case "unary": {
        // `-5` is a number, so the negation of `5` has to look different.
        const literal = expr.op === "-" && (expr.operand.kind === "int" || expr.operand.kind === "float");
        const operand = this.expr(expr.operand, unaryLevel);
        return literal ? [expr.op, "(", operand, ")"] : [expr.op, operand];
      }
      case "binary":
        return this.binary(expr);
      case "pipe": {
        const steps: ast.Expr[] = [];
        let first: ast.Expr = expr;
        for (; first.kind === "pipe"; first = first.left) steps.unshift(first.right);
        // In this order, because comments are handed out in the order of the source.
        const start = this.expr(first, firstBinaryLevel);
        return group(start, indent(...steps.map((step): Doc => [line, "|> ", this.expr(step, firstBinaryLevel)])));
      }
      case "if":
        return this.if_(expr);
      case "lambda":
        return ["fn", this.params(expr.params), " =>", this.body(expr.body)];
      case "match": {
        const arms = expr.arms.map((arm): Item => {
          const guard = (): Doc => (arm.guard ? [" if ", this.expr(arm.guard)] : "");
          return { span: arm.span, doc: () => [this.pattern(arm.pattern), guard(), " =>", this.body(arm.body)] };
        });
        return [
          "match ",
          this.expr(expr.subject),
          " {",
          indent(hardLine, this.lines(arms, expr.span.end)),
          hardLine,
          "}",
        ];
      }
      case "block": {
        const statements = expr.statements.map((s): Item => ({ span: s.span, doc: () => this.statement(s) }));
        const result: Item = { span: expr.result.span, doc: () => this.expr(expr.result) };
        return ["{", indent(hardLine, this.lines([...statements, result], expr.span.end)), hardLine, "}"];
      }
    }
  }

  /** A function or a block as the last argument starts on the line of the call. */
  private args(args: readonly ast.Expr[]): Doc {
    const docs = args.map((e) => this.expr(e));
    return hangs(args.at(-1)) ? ["(", join(docs, ", "), ")"] : this.list("(", docs, ")");
  }

  private binary(expr: ast.BinaryExpr): Doc {
    const level = levelOf(expr.op);
    const own = firstBinaryLevel + level;
    if (level === comparisonLevel) {
      return group(this.expr(expr.left, own + 1), indent(line, expr.op, " ", this.expr(expr.right, own + 1)));
    }
    // `a + b - c` is `(a + b) - c`, but `a ++ b ++ c` is `a ++ (b ++ c)`. Both are written as one chain.
    const steps: { op: string; operand: ast.Expr }[] = [];
    let first: ast.Expr = expr;
    if (level === appendLevel) {
      first = expr.left;
      let rest = expr.right;
      for (; rest.kind === "binary" && levelOf(rest.op) === level; rest = rest.right)
        steps.push({ op: rest.op, operand: rest.left });
      steps.push({ op: expr.op, operand: rest });
    } else {
      for (; first.kind === "binary" && levelOf(first.op) === level; first = first.left) {
        steps.unshift({ op: first.op, operand: first.right });
      }
    }
    const start = this.expr(first, own + 1);
    return group(start, indent(...steps.map(({ op, operand }): Doc => [line, op, " ", this.expr(operand, own + 1)])));
  }

  private if_(expr: ast.IfExpr): Doc {
    const out: Doc[] = [];
    let rest: ast.Expr = expr;
    let separator: Doc = "";
    for (; rest.kind === "if"; rest = rest.else) {
      out.push(separator, "if ", this.expr(rest.condition), " then", this.body(rest.then));
      separator = [hasBraces(rest.then) ? " " : line, "else "];
    }
    // The separator ends with a space for the next `if`. The last branch brings its own.
    return group(...out, hasBraces(lastThen(expr)) ? " else" : [line, "else"], this.body(rest));
  }

  private statement(statement: ast.Statement): Doc {
    switch (statement.kind) {
      case "fn":
        return this.fnDef(statement);
      case "let":
        return [
          "let ",
          this.pattern(statement.pattern),
          this.annotation(statement.type),
          " =",
          this.body(statement.value),
        ];
      case "expr":
        return this.expr(statement.value);
    }
  }
}

function hasBraces(expr: ast.Expr): boolean {
  return expr.kind === "block" || expr.kind === "match";
}

/** Whether something goes on below the line it starts on, so that a call can wrap around it. */
function hangs(expr: ast.Expr | undefined): boolean {
  return expr !== undefined && (expr.kind === "lambda" || hasBraces(expr));
}

function lastThen(expr: ast.IfExpr): ast.Expr {
  return expr.else.kind === "if" ? lastThen(expr.else) : expr.then;
}

function levelOfExpr(expr: ast.Expr): number {
  switch (expr.kind) {
    case "pipe":
      return pipeLevel;
    case "binary":
      return firstBinaryLevel + levelOf(expr.op);
    case "unary":
      return unaryLevel;
    case "call":
    case "field":
      return callLevel;
    default:
      return closed;
  }
}
