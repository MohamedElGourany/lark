# Lark

Lark is a small functional language with inferred types that compiles to WebAssembly. The compiler is written in TypeScript, has no runtime dependencies, and writes the binary format itself.

![The playground: a program with colored code and a type at the cursor, and its output next to it](docs/playground.png)

```lark
type Shape = Circle(radius: Float) | Box(width: Float, height: Float)

fn area(shape) = match shape {
  Circle(radius: r) => 3.14159 * r * r
  Box(width: w, height: h) => w * h
}

fn main() =
  [Circle(radius: 1.0), Box(width: 2.0, height: 3.5)]
    |> map(area)
    |> fold(0.0, fn(total, a) => total + a)
```

- **Types without annotations.** Hindley-Milner inference, generic data types, and pattern matching that has to cover every case.
- **Errors that say what to do.** Several at once, each with the code that caused it.
- **Numbers stay numbers.** Every definition is compiled for each type it is used at, so no number is ever boxed.
- **Loops are recursion.** Calls in tail position never grow the stack, also through closures.
- **A tested compiler.** Random programs are compiled and compared with an interpreter.

## Try it

**[Open the playground](https://mohamedelgourany.github.io/lark/)** and press Run. The compiler runs in your browser, so there is nothing to install.

To run it on your own machine, you need Node.js 22 or newer. `npm install` only fetches tools for building and testing, of which Binaryen is the largest with 110 MB.

```sh
git clone https://github.com/MohamedElGourany/lark
cd lark && npm install
npm run playground                              # then open http://127.0.0.1:9190/lark/

node dist/cli.js run examples/calculator.lark   # or stay in the terminal
node dist/cli.js check examples/mistakes.lark
```

The second one is wrong on purpose:

```
error: this `match` does not cover every case
 --> examples/mistakes.lark:7:30
  |
7 | fn describe(payment) = match payment {
  |                              ^^^^^^^ `Cash` not covered
  = add the missing cases, or a last case `_ => ...` for everything else

error: the second argument of `deposit` should be `Int`, not `String`
  --> examples/mistakes.lark:16:33
   |
 3 | type Account = Account(owner: String, balance: Int)
   |                                                --- `Int` because of this
...
16 |   let richer = deposit(account, "50")
   |                                 ^^^^ this is `String`
```

The [language reference](docs/language.md) is one page. The [examples](examples) include a calculator with its own parser, the Game of Life and the Mandelbrot set.

| Command | |
| --- | --- |
| `lark run <file>` | compiles and runs a program, or runs a `.wasm` file made before |
| `lark build <file>` | writes a `.wasm` file, or readable text with `--wat` |
| `lark check <file>` | reports errors and warnings, with `--types` also the type of each definition |
| `lark fmt <file>` | puts a file into the standard layout, or only looks with `--check` |
| `lark fuzz` | compares the compiler with the interpreter on random programs |
| `lark bench` | compares compiled programs with JavaScript |

`npm link` makes the command `lark` available. Without it, write `node dist/cli.js`.

## How it works

```mermaid
flowchart LR
  T[Text] --> P[Parse] --> C[Check types and coverage]
  C --> L[Lower: one version for each type] --> CC[Closure conversion] --> O[Optimize] --> G[Generate code] --> W[(.wasm)]
  C --> I[Interpreter]
  W -.same output?.- I
```

[DESIGN.md](DESIGN.md) explains each step, why it is correct, and the papers behind it. The main decisions:

**The engine collects the garbage.** Lark uses WebAssembly GC instead of a collector of its own in linear memory. That would need a second stack that every function keeps up to date, and a bug in it would corrupt memory without a trace. Typed structs are checked when the module is loaded.

**One version for each type**, instead of one general version with boxed values. This makes programs fast and `==` and `show` simple, at the cost of larger modules.

**Nothing can be changed.** That keeps types and the optimizer simple. A `let` that involves work still gets only one type, so that the work is not done twice.

## Is it correct?

`node dist/cli.js fuzz --count 10000 --seed 1` gave:

```
10,000 programs with 1,126,281 lines in 340.1 s
  9,340 ran to the end, 660 stopped with an error, as both sides agree
  0 were left out because they take too long
  60,000 runs of compiled code compared with the interpreter
  0 differences or other problems
```

The programs have types, closures, nested patterns, recursion, floats at their limits and failures. Each is also laid out at random and formatted, to check that the formatter keeps the meaning and the comments. If something differs, the program is reduced to a few lines that still show it.

## Is it fast?

`node dist/cli.js bench` compares with [JavaScript](src/bench/programs.ts) that does the same work the way one would write it. On a shared machine with two cores:

```
Node v22.24.0, V8 12.4.254.21-node.57, x64. Median times in milliseconds.

                Lark  JavaScript
calls           11.1        29.8   2.7x faster   Fibonacci numbers by plain recursion
floats          32.5        30.1   about equal   points of the Mandelbrot set, a loop over floats
integers        36.5        40.9   1.1x faster   the longest Collatz sequence, a loop with divisions
trees            8.9        13.7   1.6x faster   making and walking many short-lived binary trees
search tree     13.8        17.1   1.2x faster   inserting into a search tree that is never changed in place
queens          32.1        34.2   about equal   all solutions of the eleven queens puzzle, with linked lists on both sides
pipeline        14.9        10.7   1.4x slower   map, filter and fold over 1,000 numbers, 1,000 times, with array methods in JavaScript
long list      292.4        50.7   5.8x slower   the same work once, on a million numbers
sorting         93.7        33.1   2.8x slower   sorting 100,000 numbers, with `Array.sort` in JavaScript
text             7.6         5.5   1.4x slower   building, splitting and counting words
```

Lists are the weak spot. A linked list of a million items is a million objects for the garbage collector, where JavaScript has an array. Numbers are not quite the same on both sides: an `Int` has 64 bits, and a JavaScript number is exact up to 53.

`bench --switches` turns off one optimization at a time, and then all of them. The result is sobering: with all of them off, most programs are as fast as with all of them on, because V8 inlines functions and simplifies code on its own. Leaving out a single one can even be worse than leaving out all, as with folding in the loop over floats:

```
                       all       no fold     no inline no specialize      no loops          none
calls                 11.2          11.5          11.4          11.1          11.1          11.1
floats                29.5          43.6          29.1          29.5          28.4          33.3
integers              28.6          29.0          28.8          29.0          26.0          26.3
trees                  8.4           8.4           8.5           8.5           8.4           8.3
search tree           13.8          14.1          12.7          12.6          13.3          13.0
queens                35.3          37.5          40.3          37.7          39.5          37.9
pipeline              18.9          18.5          18.6          19.1          20.1          21.5
long list            303.4         267.0         250.2         342.1         296.6         249.6
sorting               96.9          95.3         119.4         135.0         100.6          99.6
text                   4.2           4.3           4.4           4.3           4.9           4.9
```

They do make modules smaller. For the examples, `lark build` writes 9 to 28% less than with `--no-opt`.

## Limits

- It is a language to read, try and learn from. There are no modules, no mutable state, no arrays, and no input besides the program itself.
- It needs a recent engine: WebAssembly GC and tail calls. All tests ran on Node 22 and Chromium, and not on Firefox or Safari.
- Recursion that is not in tail position uses the engine's stack, and stops with a message after roughly ten thousand levels.
- Some short programs have astronomically large types, which is a known property of this kind of inference. The compiler does not notice them; the playground stops it after five seconds.
- One expression, list or block with several thousand parts is refused.
- Strings are UTF-16, as in JavaScript, so `string_length("🐦")` is 2.
- The interpreter shares the parser and type checker with the compiler. The random tests do not find mistakes in those that both sides agree on.

## Development

```sh
npm test            # builds, then runs all tests
npm run typecheck
npm run fuzz        # 1,000 random programs from a random seed
npm run site        # puts the playground into site/, ready for any static host
```

The playground uses relative paths only. [`pages.yml`](.github/workflows/pages.yml) publishes it with GitHub Pages, if you start it by hand.

MIT licensed.
