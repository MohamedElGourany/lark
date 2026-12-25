# The Lark language

A program is one file with definitions. It starts at `fn main()`. If `main` returns something other than `()`, that value is printed.

Every ` ```lark ` example on this page is checked by the tests.

## Values and types

| Type | Written as | Notes |
| --- | --- | --- |
| `Int` | `42`, `1_000`, `-7` | 64 bits, wraps around on overflow |
| `Float` | `1.5`, `2e-3` | 64-bit floating point |
| `Bool` | `true`, `false` | |
| `String` | `"text\n"` | escapes: `\n \t \r \" \\ \u{1F426}` |
| `()` | `()` | nothing to say, the result of `print` |
| `(Int, String)` | `(1, "one")` | tuples of any size from two |
| `List<Int>` | `[1, 2]`, `[0, ..rest]` | linked lists; adding in front takes constant time |
| `(Int, Int) -> Bool` | `fn(a, b) => a < b` | functions |

Nothing can be changed after it is made. There are no assignments, no mutable cells and no null.

## Definitions

```lark
let limit = 10

fn double(x) = x * 2

fn describe(n: Int): String = if n > limit then "large" else "small"

fn main() = print(describe(double(6)))
```

Definitions start in the first column and can be in any order. Functions can call each other. A constant is computed once, before `main` runs, and after the constants it depends on.

Types are inferred. An annotation is a promise that is checked: a small letter such as `a` stands for any type, and it is an error if the code only works for one.

## Functions

A function takes all its arguments at once. `add(1)` is an error if `add` takes two; write `fn(x) => add(1, x)`.

Arguments are computed from left to right. A call that is the last thing a function does takes no stack space, so a loop is a function that calls itself.

`x |> f(y)` means `f(x, y)`, and `x |> f` means `f(x)`:

```lark
fn main() = range(1, 11) |> filter(fn(n) => n % 2 == 0) |> map(fn(n) => n * n) |> sum
```

Parameters can be patterns, as long as they fit every value: `fn((key, value)) => key`.

## Operators

From loosest to tightest:

| | |
| --- | --- |
| `\|>` | passes a value on |
| `\|\|` | or; the right side is only computed if needed |
| `&&` | and, likewise |
| `== != < <= > >=` | comparisons, which cannot be chained |
| `++` | joins strings |
| `+ -` | numbers |
| `* / %` | numbers; `%` only for `Int` |
| `- !` | in front of a value |

Arithmetic works on two `Int` or two `Float`, never on a mix. `/` on `Int` drops the fraction, rounding towards zero. Dividing an `Int` by zero stops the program.

`==` compares by structure and works on everything that contains no function. `<` works on `Int`, `Float` and `String`. Strings are ordered by their UTF-16 code units, as in JavaScript.

A function that uses these operators works for every type they work on. Its type says so: `fn largest(a, b) = if a > b then a else b` has the type `(a, a) -> a where a: Ord`. There are three such conditions, `Eq`, `Ord` and `Num`, and no way to define more.

## Your own types

```lark
type Shape = Dot | Circle(Float) | Box(width: Float, height: Float)

type Tree<a> = Leaf | Node(Tree<a>, a, Tree<a>)

type Point = Point(x: Int, y: Int)

fn main() = {
  let p = Point(x: 1, y: 2)
  let q = Point(..p, y: p.y + 1)
  (q, [Dot, Circle(1.5), Box(width: 2.0, height: 3.0)], Node(Leaf, 1, Leaf))
}
```

A constructor either gives all its fields a label or none. If a type has a single constructor with labels, `value.label` reads a field and `Point(..old, y: 3)` makes a changed copy.

## Matching

```lark
fn describe(items) = match items {
  [] => "nothing"
  [only] => "just " ++ show(only)
  [first, ..rest] if length(rest) > 5 => show(first) ++ " and many more"
  [first, ..] => show(first) ++ " and a few more"
}

fn main() = describe([1, 2, 3])
```

Patterns are names, `_`, `Int`, `String` and `Bool` literals, tuples, lists and constructors. `Box(width: w, ..)` leaves fields out, and `Circle(..)` ignores all of them.

A `match` has to cover every value, which the compiler checks. A case with a condition does not count, since the condition can fail. Cases that can never be reached are pointed out.

## Blocks

A block computes its lines in order and has the value of the last one:

```lark
fn main() = {
  let (low, high) = (3, 9)
  fn clamp(n) = max(low, min(high, n))
  print("clamped")
  clamp(12)
}
```

Local functions on consecutive lines can call each other. A line that is not the last must be a definition or have the value `()`; write `let _ = ...` to drop a value.

Line breaks separate statements. A line that starts with an operator followed by a space goes on with the line before. A line that starts with `(` or with `-x` does not.

## Several types at once

A definition can be used at several types if it is a function or a value that takes no work:

```lark
fn main() = {
  let empty = []
  let pair = fn(x) => (x, x)
  ([1, ..empty], ["a", ..empty], pair(1), pair("a"))
}
```

`let xs = reverse([])` takes work, so `xs` gets one type, decided by how it is used. [DESIGN.md](../DESIGN.md#types) explains why.

A type may not contain itself with growing arguments, such as `type T<a> = End | More(T<(a, a)>)`.

## Built-in functions

| | |
| --- | --- |
| Output | `print(String)`, `show(anything)`, `fail(String)`, which stops the program |
| Numbers | `to_float`, `truncate`, `floor`, `ceiling`, `round`, `sqrt`, `abs`, `min`, `max` |
| Bits | `bit_and`, `bit_or`, `bit_xor`, `shift_left`, `shift_right` |
| Lists | `length`, `is_empty`, `map`, `filter`, `fold`, `flat_map`, `each`, `reverse`, `append`, `take`, `drop`, `zip`, `range`, `sum`, `any`, `all`, `find`, `contains`, `sort`, `sort_by` |
| Strings | `string_length`, `substring`, `char_code`, `from_char_code`, `join`, `split`, `repeat`, `parse_int` |
| Options | `with_default`, `map_option` |

Two types come with them: `type Option<a> = None | Some(a)` and `type Result<a, e> = Ok(a) | Error(e)`. A program can define any of these names itself, which then hides the built-in one.

Most of this is written in Lark, in [`prelude.ts`](../src/check/prelude.ts). `lark check --types` prints the type of what you define, and the playground shows the type of whatever is under the cursor.
