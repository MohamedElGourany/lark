import { type Exp, type Fn, type Module, reachableFns } from "./ir.js";
import { quote } from "../syntax/lexer.js";

/** Writes the intermediate code of a module, for debugging the compiler. */
export function printModule(module: Module): string {
  const globals = module.globals.map(
    ({ global, value }) => `global ${global.name}: ${global.type.key} =\n  ${print(value, 1)}`,
  );
  return [...globals, ...reachableFns(module).map(printFn)].join("\n\n");
}

export function printFn(fn: Fn): string {
  const params = fn.params.map((p) => `${p.name}: ${p.type.key}`).join(", ");
  return `fn ${fn.name}(${params}): ${fn.result.key} =\n  ${print(fn.body, 1)}`;
}

function print(exp: Exp, depth: number): string {
  const line = `\n${"  ".repeat(depth)}`;
  const go = (e: Exp): string => print(e, depth);
  const inner = (e: Exp): string => `${line}  ${print(e, depth + 1)}`;
  const list = (exps: readonly Exp[]): string => exps.map(go).join(", ");
  switch (exp.kind) {
    case "int":
    case "float":
    case "bool":
      return String(exp.value);
    case "string":
      return quote(exp.value);
    case "unit":
      return "()";
    case "local":
      return exp.local.name;
    case "global":
      return exp.global.name;
    case "let":
      return `let ${exp.local.name} = ${go(exp.value)}${line}${go(exp.body)}`;
    case "prim":
      return `${exp.op}(${list(exp.args)})`;
    case "if":
      return `if ${go(exp.condition)}${inner(exp.then)}${line}else${inner(exp.else)}`;
    case "switch": {
      const cases = exp.cases.map((c) => `${line}case ${c.index}:${inner(c.body)}`);
      return `switch ${go(exp.on)}${cases.join("")}${exp.otherwise ? `${line}default:${inner(exp.otherwise)}` : ""}`;
    }
    case "make":
      return `make ${exp.type.key} ${exp.index}(${list(exp.args)})`;
    case "field":
      return `${go(exp.target)}.${exp.index}.${exp.field}`;
    case "call":
      return `${exp.fn.name}(${list(exp.args)})`;
    case "callClosure":
      return `(${go(exp.callee)})(${list(exp.args)})`;
    case "closure":
      return `closure ${exp.fn.name}[${list(exp.captured)}]`;
    case "letFns":
      return `${exp.fns.map((fn) => `local ${printFn(fn).replaceAll("\n", line)}`).join(line)}${line}${go(exp.body)}`;
    case "join":
      return `join ${exp.join.name}(${exp.join.params.map((p) => p.name).join(", ")}) =${inner(exp.target)}${line}in ${go(exp.body)}`;
    case "jump":
      return `jump ${exp.join.name}(${list(exp.args)})`;
  }
}
