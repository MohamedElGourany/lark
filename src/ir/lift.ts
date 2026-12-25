import { type Exp, type Fn, type Local, type Module, local, mapParts, reachableFns, walk } from "./ir.js";

/**
 * Closure conversion. A local function gets the locals it uses from around it as extra parameters in front of
 * its own, and from then on it is a function like any other. A call passes them along. Only where a function is
 * used as a value do they go into a closure, so calling a local function by its name allocates nothing.
 *
 * What a function needs includes what the functions it mentions need. That is the smallest solution of
 *
 *     captured(f) = (locals in f  +  captured(g) for every g that f mentions)  -  locals bound in f
 *
 * which is found by starting from nothing and adding until nothing changes. (Johnsson, "Lambda lifting", 1985.)
 */
export function lift(module: Module): void {
  const reachable = reachableFns(module);
  const nested: Fn[] = [];
  for (const fn of reachable) collect(fn.body, nested);
  for (const { value } of module.globals) collect(value, nested);
  const captured = findCaptured([...new Set(nested)]);

  const convert = (exp: Exp): Exp => {
    if (exp.kind === "letFns") return convert(exp.body);
    const converted = mapParts(exp, convert);
    if (converted.kind !== "call" && converted.kind !== "closure") return converted;
    const extra = [...(captured.get(converted.fn) ?? [])].map(local);
    if (converted.kind === "call") return { ...converted, args: [...extra, ...converted.args] };
    return { ...converted, captured: extra };
  };
  for (const fn of reachable) {
    fn.body = convert(fn.body);
    fn.params = [...(captured.get(fn) ?? []), ...fn.params];
  }
  for (const global of module.globals) global.value = convert(global.value);
}

/** Adds the functions defined in an expression, also those inside of other local functions. */
function collect(exp: Exp, into: Fn[]): void {
  walk(exp, (e) => {
    if (e.kind !== "letFns") return;
    for (const fn of e.fns) {
      into.push(fn);
      collect(fn.body, into);
    }
  });
}

function findCaptured(fns: readonly Fn[]): Map<Fn, Set<Local>> {
  const infos = fns.map((fn) => ({ fn, ...mentions(fn) }));
  const captured = new Map(infos.map(({ fn }) => [fn, new Set<Local>()]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { fn, used, bound, fns: mentioned } of infos) {
      const mine = captured.get(fn)!;
      const before = mine.size;
      for (const l of used) if (!bound.has(l)) mine.add(l);
      for (const other of mentioned) for (const l of captured.get(other) ?? []) if (!bound.has(l)) mine.add(l);
      changed ||= mine.size > before;
    }
  }
  return captured;
}

/** What a function uses and binds, including the functions defined inside of it. */
function mentions(fn: Fn): { used: Set<Local>; bound: Set<Local>; fns: Set<Fn> } {
  const result = { used: new Set<Local>(), bound: new Set<Local>(), fns: new Set<Fn>() };
  const visitFn = (inner: Fn): void => {
    for (const param of inner.params) result.bound.add(param);
    walk(inner.body, (e) => {
      if (e.kind === "local") result.used.add(e.local);
      else if (e.kind === "let") result.bound.add(e.local);
      else if (e.kind === "join") for (const param of e.join.params) result.bound.add(param);
      else if (e.kind === "call" || e.kind === "closure") result.fns.add(e.fn);
      else if (e.kind === "letFns") e.fns.forEach(visitFn);
    });
  };
  visitFn(fn);
  return result;
}
