# Design

How Lark works, and why it does what it does. The language itself is described in [docs/language.md](docs/language.md).

```mermaid
flowchart LR
  T[Text] --> P[Parse] --> C[Check types and coverage]
  C --> L[Lower: one version for each type] --> CC[Closure conversion] --> O[Optimize] --> G[Generate code] --> W[(.wasm)]
  C --> I[Interpreter]
  W -.same output?.- I
```

| Where | What |
| --- | --- |
| [`src/syntax`](src/syntax) | lexer, parser, syntax tree |
| [`src/check`](src/check) | type inference, coverage of matches, the built-in functions |
| [`src/ir`](src/ir) | the intermediate language, lowering, closure conversion, optimizations |
| [`src/backend`](src/backend) | code generation, and the runtime written by hand |
| [`src/wasm`](src/wasm) | WebAssembly modules as data, their binary and text form |
| [`src/interpret.ts`](src/interpret.ts), [`src/fuzz`](src/fuzz) | the reference interpreter and the random tests |
| [`src/format`](src/format) | the formatter |
| [`src/playground`](src/playground), [`playground`](playground) | the web page |

## Syntax

Line breaks end statements, so the grammar needs a rule for lines that could go either way. A `(` on a new line never calls what is above it. A `-` on a new line goes on with the expression above only if a space follows it. The formatter always writes operators that way, so its output reads back the same.

**Recovery.** Definitions start in the first column, and what is inside them is indented. A keyword in the first column is therefore a new definition, even if a brace before it was never closed. After an error, the parser skips to the next line of the enclosing block, or to the next definition. A definition whose body cannot be read is still added to the tree with a stand-in for the body, so that uses of its name are not reported too.

## Types

Inference follows Hindley and Milner, with the levels of Didier Rémy to find out which variables a definition may generalize. Functions take all arguments at once instead of one by one. That gives better messages when an argument is missing, and calls that need no intermediate closures.

**Which definitions are general.** Definitions are sorted into groups that depend on each other (Tarjan's algorithm), dependencies first. So a function is general for everything outside of its own recursive group, whatever the order in the file. The same order decides when constants are computed. A constant that depends on itself is an error.

**The value restriction, for another reason than usual.** ML restricts generalization because of mutable cells. Lark has none, so every `let` could be generalized safely. But each type a definition is used at gets its own compiled version (see below). For `let xs = expensive()` that would mean computing it once for each type, or not at all if it is never used, and it might print something. So only definitions that involve no work are general: functions, literals, and constructors applied to such values.

**Conditions.** Type variables carry one of four levels: anything, `Eq`, `Ord`, `Num`. Each includes the one before, so two demands on a variable combine to the higher one, and no solver is needed. This gives overloaded arithmetic without type classes, at the price that programs cannot define conditions of their own. It is a small, fixed case of the qualified types of Mark Jones.

**Where a type came from.** A type remembers the code that made it, such as a literal, an annotation or an operator. When two types do not fit, the message points at the smallest parts that differ and at the origin of each. After an error, inference goes on with a fresh variable, which fits everything, so that one mistake leads to one message.

**Coverage.** Whether a `match` covers everything, and whether a case is ever reached, is decided with the algorithm from Luc Maranget, *Warnings for pattern matching* (2007). A case is useful if some value matches it and none of the earlier ones. A match is complete if a further `_` would not be useful, and the proof that it would be useful is an example of a missing case. To show several, each example found is added as if it were a case, and the search starts again.

## One version for each type

Every definition is compiled once for each set of types it is used at. This is what MLton and Rust do. The back end then knows the exact type of every value: an `Int` is always an `i64`, a `Float` always an `f64`, also inside of lists, closures and general functions. `==` and `show` are ordinary functions that are made for each type on demand.

This only ends if the number of versions is finite. Two facts ensure that:

- Within its own recursive group a function has a single type. So a version only asks for versions of the same group at the same types, or of earlier groups. Since dependencies form no circle between groups, there is an end.
- A data type can only mention itself with its own variables or with complete types. `type T<a> = End | More(T<(a, a)>)` would need infinitely many, and is refused.

Finite can still be too many. A chain of definitions that each use the one before at two types doubles at each step. The compiler gives up at 20,000 functions, with a message.

If a variable is not decided by anything, as in `show([])`, any type will do, and `()` or `Int` is taken.

## Pattern matching

The arms become a decision tree, along the lines of Maranget's *Compiling pattern matching to good decision trees* (2008) and Jules Jacobs' *How to compile pattern matching* (2021). It takes a test that the first arm needs, preferring one that many other arms need as well, and branches on it. No constructor is looked at twice on the way down. An arm that is reached in several ways has its body compiled once, as a block to jump to.

## Closures

Closure conversion is lambda lifting (Johnsson, 1985). A local function gets the locals it uses as extra parameters, and calls pass them along. What a function needs includes what the functions it mentions need, which is computed as a smallest fixed point. Only a function that is used as a value gets a closure: a struct with a code pointer and the captured values. Since a function can build a closure for a sibling from its own parameters, closures never contain each other in a circle, and need no mutable fields.

## Memory

Lark uses the garbage collector of the engine, through the WebAssembly GC proposal. The alternative was linear memory with a collector of our own.

- With linear memory, live references on the WebAssembly stack are invisible to the program. A collector would need a second stack in memory, and every function would have to keep it up to date. That slows down all code, not just allocation.
- Values are typed structs. The engine checks the whole module when it loads it, so a mistake in this compiler shows up as an invalid module or a trap, not as corrupted memory.
- The module is small, since it brings no allocator and no collector.

The price is that it needs a recent engine: Node 22 or newer, or a browser from 2025 or later. [All major browsers](https://web.dev/blog/wasmgc-wasm-tail-call-optimizations-baseline) have had garbage collection and tail calls since December 2024. Also, the host cannot look into strings, so text goes through a page of linear memory that is used for nothing else.

A data type is stored in the cheapest way that can tell its constructors apart:

| Constructors | Stored as | Example |
| --- | --- | --- |
| none has fields | a number | `type Color = Red \| Green` |
| only one | a struct | tuples, records |
| one with fields, one without | a reference, null for the one without | lists, `Option` |
| anything else | a struct with a number, extended for each constructor | `type Shape = Dot \| Circle(Float) \| Box(Float, Float)` |

## Calls

A call in tail position is a `return_call` or `return_call_ref`, from the WebAssembly tail call proposal. The stack does not grow, also between functions that call each other and through closures. A function that calls itself in tail position becomes a loop.

Other recursion uses the stack of the engine. If it runs out, the program stops with a message.

## Optimizations

They work on the intermediate language after closure conversion, where every function is at the top level. Four rounds are made, because each can open up work for the next.

- **fold** computes constants, picks the branch of a match on a value that was just made, and drops values nobody uses.
- **inline** replaces calls of small functions, and of functions that are called once, by their bodies. If it is known which function a closure holds, the call goes there directly.
- **specialize** makes a version of a recursive function for a function that is passed to it. `map(xs, f)` hands `f` to itself unchanged, so there can be a `map` with `f` built in, and `f` can be inlined there.
- **loops** is the loop for tail calls to oneself.

The invariant is that effects stay, and stay in order: printing, failing, and not ending. An expression may only be dropped, moved or duplicated if it is pure, or if it is an atom such as a local. Integer division counts as impure unless it is folded, since it can fail. Float arithmetic is folded, because JavaScript numbers follow the same standard, but not simplified: `x + 0.0` is not `x` when `x` is `-0.0`.

Inlining and specializing are bounded by the size they add, so the compiler ends on every program.

## Testing the compiler

The interpreter is a second implementation of the language. It walks the syntax tree, knows nothing of types, and shares only the parser, the checker, the order of definitions and the formatting of numbers and strings with the compiler. A mistake in those shared parts is not found this way; they have tests of their own.

`lark fuzz` makes random programs from the type down: to make an expression of some type, it picks a way to get such a value and then makes what that needs. All of them must pass the checker, which tests the checker as well. Recursion counts down from a small number, so programs end. Each one is

1. laid out at random, with comments in odd places, and formatted: the syntax tree must be the same, no comment may be lost, and formatting again must change nothing;
2. run by the interpreter, and compiled and run six times: without optimizations, with all, and with each one left out. Printed lines, error messages and positions must be the same.

If something differs, the program is made smaller while it still differs in the same way: parts are left out or replaced by simpler ones, and the checker throws out what no longer has a type. [A test](test/fuzz.test.ts) breaks the compiler on purpose and expects the bug to be found and reduced to a few lines.

The binary and text form are also read by Binaryen in the tests. It is not used for anything else.

## The formatter

The layout algorithm is the one from Philip Wadler's *A prettier printer* (2003). Comments are not part of the syntax tree. They are kept in a list and written next to the definition, statement or case they belong to. A comment in the middle of an expression moves up to the line above it.

## The playground

The browser loads the compiler as plain ES modules, so there is no bundler. Checking happens in one worker. Each run gets a worker of its own, because a worker in an endless loop hears nothing and can only be ended from outside. A shared program is in the part of the address after `#`, which browsers do not send to the server. Opening such a link shows the program and does not run it.
