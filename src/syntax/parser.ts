import type { Diagnostics, Extra } from "../diagnostics.js";
import type * as ast from "./ast.js";
import { boundNames } from "./ast.js";
import { type Comment, type Token, lex } from "./lexer.js";
import { type Span, cover } from "./source.js";

export interface Parsed {
  readonly program: ast.Program;
  readonly comments: readonly Comment[];
}

export function parse(text: string, diagnostics: Diagnostics): Parsed {
  const { tokens, comments } = lex(text, diagnostics);
  return { program: new Parser(text, tokens, diagnostics).program(), comments };
}

/** Thrown after reporting a syntax error, and caught where reading can go on. */
class Recover extends Error {}

const maxInt = 2n ** 63n - 1n;

/** Deeper nesting than this is refused, because every later pass walks the tree recursively. */
const maxDepth = 400;

const binaryLevels: readonly (readonly ast.BinaryOp[])[] = [
  ["||"],
  ["&&"],
  ["==", "!=", "<", "<=", ">", ">="],
  ["++"],
  ["+", "-"],
  ["*", "/", "%"],
];
export const comparisonLevel = 2;
export const appendLevel = 3;

/** How tightly an operator binds. Higher binds tighter. */
export function levelOf(op: ast.BinaryOp): number {
  return binaryLevels.findIndex((ops) => ops.includes(op));
}

/** Words from other languages, and what to write instead. */
const habits = new Map([
  ["return", "there is no `return`: a function returns the value of its body"],
  ["var", "names are introduced with `let`, and never change"],
  ["const", "names are introduced with `let`"],
  ["def", "functions are defined with `fn`"],
  ["function", "functions are defined with `fn`"],
  ["case", "write `match value { pattern => result }`"],
  ["import", "there are no modules: a program is one file"],
]);

class Parser {
  private index = 0;
  private depth = 0;
  /** The first token of the current definition, statement or arm. */
  private itemStart = 0;

  constructor(
    private readonly text: string,
    private readonly tokens: readonly Token[],
    private readonly diagnostics: Diagnostics,
  ) {}

  program(): ast.Program {
    const definitions: ast.Definition[] = [];
    while (this.token.kind !== "end") {
      try {
        this.itemStart = this.index;
        this.definition((definition) => definitions.push(definition));
      } catch (error) {
        if (!(error instanceof Recover)) throw error;
        this.skipToDefinition();
      }
    }
    return { definitions };
  }

  // Tokens

  private get token(): Token {
    return this.tokens[this.index]!;
  }

  private get previousSpan(): Span {
    return this.tokens[Math.max(0, this.index - 1)]!.span;
  }

  private atEnd(): boolean {
    return this.token.kind === "end";
  }

  private next(): Token {
    const token = this.token;
    if (token.kind !== "end") this.index++;
    return token;
  }

  private is(text: string): boolean {
    return (this.token.kind === "symbol" || this.token.kind === "keyword") && this.token.text === text;
  }

  private accept(text: string): Token | undefined {
    return this.is(text) ? this.next() : undefined;
  }

  private expect(text: string, where: string, extra: Extra = {}): Token {
    return this.accept(text) ?? this.fail(`expected \`${text}\` ${where}`, extra);
  }

  private describe(token = this.token): string {
    if (token.kind === "end") return "the end of the file";
    if (token.kind === "string") return "a string";
    if (token.kind === "keyword") return `the keyword \`${token.text}\``;
    return `\`${token.text}\``;
  }

  private fail(message: string, extra: Extra = {}): never {
    const token = this.token;
    // When a line stops too early, the mistake is at its end and not at the start of the next one.
    const early = token.kind === "end" || (token.newlineBefore && this.index > this.itemStart);
    const span = early ? { start: this.previousSpan.end, end: this.previousSpan.end } : token.span;
    this.diagnostics.error(message, span, {
      label: `found ${this.describe()}`,
      ...extra,
      help: extra.help ?? habits.get(token.text),
    });
    throw new Recover();
  }

  private from(start: Span): Span {
    return cover(start, this.previousSpan);
  }

  private nested<T>(read: () => T): T {
    if (++this.depth > maxDepth) {
      this.depth = 0;
      this.fail(`this is nested more than ${maxDepth} levels deep`, { label: "" });
    }
    const depth = this.depth;
    const result = read();
    this.depth = depth - 1;
    return result;
  }

  // Recovery

  /**
   * Definitions start in the first column and everything inside them is indented. So a keyword in the first
   * column is a new definition for certain, even when a brace before it was never closed.
   */
  private atDefinition(): boolean {
    const { newlineBefore, span } = this.token;
    const firstColumn = newlineBefore && (span.start === 0 || this.text[span.start - 1] === "\n");
    return firstColumn && (this.is("fn") || this.is("let") || this.is("type"));
  }

  private skipToDefinition(): void {
    this.depth = 0;
    // Always move on, or the same token would fail again.
    if (!this.atDefinition()) this.next();
    while (!this.atEnd() && !this.atDefinition()) this.next();
  }

  /** Skips to the start of the next statement or arm of the enclosing braces, or to their end. */
  private skipInBraces(): void {
    let open = 0;
    while (!this.atEnd() && !this.atDefinition()) {
      if (open === 0 && (this.is("}") || this.token.newlineBefore || this.is(";"))) return;
      if (this.is("{") || this.is("(") || this.is("[")) open++;
      if (this.is("}") || this.is(")") || this.is("]")) open = Math.max(0, open - 1);
      this.next();
    }
  }

  // Definitions

  /**
   * Hands over a definition as soon as its name is known, even if its body turns out to be broken. That way
   * the uses of the name are not reported as well.
   */
  private definition(define: (definition: ast.Definition) => void): void {
    if (this.is("fn")) {
      this.fnDef(define);
      this.endOfLine("definition");
    } else if (this.is("type")) {
      define(this.typeDef());
    } else if (this.is("let")) {
      const start = this.next().span;
      const name = this.lowerName("a name");
      const type = this.accept(":") ? this.type() : undefined;
      this.expect("=", "before the value");
      this.body((value) => define({ kind: "constant", name, type, value, span: this.from(start) }));
      this.endOfLine("definition");
    } else {
      this.fail("expected a definition: `fn`, `let` or `type`", {
        help: habits.get(this.token.text) ?? "code that should run goes in `fn main() = ...`",
      });
    }
  }

  /** Reads the expression that ends a definition, or hands over a stand-in and lets the error go on. */
  private body(use: (value: ast.Expr) => void): void {
    const start = this.token.span;
    let value: ast.Expr;
    try {
      value = this.expr();
    } catch (error) {
      if (error instanceof Recover) use({ kind: "bad", span: start });
      throw error;
    }
    use(value);
  }

  private endOfLine(what: string): void {
    if (this.accept(";") || this.token.newlineBefore || this.atEnd()) return;
    this.fail(`expected a new line after this ${what}`);
  }

  private lowerName(what: string): ast.Name {
    if (this.token.kind === "lower" && this.token.text !== "_") return this.name(this.next());
    if (this.token.kind === "keyword") {
      this.fail(`expected ${what}`, { help: `\`${this.token.text}\` is a word of the language and cannot be a name` });
    }
    return this.fail(`expected ${what}`, {
      help: this.token.kind === "upper" ? "names of values start with a small letter" : undefined,
    });
  }

  private upperName(what: string): ast.Name {
    if (this.token.kind === "upper") return this.name(this.next());
    return this.fail(`expected ${what}`, {
      help: this.token.kind === "lower" ? "names of types and constructors start with a capital letter" : undefined,
    });
  }

  private name(token: Token): ast.Name {
    return { text: token.text, span: token.span };
  }

  private fnDef(define: (definition: ast.FnDef) => void): void {
    const start = this.next().span;
    const name = this.lowerName("a name for the function");
    const params = this.params();
    const result = this.accept(":") ? this.type() : undefined;
    this.expect("=", "before the body of the function", {
      help: this.is("{") || this.is("=>") ? `write \`fn ${name.text}(...) = ...\`` : undefined,
    });
    this.body((body) => define({ kind: "fn", name, params, result, body, span: this.from(start) }));
  }

  private params(): ast.Param[] {
    this.expect("(", "before the parameters");
    const params = this.commaList(")", () => {
      const pattern = this.pattern();
      return { pattern, type: this.accept(":") ? this.type() : undefined };
    });
    this.checkDistinct(params.flatMap((p) => [...boundNames(p.pattern)]));
    return params;
  }

  private checkDistinct(names: ast.NamePattern[]): void {
    const seen = new Map<string, Span>();
    for (const { name, span } of names) {
      const first = seen.get(name);
      if (first) {
        this.diagnostics.error(`\`${name}\` is bound twice`, span, { related: [{ span: first, text: "first here" }] });
      }
      seen.set(name, span);
    }
  }

  private typeDef(): ast.TypeDef {
    const start = this.next().span;
    const name = this.upperName("a name for the type");
    const params = this.accept("<") ? this.commaList(">", () => this.lowerName("a type variable, such as `a`")) : [];
    this.expect("=", "before the constructors");
    this.accept("|");
    const constructors = [this.constructorDef()];
    while (this.accept("|")) constructors.push(this.constructorDef());
    this.endOfLine("definition");
    return { kind: "type", name, params, constructors, span: this.from(start) };
  }

  private constructorDef(): ast.ConstructorDef {
    const name = this.upperName("a constructor");
    const fields: ast.ConstructorDef["fields"] = [];
    if (this.accept("(")) {
      const labelled = this.atLabel();
      fields.push(
        ...this.commaList(")", () => {
          if (this.atLabel() !== labelled) this.fail("either every field has a label, or none has");
          const label = labelled ? this.name(this.next()) : undefined;
          if (label) this.next();
          return { label, type: this.type() };
        }),
      );
      if (fields.length === 0) {
        this.diagnostics.error("a constructor without fields has no parentheses", this.from(name.span));
      }
    }
    return { name, fields, span: this.from(name.span) };
  }

  /** At `name :`, in a place where that can only be a label. */
  private atLabel(): boolean {
    const after = this.tokens[this.index + 1];
    return this.token.kind === "lower" && after?.kind === "symbol" && after.text === ":";
  }

  /** Reads items up to the closing symbol. A comma after the last item is allowed. */
  private commaList<T>(close: string, item: () => T): T[] {
    const open = this.previousSpan;
    const items: T[] = [];
    while (!this.is(close)) {
      if (this.atEnd() || this.atDefinition()) {
        this.fail(`expected \`${close}\``, { related: [{ span: open, text: "to close this" }] });
      }
      items.push(this.nested(item));
      if (!this.accept(",") && !this.is(close)) {
        this.fail(`expected \`,\` or \`${close}\``, {
          related: [{ span: open, text: "inside this" }],
          help: close === ">" && this.is(">=") ? "put a space between `>` and `=`" : undefined,
        });
      }
    }
    this.next();
    return items;
  }

  // Types

  private type(): ast.TypeExpr {
    const token = this.token;
    if (token.kind === "upper") {
      this.next();
      const args = this.is("<") ? (this.next(), this.commaList(">", () => this.type())) : [];
      return { kind: "named", name: token.text, args, span: this.from(token.span) };
    }
    if (token.kind === "lower" && token.text !== "_") {
      this.next();
      return { kind: "variable", name: token.text, span: token.span };
    }
    if (this.accept("(")) {
      const items = this.commaList(")", () => this.type());
      if (this.accept("->")) {
        const result = this.nested(() => this.type());
        return { kind: "function", params: items, result, span: this.from(token.span) };
      }
      if (items.length === 1) return items[0]!;
      return { kind: "tuple", items, span: this.from(token.span) };
    }
    return this.fail("expected a type", { help: "for example `Int`, `List<String>`, `(Int, Int)` or `(Int) -> Bool`" });
  }

  // Patterns

  private pattern(): ast.Pattern {
    const token = this.token;
    const at = { span: token.span };
    if (token.kind === "lower") {
      this.next();
      return token.text === "_" ? { kind: "any", ...at } : { kind: "name", name: token.text, ...at };
    }
    if (token.kind === "int") return { kind: "int", value: this.intValue(this.next(), false), ...at };
    if (token.kind === "string") return { kind: "string", value: this.next().text, ...at };
    if (this.is("true") || this.is("false")) return { kind: "bool", value: this.next().text === "true", ...at };
    if (this.is("-") && this.tokens[this.index + 1]?.kind === "int") {
      this.next();
      const value = this.intValue(this.next(), true);
      return { kind: "int", value, span: this.from(token.span) };
    }
    const number = this.is("-") ? this.tokens[this.index + 1] : token;
    if (number?.kind === "float") {
      this.fail("a decimal number cannot be a pattern", { help: "compare with a condition: `x if x == 1.5 => ...`" });
    }
    if (this.accept("(")) {
      const items = this.commaList(")", () => this.pattern());
      return items.length === 1 ? items[0]! : { kind: "tuple", items, span: this.from(token.span) };
    }
    if (this.accept("[")) return this.listPattern(token.span);
    if (token.kind === "upper") return this.constructorPattern();
    return this.fail("expected a pattern");
  }

  private listPattern(start: Span): ast.Pattern {
    const items: ast.Pattern[] = [];
    let rest: ast.Pattern | undefined;
    this.commaList("]", () => {
      if (rest)
        this.fail("the rest of a list comes last", { related: [{ span: rest.span, text: "the rest is here" }] });
      const dots = this.accept("..");
      if (!dots) items.push(this.pattern());
      else if (this.is(",") || this.is("]")) rest = { kind: "any", span: dots.span };
      else rest = this.pattern();
    });
    return { kind: "list", items, rest, span: this.from(start) };
  }

  private constructorPattern(): ast.Pattern {
    const name = this.name(this.next());
    if (!this.accept("(")) return { kind: "con", name, args: [], span: name.span };
    if (!this.is("..") && !this.atLabel()) {
      const args = this.commaList(")", () => this.pattern());
      return { kind: "con", name, args, span: this.from(name.span) };
    }
    const fields: ast.MakePattern["fields"] = [];
    let rest = false;
    this.commaList(")", () => {
      if (rest) this.fail("`..` comes last");
      if (this.accept("..")) {
        rest = true;
        return;
      }
      if (!this.atLabel()) this.fail("expected a label, such as `name: pattern`");
      const label = this.name(this.next());
      this.next();
      fields.push({ label, pattern: this.pattern() });
    });
    return { kind: "make", name, fields, rest, span: this.from(name.span) };
  }

  // Expressions

  private expr(): ast.Expr {
    return this.nested(() => {
      let left = this.binary(0);
      while (this.accept("|>")) {
        const right = this.binary(0);
        left = { kind: "pipe", left, right, span: cover(left.span, right.span) };
      }
      return left;
    });
  }

  private binary(level: number): ast.Expr {
    const ops = binaryLevels[level];
    if (!ops) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const token = this.token;
      const op = ops.find((o) => this.is(o));
      if (op === undefined) return left;
      // `-x` on a new line starts a new statement; `- x` goes on with the previous one.
      if (op === "-" && token.newlineBefore && this.tokens[this.index + 1]?.spaceBefore === false) return left;
      this.next();
      const right = this.binary(level === appendLevel ? level : level + 1);
      if (level === comparisonLevel && ops.some((o) => this.is(o))) {
        this.fail("comparisons cannot be chained", { help: "write `a < b && b < c`" });
      }
      left = { kind: "binary", op, opSpan: token.span, left, right, span: cover(left.span, right.span) };
    }
  }

  private unary(): ast.Expr {
    const token = this.token;
    if (this.is("-") || this.is("!")) {
      this.next();
      if (token.text === "-" && this.token.kind === "int") {
        const value = this.intValue(this.next(), true);
        return this.postfix({ kind: "int", value, span: this.from(token.span) });
      }
      if (token.text === "-" && this.token.kind === "float") {
        const float = this.floatLiteral(this.next());
        return this.postfix({ ...float, value: -float.value, text: `-${float.text}`, span: this.from(token.span) });
      }
      const operand = this.nested(() => this.unary());
      return { kind: "unary", op: token.text as "-" | "!", operand, span: this.from(token.span) };
    }
    return this.postfix(this.primary());
  }

  private postfix(start: ast.Expr): ast.Expr {
    let expr = start;
    for (;;) {
      // A `(` on a new line starts a new statement.
      if (this.is("(") && !this.token.newlineBefore) {
        this.next();
        expr = this.call(expr);
      } else if (this.accept(".")) {
        const label = this.lowerName("a field name");
        expr = { kind: "field", target: expr, label, span: cover(expr.span, label.span) };
      } else {
        return expr;
      }
    }
  }

  private call(callee: ast.Expr): ast.Expr {
    if (!this.is("..") && !this.atLabel()) {
      const args = this.commaList(")", () => this.expr());
      return { kind: "call", callee, args, span: this.from(callee.span) };
    }
    if (callee.kind !== "con") this.fail("only constructors take labels", { help: "pass the arguments in order" });
    const name = { text: callee.name, span: callee.span };
    let base: ast.Expr | undefined;
    const fields: ast.MakeExpr["fields"] = [];
    this.commaList(")", () => {
      if (this.is("..")) {
        if (base || fields.length > 0)
          this.fail("`..` comes first", { help: `write \`${name.text}(..old, label: new)\`` });
        this.next();
        base = this.expr();
        return;
      }
      if (!this.atLabel()) this.fail("expected a label, such as `name: value`");
      const label = this.name(this.next());
      this.next();
      fields.push({ label, value: this.expr() });
    });
    return { kind: "make", name, base, fields, span: this.from(callee.span) };
  }

  private primary(): ast.Expr {
    const token = this.token;
    const at = { span: token.span };
    switch (token.kind) {
      case "int":
        return { kind: "int", value: this.intValue(this.next(), false), ...at };
      case "float":
        return this.floatLiteral(this.next());
      case "string":
        return { kind: "string", value: this.next().text, ...at };
      case "upper":
        return { kind: "con", name: this.next().text, ...at };
      case "lower":
        if (token.text === "_") this.fail("`_` has no value: it can only be used in a pattern", { label: "" });
        this.next();
        return { kind: "var", name: token.text, ...at };
    }
    if (this.is("true") || this.is("false")) return { kind: "bool", value: this.next().text === "true", ...at };
    if (this.accept("(")) {
      const items = this.commaList(")", () => this.expr());
      return items.length === 1 ? items[0]! : { kind: "tuple", items, span: this.from(token.span) };
    }
    if (this.accept("[")) return this.listLiteral(token.span);
    if (this.is("{")) return this.block();
    if (this.is("fn")) return this.lambda();
    if (this.is("match")) return this.match();
    if (this.accept("if")) {
      const condition = this.expr();
      this.expect("then", "after the condition", { help: "write `if condition then value else value`" });
      const then = this.expr();
      this.expect("else", "after the first branch", { help: "an `if` always has a value, so it needs both branches" });
      const otherwise = this.expr();
      return { kind: "if", condition, then, else: otherwise, span: this.from(token.span) };
    }
    return this.fail("expected an expression");
  }

  private listLiteral(start: Span): ast.Expr {
    const items: ast.Expr[] = [];
    let rest: ast.Expr | undefined;
    this.commaList("]", () => {
      if (rest) {
        this.fail("the rest of a list comes last", {
          related: [{ span: rest.span, text: "the rest is here" }],
          help: "to join two lists, use `append(xs, ys)`",
        });
      }
      if (this.accept("..")) rest = this.expr();
      else items.push(this.expr());
    });
    return { kind: "list", items, rest, span: this.from(start) };
  }

  private lambda(): ast.Expr {
    const start = this.next().span;
    if (this.token.kind === "lower") {
      this.fail("a function used as a value has no name", {
        help: "write `fn(x) => ...`, or define it on a line of its own",
      });
    }
    const params = this.params();
    this.expect("=>", "before the body", { help: "write `fn(x) => ...`" });
    const body = this.expr();
    return { kind: "lambda", params, body, span: this.from(start) };
  }

  private match(): ast.Expr {
    const start = this.next().span;
    const subject = this.expr();
    const open = this.expect("{", "after the value to match").span;
    const arms: ast.Arm[] = [];
    const complete = this.inBraces(open, () => {
      const pattern = this.pattern();
      this.checkDistinct([...boundNames(pattern)]);
      const guard = this.accept("if") ? this.expr() : undefined;
      this.expect("=>", "after the pattern");
      const body = this.expr();
      arms.push({ pattern, guard, body, span: this.from(pattern.span) });
      this.accept(",");
    });
    if (arms.length === 0 && complete) this.diagnostics.error("this `match` has no cases", this.from(start));
    return { kind: "match", subject, arms, span: this.from(start) };
  }

  private block(): ast.Expr {
    const open = this.next().span;
    const statements: ast.Statement[] = [];
    const complete = this.inBraces(open, () => {
      this.statement((statement) => statements.push(statement));
      this.accept(";");
    });
    const span = this.from(open);
    const last = statements.at(-1);
    if (last?.kind === "expr") return { kind: "block", statements: statements.slice(0, -1), result: last.value, span };
    if (complete) {
      this.diagnostics.error("a block ends with the value it stands for", last?.span ?? span, {
        label: last ? "this is a definition, not a value" : "this block is empty",
        help: "add an expression as its last line, or `()` if there is nothing to return",
      });
    }
    return { kind: "block", statements, result: { kind: "bad", span }, span };
  }

  /**
   * Reads items, one per line, up to `}`. An error in one of them does not spoil the others.
   * Returns whether all were read without error.
   */
  private inBraces(open: Span, item: () => void): boolean {
    const depth = this.depth;
    let complete = true;
    while (!this.accept("}")) {
      if (this.atEnd() || this.atDefinition()) break;
      const before = this.index;
      this.itemStart = before;
      try {
        this.depth = depth + 1;
        item();
        if (!this.afterSeparator() && !this.token.newlineBefore && !this.is("}")) this.fail("expected a new line");
      } catch (error) {
        if (!(error instanceof Recover)) throw error;
        complete = false;
        if (this.index === before) this.next();
        this.skipInBraces();
        this.accept(";");
        if (this.atEnd() || this.atDefinition()) throw error;
      }
    }
    this.depth = depth;
    if (this.tokens[this.index - 1]?.text !== "}") {
      this.fail("expected `}`", {
        related: [{ span: open, text: "to close this" }],
        help: this.atEnd() ? undefined : "lines inside braces are indented",
      });
    }
    return complete;
  }

  private afterSeparator(): boolean {
    const previous = this.tokens[this.index - 1];
    return previous?.kind === "symbol" && (previous.text === "," || previous.text === ";");
  }

  private statement(define: (statement: ast.Statement) => void): void {
    const { kind, text, span: start } = this.token;
    const after = this.tokens[this.index + 1];
    if (this.is("fn") && after?.kind === "lower") {
      this.fnDef(define);
    } else if (this.accept("let")) {
      const pattern = this.pattern();
      this.checkDistinct([...boundNames(pattern)]);
      const type = this.accept(":") ? this.type() : undefined;
      this.expect("=", "before the value");
      this.body((value) => define({ kind: "let", pattern, type, value, span: this.from(start) }));
    } else if (kind === "lower" && habits.has(text) && !after?.newlineBefore && after?.kind !== "symbol") {
      this.fail(`\`${text}\` is not a word of this language`, { label: "" });
    } else {
      const value = this.expr();
      define({ kind: "expr", value, span: value.span });
    }
  }

  // Literals

  private intValue(token: Token, negative: boolean): bigint {
    const size = BigInt(token.text.replaceAll("_", "").match(/^[0-9]+/)![0]);
    const value = negative ? -size : size;
    if (size > maxInt + (negative ? 1n : 0n)) {
      this.diagnostics.error("this number does not fit in an `Int`", token.span, {
        help: `the largest \`Int\` is ${maxInt}`,
      });
      return 0n;
    }
    return value;
  }

  private floatLiteral(token: Token): ast.FloatExpr {
    const text = token.text.replaceAll("_", "");
    const value = Number(text.match(/^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/)?.[0] ?? 0);
    if (!Number.isFinite(value)) this.diagnostics.error("this number does not fit in a `Float`", token.span);
    return { kind: "float", value, text: token.text, span: token.span };
  }
}
