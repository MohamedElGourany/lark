import { type Diagnostics, type Extra, type Label, closest } from "../diagnostics.js";
import type * as ast from "../syntax/ast.js";
import type { Span } from "../syntax/source.js";
import { dependencyGroups, freeNames, freeNamesOfFn, steps } from "./order.js";
import {
  Bool,
  Class,
  type Constructor,
  type DataType,
  type Failure,
  Float,
  Fn,
  Int,
  List,
  type Scheme,
  Str,
  type Type,
  TypePrinter,
  type TypeVar,
  Unit,
  data,
  dataType,
  floatType,
  freeVars,
  freshVar,
  intType,
  parts,
  prune,
  require,
  stringType,
  substitute,
  unify,
} from "./types.js";

/** What a name stands for. */
export interface Binding {
  readonly name: string;
  readonly kind: "local" | "fn" | "constant" | "builtin";
  readonly span: Span | undefined;
  scheme: Scheme;
}

export type Group =
  | { readonly kind: "fns"; readonly defs: readonly ast.FnDef[] }
  | { readonly kind: "constant"; readonly def: ast.ConstantDef };

/** Everything the later stages need to know about a program besides its syntax tree. */
export interface Checked {
  /** Functions and constants, each after the ones it depends on. */
  readonly groups: Group[];
  readonly typeOf: Map<ast.Expr | ast.Pattern, Type>;
  readonly uses: Map<ast.VarExpr, Binding>;
  readonly bindings: Map<ast.NamePattern | ast.FnDef | ast.ConstantDef, Binding>;
  readonly constructors: Map<ast.ConExpr | ast.MakeExpr | ast.ConPattern | ast.MakePattern, Constructor>;
  readonly fields: Map<ast.FieldExpr, { constructor: Constructor; index: number }>;
  /** The functions of a block, in dependency order, by the first function on consecutive lines. */
  readonly localGroups: Map<ast.FnDef, ast.FnDef[][]>;
  /** Matches whose patterns make sense, for the check that they cover every case. */
  readonly matches: { arms: readonly ast.Arm[]; span: Span; type: Type }[];
  /** Patterns outside of `match`, which have to fit every value. */
  readonly patterns: { pattern: ast.Pattern; type: Type }[];
  readonly globals: Globals;
}

/** The names a program can use without defining them. */
export interface Globals {
  readonly types: Map<string, DataType>;
  readonly constructors: Map<string, Constructor>;
  readonly values: Map<string, Binding>;
}

interface Scope {
  readonly names: Map<string, Binding>;
  readonly parent: Scope | undefined;
  /** The type variables that annotations name. They belong to the closest definition around them. */
  readonly typeVars: Map<string, TypeVar>;
}

export function infer(program: ast.Program, outer: Globals, diagnostics: Diagnostics): Checked {
  return new Inference(outer, diagnostics).program(program);
}

/** What an error message says about the reason why two types should be equal. */
interface Reason {
  message?: (found: string, expected: string) => string;
  related?: (expected: string) => Label[];
  /** Shown if the types differ as a whole, and not just in some part. */
  help?: string;
  /** Code that the message mentions by name, so there is no need to point at it. */
  mentioned?: Span;
}

const classNeeds: Record<Class, string> = {
  [Class.Any]: "",
  [Class.Eq]: "cannot be compared, because it contains a function",
  [Class.Ord]: "has no order: only `Int`, `Float` and `String` do",
  [Class.Num]: "is not a number",
};

const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth"];

const plural = (count: number, thing: string): string => `${count} ${thing}${count === 1 ? "" : "s"}`;

class Inference {
  private level = 0;
  private readonly checked: Checked;
  private readonly labels = new Map<string, Constructor[]>();

  constructor(
    outer: Globals,
    private readonly diagnostics: Diagnostics,
  ) {
    this.checked = {
      groups: [],
      typeOf: new Map(),
      uses: new Map(),
      bindings: new Map(),
      constructors: new Map(),
      fields: new Map(),
      localGroups: new Map(),
      matches: [],
      patterns: [],
      globals: {
        types: new Map(outer.types),
        constructors: new Map(outer.constructors),
        values: new Map(outer.values),
      },
    };
  }

  program(program: ast.Program): Checked {
    const typeDefs = program.definitions.filter((d) => d.kind === "type");
    const values = program.definitions.filter((d) => d.kind !== "type");
    this.typeDefs(typeDefs);

    const byName = new Map<string, ast.FnDef | ast.ConstantDef>();
    for (const def of values) {
      const first = byName.get(def.name.text);
      if (first) this.duplicate(def.name, first.name);
      else byName.set(def.name.text, def);
    }
    const unique = [...byName.values()];
    const groups = dependencyGroups(unique, (def) => {
      const names = def.kind === "fn" ? freeNamesOfFn(def) : freeNames(def.value);
      return [...names].flatMap((name) => byName.get(name) ?? []);
    });
    const scope: Scope = { names: this.checked.globals.values, parent: undefined, typeVars: new Map() };
    for (const group of groups) {
      const constant = group.find((def) => def.kind === "constant");
      const dependsOnItself = constant && (group.length > 1 || freeNames(constant.value).has(constant.name.text));
      if (constant && dependsOnItself) {
        const others = group.filter((d) => d !== constant).map((d) => `\`${d.name.text}\``);
        this.diagnostics.error(`the value of \`${constant.name.text}\` depends on itself`, constant.name.span, {
          help: others.length > 0 ? `the circle goes through ${others.join(", ")}` : undefined,
        });
        for (const def of group) this.define(scope, def.name, def.kind, this.fresh(), def);
      } else if (constant) {
        this.constant(constant, scope);
        this.checked.groups.push({ kind: "constant", def: constant });
      } else {
        const defs = group.filter((d) => d.kind === "fn");
        this.functions(defs, scope);
        this.checked.groups.push({ kind: "fns", defs });
      }
    }
    return this.checked;
  }

  // Type definitions

  private typeDefs(defs: readonly ast.TypeDef[]): void {
    const { types, constructors } = this.checked.globals;
    const added = new Map<ast.TypeDef, DataType>();
    const first = new Map<string, ast.Name>();
    for (const def of defs) {
      const earlier = first.get(def.name.text);
      if (earlier) {
        this.duplicate(def.name, earlier);
        continue;
      }
      first.set(def.name.text, def.name);
      const type = dataType(
        def.name.text,
        def.params.map((p) => freshVar(0, Class.Any, p.text)),
        def.name.span,
      );
      const repeated = def.params.find((p, i) => def.params.findIndex((q) => q.text === p.text) !== i);
      if (repeated) this.diagnostics.error(`the type variable \`${repeated.text}\` is listed twice`, repeated.span);
      types.set(def.name.text, type);
      added.set(def, type);
    }
    first.clear();
    for (const [def, type] of added) {
      const vars = new Map(def.params.map((p, i) => [p.text, type.params[i]!]));
      for (const [index, constructor] of def.constructors.entries()) {
        const { name, span } = constructor;
        const labels = constructor.fields.flatMap((f) => (f.label ? [f.label] : []));
        labels.forEach((label, i) => {
          const earlier = labels.slice(0, i).find((l) => l.text === label.text);
          if (earlier) this.duplicate(label, earlier);
        });
        const made: Constructor = {
          name: name.text,
          type,
          index,
          fields: constructor.fields.map((f) =>
            this.readType(f.type, (variable) => {
              const known = vars.get(variable.name);
              if (known) return known;
              this.diagnostics.error(`\`${variable.name}\` is not a parameter of \`${type.name}\``, variable.span, {
                help: `write \`type ${type.name}<${[...vars.keys(), variable.name].join(", ")}> = ...\``,
              });
              return this.fresh();
            }),
          ),
          labels: labels.length > 0 ? labels.map((l) => l.text) : undefined,
          span,
        };
        type.constructors.push(made);
        const earlier = first.get(name.text);
        if (earlier) this.duplicate(name, earlier);
        first.set(name.text, name);
        constructors.set(name.text, made);
      }
    }
    // Labels of every type in scope, also of types from outside.
    for (const type of types.values()) {
      const only = type.constructors.length === 1 ? type.constructors[0]! : undefined;
      for (const label of only?.labels ?? []) {
        this.labels.set(label, [...(this.labels.get(label) ?? []), only!]);
      }
    }
    this.findComparable([...added.values()]);
    this.checkRegular([...added.values()]);
  }

  /** A type can be compared unless a function is hidden somewhere in it. */
  private findComparable(types: readonly DataType[]): void {
    const hasFunction = (type: Type): boolean => {
      const t = prune(type);
      return t.kind === "fn" || (t.kind === "data" && !t.type.comparable) || parts(t).some(hasFunction);
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const type of types) {
        if (type.comparable && type.constructors.some((c) => c.fields.some(hasFunction))) {
          type.comparable = false;
          changed = true;
        }
      }
    }
  }

  /**
   * Each combination of type arguments is compiled on its own, so there must be finitely many. A type that
   * contains itself with ever larger arguments, such as `type T<a> = N | C(T<(a, a)>)`, has no end.
   */
  private checkRegular(types: readonly DataType[]): void {
    const uses = (type: DataType): { type: DataType; args: readonly Type[]; span: Span | undefined }[] => {
      const found: ReturnType<typeof uses> = [];
      const visit = (t: Type, span: Span | undefined): void => {
        if (t.kind === "data" && types.includes(t.type))
          found.push({ type: t.type, args: t.args, span: t.from ?? span });
        for (const part of parts(t)) visit(part, span);
      };
      for (const c of type.constructors) for (const field of c.fields) visit(field, c.span);
      return found;
    };
    for (const group of dependencyGroups(types, (type) => uses(type).map((u) => u.type))) {
      for (const type of group) {
        for (const use of uses(type)) {
          if (!group.includes(use.type)) continue;
          const grows = use.args.some((arg) => arg.kind !== "var" && freeVars(arg).size > 0);
          if (grows) {
            this.diagnostics.error(`\`${type.name}\` contains itself with growing type arguments`, use.span!, {
              help: "inside its own definition, a type is used with its own variables or with complete types",
            });
          }
        }
      }
    }
  }

  private readType(type: ast.TypeExpr, variable: (type: ast.TypeExpr & { kind: "variable" }) => Type): Type {
    const go = (t: ast.TypeExpr): Type => this.readType(t, variable);
    switch (type.kind) {
      case "variable":
        return variable(type);
      case "tuple":
        return { kind: "tuple", items: type.items.map(go), from: type.span };
      case "function":
        return Fn(type.params.map(go), go(type.result), type.span);
      case "named": {
        const known = this.checked.globals.types.get(type.name);
        const args = type.args.map(go);
        if (!known) {
          const guess = closest(type.name, this.checked.globals.types.keys());
          this.diagnostics.error(`there is no type \`${type.name}\``, type.span, { help: didYouMean(guess) });
          return this.fresh();
        }
        if (known.params.length !== args.length) {
          const example = `${known.name}<${known.params.map((p) => p.name).join(", ")}>`;
          this.diagnostics.error(
            `\`${known.name}\` takes ${plural(known.params.length, "type argument")}, but gets ${args.length}`,
            type.span,
            { help: known.params.length > 0 ? `write \`${example}\`` : undefined },
          );
          return data(
            known,
            known.params.map(() => this.fresh()),
            type.span,
          );
        }
        return data(known, args, type.span);
      }
    }
  }

  // Names and schemes

  private fresh(cls = Class.Any): TypeVar {
    return freshVar(this.level, cls);
  }

  private duplicate(name: ast.Name, first: ast.Name): void {
    this.diagnostics.error(`\`${name.text}\` is defined twice`, name.span, {
      related: [{ span: first.span, text: "first here" }],
    });
  }

  private define(
    scope: Scope,
    name: { text: string; span: Span },
    kind: Binding["kind"],
    type: Type,
    node: ast.NamePattern | ast.FnDef | ast.ConstantDef,
  ): Binding {
    const binding: Binding = { name: name.text, kind, span: name.span, scheme: { vars: [], type } };
    scope.names.set(name.text, binding);
    this.checked.bindings.set(node, binding);
    return binding;
  }

  /** A scope for the names inside a function or a case. */
  private child(parent: Scope): Scope {
    return { names: new Map(), parent, typeVars: parent.typeVars };
  }

  /** A scope for a definition, which has type variables of its own. */
  private definitionScope(parent: Scope): Scope {
    return { names: new Map(), parent, typeVars: new Map() };
  }

  private lookup(scope: Scope, name: string): Binding | undefined {
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      const binding = s.names.get(name);
      if (binding) return binding;
    }
    return undefined;
  }

  private namesIn(scope: Scope): string[] {
    const names: string[] = [];
    for (let s: Scope | undefined = scope; s; s = s.parent) names.push(...s.names.keys());
    return names;
  }

  private instantiate(scheme: Scheme, from?: Span): Type {
    const map = new Map(scheme.vars.map((v) => [v, this.fresh(v.class)]));
    return substitute(scheme.type, map, from);
  }

  /** Turns the variables that belong to the finished definition into parameters of its type. */
  private generalize(type: Type): Scheme {
    return { vars: [...freeVars(type)].filter((v) => v.level > this.level), type };
  }

  /** Runs `body` one level down, where its type variables can be told from those around it. */
  private deeper<T>(body: () => T): T {
    this.level++;
    try {
      return body();
    } finally {
      this.level--;
    }
  }

  /** Reads an annotation. Variables are shared within the definition and with the ones around it. */
  private annotation(type: ast.TypeExpr, scope: Scope): Type {
    return this.readType(type, ({ name }) => {
      for (let s: Scope | undefined = scope; s; s = s.parent) {
        const known = s.typeVars.get(name);
        if (known) return known;
      }
      const variable = freshVar(this.level, Class.Any, name);
      scope.typeVars.set(name, variable);
      return variable;
    });
  }

  /** An `a` in an annotation promises that any type will do, so the body must not have settled on one. */
  private checkPromises(scope: Scope, span: Span): void {
    const seen = new Map<Type, string>();
    for (const [name, variable] of scope.typeVars) {
      const actual = prune(variable);
      const other = seen.get(actual);
      seen.set(actual, name);
      const problem =
        actual.kind !== "var"
          ? `it can only be \`${new TypePrinter().type(actual)}\``
          : other !== undefined
            ? `it is always the same as \`${other}\``
            : actual.level <= this.level
              ? "it is fixed by the code around it"
              : undefined;
      if (problem === undefined) continue;
      const from = actual.kind === "var" ? undefined : actual.from;
      this.diagnostics.error(`the annotation says that \`${name}\` can be any type, but ${problem}`, span, {
        related: from ? [{ span: from, text: "because of this" }] : [],
      });
    }
  }

  // Definitions

  private constant(def: ast.ConstantDef, scope: Scope): void {
    const inner = this.definitionScope(scope);
    const type = this.deeper(() => {
      const annotated = def.type && this.annotation(def.type, inner);
      const found = this.infer(def.value, inner, annotated);
      return annotated ? this.expectAnnotated(def.value, found, annotated, def.type!) : found;
    });
    this.checkPromises(inner, def.name.span);
    const binding = this.define(scope, def.name, "constant", type, def);
    binding.scheme = this.schemeOf(def.value, type);
  }

  /**
   * Nothing in Lark can change, so it would be safe to generalize every `let`. But each type a value is used at
   * gets a copy of its own, and work must not be done twice. So only values that involve no work are general.
   */
  private schemeOf(value: ast.Expr, type: Type): Scheme {
    if (isValue(value)) return this.generalize(type);
    for (const variable of freeVars(type)) variable.level = Math.min(variable.level, this.level);
    return { vars: [], type };
  }

  private expectAnnotated(expr: ast.Expr, found: Type, annotated: Type, written: ast.TypeExpr): Type {
    this.expect(found, annotated, expr.span, {
      related: (expected) => [{ span: written.span, text: `\`${expected}\` is declared here` }],
    });
    return annotated;
  }

  private functions(defs: readonly ast.FnDef[], scope: Scope): void {
    const inner = defs.map(() => this.definitionScope(scope));
    this.deeper(() => {
      const bindings = defs.map((def, i) => {
        const params = def.params.map((p) => (p.type ? this.annotation(p.type, inner[i]!) : this.fresh()));
        const result = def.result ? this.annotation(def.result, inner[i]!) : this.fresh();
        return this.define(scope, def.name, "fn", Fn(params, result), def);
      });
      for (const [i, def] of defs.entries()) {
        const type = bindings[i]!.scheme.type;
        if (type.kind !== "fn") throw new Error("a function has a function type");
        def.params.forEach((p, n) => this.fitting(p.pattern, type.params[n]!, inner[i]!));
        const found = this.infer(def.body, inner[i]!, type.result);
        if (def.result) this.expectAnnotated(def.body, found, type.result, def.result);
        else this.expect(found, type.result, def.body.span, this.recursive(def));
      }
    });
    for (const [i, def] of defs.entries()) {
      this.checkPromises(inner[i]!, def.name.span);
      const binding = this.checked.bindings.get(def)!;
      binding.scheme = this.generalize(binding.scheme.type);
    }
  }

  private recursive(def: ast.FnDef): Reason {
    return {
      message: (found, expected) =>
        `\`${def.name.text}\` returns \`${found}\`, but it is used as if it returns \`${expected}\``,
    };
  }

  /** A pattern that has to fit every value. */
  private fitting(pattern: ast.Pattern, type: Type, scope: Scope): void {
    const errors = this.diagnostics.errorCount;
    this.pattern(pattern, type, scope);
    if (this.diagnostics.errorCount === errors) this.checked.patterns.push({ pattern, type });
  }

  // Expressions

  /**
   * Finds the type of an expression. `expected` is only a hint, which gives the parameters of a lambda their
   * types before its body is read. The caller still has to compare the result.
   */
  private infer(expr: ast.Expr, scope: Scope, expected?: Type): Type {
    const type = this.inferKind(expr, scope, expected);
    this.checked.typeOf.set(expr, type);
    return type;
  }

  private inferKind(expr: ast.Expr, scope: Scope, expected: Type | undefined): Type {
    const from = expr.span;
    switch (expr.kind) {
      case "int":
        return Int(from);
      case "float":
        return Float(from);
      case "string":
        return Str(from);
      case "bool":
        return Bool(from);
      case "bad":
        return this.fresh();
      case "var":
        return this.variable(expr, scope);
      case "con": {
        const constructor = this.constructor_(expr, { text: expr.name, span: from });
        return constructor ? this.constructorType(constructor, from) : this.fresh();
      }
      case "tuple": {
        const hint = expected && prune(expected);
        const hints = hint?.kind === "tuple" ? hint.items : [];
        return { kind: "tuple", items: expr.items.map((item, i) => this.infer(item, scope, hints[i])), from };
      }
      case "list":
        return this.list(expr, scope, expected);
      case "call": {
        const callee = this.infer(expr.callee, scope);
        return this.call(expr.callee, callee, expr.args, scope, from);
      }
      case "pipe":
        return this.pipe(expr, scope);
      case "make":
        return this.make(expr, scope);
      case "field":
        return this.field(expr, scope);
      case "unary":
        return this.unary(expr, scope);
      case "binary":
        return this.binary(expr, scope);
      case "if": {
        this.expect(this.infer(expr.condition, scope), Bool(), expr.condition.span, {
          message: (found) => `the condition of an \`if\` is a \`Bool\`, not \`${found}\``,
        });
        const then = this.infer(expr.then, scope, expected);
        const otherwise = this.infer(expr.else, scope, expected ?? then);
        this.expect(otherwise, then, expr.else.span, {
          message: () => "the two branches of this `if` have different types",
          related: (type) => [{ span: expr.then.span, text: `this is \`${type}\`` }],
        });
        return then;
      }
      case "match":
        return this.match(expr, scope, expected);
      case "lambda":
        return this.lambda(expr, scope, expected);
      case "block":
        return this.block(expr, scope, expected);
    }
  }

  private variable(expr: ast.VarExpr, scope: Scope): Type {
    const binding = this.lookup(scope, expr.name);
    if (!binding) {
      const guess = closest(expr.name, this.namesIn(scope));
      this.diagnostics.error(`there is no \`${expr.name}\` here`, expr.span, { help: didYouMean(guess) });
      return this.fresh();
    }
    this.checked.uses.set(expr, binding);
    return this.instantiate(binding.scheme, expr.span);
  }

  private constructor_(
    node: ast.ConExpr | ast.MakeExpr | ast.ConPattern | ast.MakePattern,
    name: ast.Name,
  ): Constructor | undefined {
    const { constructors, types } = this.checked.globals;
    const found = constructors.get(name.text);
    if (found) {
      this.checked.constructors.set(node, found);
      return found;
    }
    const type = types.get(name.text);
    const names = type?.constructors.map((c) => `\`${c.name}\``) ?? [];
    this.diagnostics.error(`there is no constructor \`${name.text}\``, name.span, {
      help:
        names.length > 0
          ? `\`${name.text}\` is a type; its values are made with ${names.join(" or ")}`
          : didYouMean(closest(name.text, constructors.keys())),
    });
    return undefined;
  }

  private constructorType(constructor: Constructor, from: Span): Type {
    const { type, fields } = constructor;
    const result = data(type, type.params);
    return this.instantiate({ vars: type.params, type: fields.length === 0 ? result : Fn(fields, result) }, from);
  }

  private list(expr: ast.ListExpr, scope: Scope, expected: Type | undefined): Type {
    const hint = expected && prune(expected);
    let item: Type | undefined;
    let first: ast.Expr | undefined;
    for (const element of expr.items) {
      const type = this.infer(element, scope, item ?? (hint?.kind === "data" ? hint.args[0] : undefined));
      if (item) {
        this.expect(type, item, element.span, {
          message: () => "the items of a list have the same type",
          related: (t) => [{ span: first!.span, text: `the first item is \`${t}\`` }],
          help: 'to put different types together, use a tuple: `(1, "one")`',
        });
      } else {
        item = type;
        first = element;
      }
    }
    const type = List(item ?? this.fresh(), expr.span);
    if (expr.rest) {
      this.expect(this.infer(expr.rest, scope, type), type, expr.rest.span, {
        message: (found, wanted) => `the rest of this list should be \`${wanted}\`, not \`${found}\``,
      });
    }
    return type;
  }

  private call(callee: ast.Expr, type: Type, args: readonly ast.Expr[], scope: Scope, span: Span, piped?: Type): Type {
    const name = nameOf(callee);
    const count = args.length + (piped ? 1 : 0);
    const fn = prune(type);
    if (fn.kind === "var") {
      const params = Array.from({ length: count }, () => this.fresh());
      const result = this.fresh();
      this.expect(fn, Fn(params, result, callee.span), callee.span, {});
      return this.call(callee, fn, args, scope, span, piped);
    }
    if (fn.kind !== "fn") {
      const printed = new TypePrinter().type(fn);
      this.diagnostics.error(`${name} is not a function`, callee.span, {
        label: `this is \`${printed}\``,
        related: this.origins(callee.span, fn),
      });
      for (const arg of args) this.infer(arg, scope);
      return this.fresh();
    }
    if (fn.params.length !== count) {
      const takes = plural(fn.params.length, "argument");
      const missing = fn.params.length - count;
      this.diagnostics.error(`${name} takes ${takes}, but gets ${count}`, span, {
        label: `${new TypePrinter().withClasses(fn)}`,
        help:
          missing > 0 && callee.kind === "var" && count > 0
            ? `arguments are given all at once; to fix some of them, write \`fn(x) => ${callee.name}(..., x)\``
            : undefined,
      });
      for (const arg of args) this.infer(arg, scope);
      return fn.result;
    }
    for (const [i, arg] of args.entries()) {
      const n = piped ? i + 1 : i;
      const param = fn.params[n]!;
      const which = fn.params.length === 1 ? "the argument" : `the ${ordinals[n] ?? `${n + 1}th`} argument`;
      this.expect(this.infer(arg, scope, param), param, arg.span, {
        message: (found, expected) => `${which} of ${name} should be \`${expected}\`, not \`${found}\``,
        help:
          callee.kind === "var" && callee.name === "print" && this.lookup(scope, "print")?.kind === "builtin"
            ? "turn a value into text with `show(...)`"
            : undefined,
        mentioned: callee.span,
      });
    }
    return fn.result;
  }

  private pipe(expr: ast.PipeExpr, scope: Scope): Type {
    const left = this.infer(expr.left, scope);
    const right = expr.right.kind === "call" ? expr.right : undefined;
    const callee = right?.callee ?? expr.right;
    const calleeType = this.infer(callee, scope);
    const fn = prune(calleeType);
    const param = fn.kind === "fn" ? fn.params[0] : undefined;
    if (param && fn.kind === "fn" && fn.params.length === (right?.args.length ?? 0) + 1) {
      const name = nameOf(callee);
      this.expect(left, param, expr.left.span, {
        message: (found, expected) => `this is passed to ${name}, which takes \`${expected}\` there, not \`${found}\``,
        mentioned: callee.span,
      });
    }
    const type = this.call(callee, calleeType, right?.args ?? [], scope, expr.right.span, left);
    if (fn.kind === "var") {
      const made = prune(fn);
      if (made.kind === "fn") this.expect(left, made.params[0]!, expr.left.span, {});
    }
    if (right) this.checked.typeOf.set(right, type);
    return type;
  }

  private make(expr: ast.MakeExpr, scope: Scope): Type {
    const constructor = this.constructor_(expr, expr.name);
    const skip = (): Type => {
      if (expr.base) this.infer(expr.base, scope);
      for (const field of expr.fields) this.infer(field.value, scope);
      return this.fresh();
    };
    if (!constructor) return skip();
    const { type, labels, name } = constructor;
    if (!labels) {
      this.diagnostics.error(`the fields of \`${name}\` have no labels`, expr.span, {
        help: constructor.fields.length === 0 ? `write \`${name}\` alone` : "give the values in order",
      });
      return skip();
    }
    if (expr.base && type.constructors.length > 1) {
      this.diagnostics.error(
        `\`..\` needs a type with one constructor, and \`${type.name}\` has more`,
        expr.base.span,
        {
          help: "use `match` to find out which one it is",
        },
      );
      return skip();
    }
    const map = new Map(type.params.map((p) => [p, this.fresh()]));
    const result = substitute(data(type, type.params), map, expr.span);
    if (expr.base) {
      this.expect(this.infer(expr.base, scope), result, expr.base.span, {
        message: (found, expected) => `the value after \`..\` should be \`${expected}\`, not \`${found}\``,
      });
    }
    this.checkLabels(constructor, expr.fields, expr.base !== undefined, expr.span);
    for (const { label, value } of expr.fields) {
      const field = constructor.fields[labels.indexOf(label.text)];
      const wanted = field && substitute(field, map);
      const found = this.infer(value, scope, wanted);
      if (!wanted) continue;
      this.expect(found, wanted, value.span, {
        message: (f, e) => `the field \`${label.text}\` should be \`${e}\`, not \`${f}\``,
      });
    }
    return result;
  }

  private checkLabels(
    constructor: Constructor,
    fields: readonly { label: ast.Name }[],
    incomplete: boolean,
    span: Span,
  ): void {
    const labels = constructor.labels!;
    const seen = new Map<string, ast.Name>();
    for (const { label } of fields) {
      const first = seen.get(label.text);
      if (first) {
        this.diagnostics.error(`the field \`${label.text}\` is given twice`, label.span, {
          related: [{ span: first.span, text: "first here" }],
        });
      }
      seen.set(label.text, label);
      if (!labels.includes(label.text)) this.noField(constructor, label);
    }
    const missing = labels.filter((l) => !seen.has(l)).map((l) => `\`${l}\``);
    if (missing.length > 0 && !incomplete && fields.every((f) => labels.includes(f.label.text))) {
      this.diagnostics.error(`\`${constructor.name}\` also needs ${missing.join(" and ")}`, span);
    }
  }

  private noField(constructor: Constructor, label: ast.Name): void {
    const labels = constructor.labels ?? [];
    this.diagnostics.error(`\`${constructor.name}\` has no field \`${label.text}\``, label.span, {
      help: didYouMean(closest(label.text, labels)) ?? `its fields are ${labels.map((l) => `\`${l}\``).join(", ")}`,
    });
  }

  private field(expr: ast.FieldExpr, scope: Scope): Type {
    const { label } = expr;
    const target = this.infer(expr.target, scope);
    let t = prune(target);
    if (t.kind === "var") {
      // The type is not known yet. If only one type has such a field, it must be that one.
      const candidates = this.labels.get(label.text) ?? [];
      const only = candidates[0];
      if (!only) {
        this.diagnostics.error(`no type has a field \`${label.text}\``, label.span, {
          help: didYouMean(closest(label.text, this.labels.keys())),
        });
        return this.fresh();
      }
      if (candidates.length > 1) {
        const names = candidates.map((c) => `\`${c.type.name}\``).join(" and ");
        this.diagnostics.error(`it is not clear which type this \`${label.text}\` belongs to`, expr.span, {
          help: `${names} have such a field; add a type annotation where the value is introduced`,
        });
        return this.fresh();
      }
      this.expect(
        t,
        this.instantiate({ vars: only.type.params, type: data(only.type, only.type.params) }, expr.span),
        expr.span,
        {},
      );
      t = prune(target);
    }
    const constructor = t.kind === "data" && t.type.constructors.length === 1 ? t.type.constructors[0]! : undefined;
    if (t.kind !== "data" || !constructor?.labels) {
      this.diagnostics.error(`\`${new TypePrinter().type(t)}\` has no fields that can be read with \`.\``, label.span, {
        help:
          t.kind === "data" && t.type.constructors.length > 1
            ? "it has more than one form, so use `match` to look inside"
            : `to call a function, write \`${label.text}(value)\` or \`value |> ${label.text}\``,
      });
      return this.fresh();
    }
    const index = constructor.labels.indexOf(label.text);
    if (index < 0) {
      this.noField(constructor, label);
      return this.fresh();
    }
    this.checked.fields.set(expr, { constructor, index });
    const args = t.args;
    return substitute(constructor.fields[index]!, new Map(t.type.params.map((p, i) => [p, args[i]!])), expr.span);
  }

  private unary(expr: ast.UnaryExpr, scope: Scope): Type {
    const type = this.infer(expr.operand, scope);
    if (expr.op === "!") {
      this.expect(type, Bool(), expr.operand.span, { message: (found) => `\`!\` works on \`Bool\`, not \`${found}\`` });
      return Bool(expr.span);
    }
    this.demand(type, Class.Num, expr.operand.span, "-");
    return type;
  }

  private binary(expr: ast.BinaryExpr, scope: Scope): Type {
    const { op, left, right } = expr;
    const fixed = op === "&&" || op === "||" ? Bool() : op === "++" ? Str() : op === "%" ? Int() : undefined;
    if (fixed) {
      for (const side of [left, right]) {
        this.expect(this.infer(side, scope), fixed, side.span, {
          message: (found, expected) => `\`${op}\` works on \`${expected}\`, not \`${found}\``,
          help:
            op === "++" ? "join lists with `append(xs, ys)`, and turn values into text with `show(...)`" : undefined,
        });
      }
      return op === "%" ? Int(expr.span) : op === "++" ? Str(expr.span) : Bool(expr.span);
    }
    const a = this.infer(left, scope);
    const b = this.infer(right, scope, a);
    const comparison = op === "==" || op === "!=" || op === "<" || op === "<=" || op === ">" || op === ">=";
    const cls = op === "==" || op === "!=" ? Class.Eq : comparison ? Class.Ord : Class.Num;
    const bad = this.demand(a, cls, left.span, op) || this.demand(b, cls, right.span, op);
    if (!bad) {
      this.expect(b, a, right.span, {
        message: () => `the two sides of \`${op}\` have different types`,
        related: (type) => [{ span: left.span, text: `this is \`${type}\`` }],
        help: mixedNumbers(left, right, a, b),
      });
    }
    return comparison ? Bool(expr.span) : a;
  }

  /** Reports a type that an operator does not work on. Returns whether it did. */
  private demand(type: Type, cls: Class, span: Span, op: string): boolean {
    const failure = require(type, cls);
    if (failure?.kind !== "class") return false;
    const printer = new TypePrinter();
    const whole = prune(type);
    const text = printer.type(whole);
    this.diagnostics.error(`\`${op}\` does not work on \`${text}\``, span, {
      label: `\`${printer.type(failure.type)}\` ${classNeeds[cls]}`,
      related: this.origins(span, failure.type),
      help: op === "+" && whole.kind === "data" && whole.type === stringType ? "join strings with `++`" : undefined,
    });
    return true;
  }

  private match(expr: ast.MatchExpr, scope: Scope, expected: Type | undefined): Type {
    const subject = this.infer(expr.subject, scope);
    const errors = this.diagnostics.errorCount;
    const scopes = expr.arms.map((arm) => {
      const inner = this.child(scope);
      this.pattern(arm.pattern, subject, inner, expr.subject.span);
      return inner;
    });
    if (this.diagnostics.errorCount === errors) {
      this.checked.matches.push({ arms: expr.arms, span: expr.subject.span, type: subject });
    }
    let result: Type | undefined;
    for (const [i, arm] of expr.arms.entries()) {
      if (arm.guard) {
        this.expect(this.infer(arm.guard, scopes[i]!), Bool(), arm.guard.span, {
          message: (found) => `the condition of a case is a \`Bool\`, not \`${found}\``,
        });
      }
      const type = this.infer(arm.body, scopes[i]!, expected ?? result);
      if (result) {
        this.expect(type, result, arm.body.span, {
          message: () => "the cases of this `match` have different types",
          related: (t) => [{ span: expr.arms[0]!.body.span, text: `the first case is \`${t}\`` }],
        });
      } else {
        result = type;
      }
    }
    return result ?? this.fresh();
  }

  private lambda(expr: ast.LambdaExpr, scope: Scope, expected: Type | undefined): Type {
    const inner = this.child(scope);
    const hint = expected && prune(expected);
    const hints = hint?.kind === "fn" && hint.params.length === expr.params.length ? hint : undefined;
    const params = expr.params.map((param, i) => {
      const type = param.type ? this.annotation(param.type, scope) : (hints?.params[i] ?? this.fresh());
      this.fitting(param.pattern, type, inner);
      return type;
    });
    return Fn(params, this.infer(expr.body, inner, hints?.result), expr.span);
  }

  private block(expr: ast.BlockExpr, scope: Scope, expected: Type | undefined): Type {
    let inner = this.child(scope);
    for (const step of steps(expr.statements)) {
      switch (step.kind) {
        case "fns": {
          inner = this.child(inner);
          this.localFunctions(step.defs, inner);
          break;
        }
        case "let":
          inner = this.letStatement(step, inner);
          break;
        case "expr":
          this.expect(this.infer(step.value, inner), Unit(), step.value.span, {
            message: () => "this value is not used",
            help: "only `()` can stand on a line of its own; to ignore a value, write `let _ = ...`",
          });
      }
    }
    return this.infer(expr.result, inner, expected);
  }

  private localFunctions(defs: readonly ast.FnDef[], scope: Scope): void {
    const byName = new Map<string, ast.FnDef>();
    for (const def of defs) {
      const first = byName.get(def.name.text);
      if (first) this.duplicate(def.name, first.name);
      else byName.set(def.name.text, def);
    }
    const groups = dependencyGroups([...byName.values()], (def) =>
      [...freeNamesOfFn(def)].flatMap((name) => byName.get(name) ?? []),
    );
    this.checked.localGroups.set(defs[0]!, groups);
    for (const group of groups) this.functions(group, scope);
  }

  private letStatement(statement: ast.LetStatement, scope: Scope): Scope {
    const { pattern, value } = statement;
    const own = this.definitionScope(scope);
    const type = this.deeper(() => {
      const annotated = statement.type && this.annotation(statement.type, own);
      const found = this.infer(value, own, annotated);
      return annotated ? this.expectAnnotated(value, found, annotated, statement.type!) : found;
    });
    this.checkPromises(own, statement.type?.span ?? pattern.span);
    const inner = this.child(scope);
    const scheme =
      pattern.kind === "name" ? this.schemeOf(value, type) : this.schemeOf({ kind: "bad", span: value.span }, type);
    this.fitting(pattern, type, inner);
    if (pattern.kind === "name") this.checked.bindings.get(pattern)!.scheme = scheme;
    return inner;
  }

  // Patterns

  private pattern(pattern: ast.Pattern, type: Type, scope: Scope, subject?: Span): void {
    this.checked.typeOf.set(pattern, type);
    const from = pattern.span;
    const fits = (own: Type): void => {
      this.expect(own, type, from, {
        message: (found, expected) => `this pattern fits \`${found}\`, but the value is \`${expected}\``,
        related: (expected) => (subject ? [{ span: subject, text: `this is \`${expected}\`` }] : []),
      });
    };
    switch (pattern.kind) {
      case "any":
        return;
      case "name":
        this.define(scope, { text: pattern.name, span: from }, "local", type, pattern);
        return;
      case "int":
        return fits(Int(from));
      case "string":
        return fits(Str(from));
      case "bool":
        return fits(Bool(from));
      case "tuple": {
        const items = pattern.items.map(() => this.fresh());
        fits({ kind: "tuple", items, from });
        pattern.items.forEach((item, i) => this.pattern(item, items[i]!, scope));
        return;
      }
      case "list": {
        const item = this.fresh();
        const list = List(item, from);
        fits(list);
        for (const p of pattern.items) this.pattern(p, item, scope);
        if (pattern.rest) this.pattern(pattern.rest, list, scope);
        return;
      }
      case "con":
      case "make": {
        const constructor = this.constructor_(pattern, pattern.name);
        const inner = pattern.kind === "con" ? pattern.args : pattern.fields.map((f) => f.pattern);
        if (!constructor) {
          for (const p of inner) this.pattern(p, this.fresh(), scope);
          return;
        }
        const map = new Map(constructor.type.params.map((p) => [p, this.fresh()]));
        fits(substitute(data(constructor.type, constructor.type.params), map, from));
        const types = constructor.fields.map((f) => substitute(f, map));
        if (pattern.kind === "con") {
          if (types.length !== inner.length) {
            this.diagnostics.error(
              `\`${constructor.name}\` has ${plural(types.length, "field")}, but this pattern has ${inner.length}`,
              from,
              { help: types.length > 0 ? `to ignore them, write \`${constructor.name}(..)\`` : undefined },
            );
          }
          inner.forEach((p, i) => this.pattern(p, types[i] ?? this.fresh(), scope));
          return;
        }
        if (constructor.labels) this.checkLabels(constructor, pattern.fields, pattern.rest, from);
        else if (pattern.fields.length > 0) {
          this.diagnostics.error(`the fields of \`${constructor.name}\` have no labels`, from);
        }
        for (const field of pattern.fields) {
          const index = constructor.labels?.indexOf(field.label.text) ?? -1;
          this.pattern(field.pattern, types[index] ?? this.fresh(), scope);
        }
      }
    }
  }

  // Errors

  private expect(found: Type, expected: Type, span: Span, reason: Reason): void {
    const failure = unify(found, expected);
    if (failure) this.report(failure, found, expected, span, reason);
  }

  private report(failure: Failure, found: Type, expected: Type, span: Span, reason: Reason): void {
    const printer = new TypePrinter();
    const foundText = printer.type(found);
    const expectedText = printer.type(expected);
    const message =
      reason.message?.(foundText, expectedText) ?? `this should be \`${expectedText}\`, but it is \`${foundText}\``;
    const extra: Extra = { label: `this is \`${foundText}\`` };
    const related = reason.related?.(expectedText) ?? [];
    const help: string[] = [];
    let whole = true;
    if (failure.kind === "infinite") {
      const variable = printer.type(failure.variable);
      help.push(`\`${variable}\` would have to be the same as \`${printer.type(failure.inside)}\`, which contains it`);
    } else if (failure.kind === "class") {
      help.push(`\`${printer.type(failure.type)}\` ${classNeeds[failure.class]}`);
      related.push(...this.origins(span, failure.type));
    } else {
      const inner = printer.type(failure.found);
      const wanted = printer.type(failure.expected);
      whole = prune(found) === failure.found && prune(expected) === failure.expected;
      if (!whole) {
        help.push(`the difference is \`${inner}\` here and \`${wanted}\` there`);
      }
      const inside = (l: Label): boolean => l.span.start >= span.start && l.span.end <= span.end;
      related.push(...this.origins(span, failure.expected));
      related.push(...this.origins(span, failure.found).filter((l) => !whole || !inside(l)));
      if (inner === wanted) help.push("these are different types that share a name");
    }
    if (reason.help !== undefined && whole) help.push(reason.help);
    const { mentioned } = reason;
    const useful = distinct(related).filter((l) => l.span.start !== mentioned?.start || l.span.end !== mentioned.end);
    this.diagnostics.error(message, span, { ...extra, related: useful, help });
  }

  /** The code that decided on these types, unless the message points there already. */
  private origins(at: Span, ...types: readonly Type[]): Label[] {
    return types.flatMap((type) => {
      const t = prune(type);
      const from = t.kind === "var" ? undefined : t.from;
      if (!from || (from.start === at.start && from.end === at.end)) return [];
      return [{ span: from, text: `\`${new TypePrinter().type(t)}\` because of this` }];
    });
  }
}

/** Whether evaluating an expression does nothing but put a value together. */
function isValue(expr: ast.Expr): boolean {
  switch (expr.kind) {
    case "int":
    case "float":
    case "string":
    case "bool":
    case "var":
    case "con":
    case "lambda":
      return true;
    case "tuple":
      return expr.items.every(isValue);
    case "list":
      return expr.items.every(isValue) && (!expr.rest || isValue(expr.rest));
    case "call":
      return expr.callee.kind === "con" && expr.args.every(isValue);
    case "make":
      return !expr.base && expr.fields.every((f) => isValue(f.value));
    default:
      return false;
  }
}

/** What messages call a function. */
function nameOf(callee: ast.Expr): string {
  return callee.kind === "var" || callee.kind === "con" ? `\`${callee.name}\`` : "this function";
}

function distinct(labels: readonly Label[]): Label[] {
  return labels.filter(
    (l, i) => labels.findIndex((m) => m.span.start === l.span.start && m.span.end === l.span.end) === i,
  );
}

function didYouMean(guess: string | undefined): string | undefined {
  return guess === undefined ? undefined : `did you mean \`${guess}\`?`;
}

function mixedNumbers(left: ast.Expr, right: ast.Expr, a: Type, b: Type): string | undefined {
  const [x, y] = [prune(a), prune(b)];
  const isInt = (t: Type): boolean => t.kind === "data" && t.type === intType;
  const isFloat = (t: Type): boolean => t.kind === "data" && t.type === floatType;
  if (!((isInt(x) && isFloat(y)) || (isFloat(x) && isInt(y)))) return undefined;
  const int = isInt(x) ? left : right;
  return int.kind === "int"
    ? `write \`${int.value}.0\` to make it a \`Float\``
    : "`to_float` turns an `Int` into a `Float`, and `truncate` goes the other way";
}
