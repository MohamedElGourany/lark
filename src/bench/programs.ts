export interface Benchmark {
  readonly name: string;
  readonly about: string;
  readonly lark: string;
  /** The same work as a JavaScript programmer would write it. Returns what the Lark program prints. */
  readonly js: () => string;
}

interface JsList<T> {
  readonly head: T;
  readonly tail: JsList<T> | null;
}
interface JsTree {
  readonly left: JsTree | null;
  readonly key: number;
  readonly right: JsTree | null;
}

function arrayWork(size: number): number {
  const numbers: number[] = [];
  for (let i = 0; i < size; i++) numbers.push(i);
  return numbers
    .map((x) => x * 3)
    .filter((x) => x % 2 === 0)
    .reduce((sum, x) => sum + x, 0);
}

export const benchmarks: readonly Benchmark[] = [
  {
    name: "calls",
    about: "Fibonacci numbers by plain recursion",
    lark: `fn fib(n) = if n < 2 then n else fib(n - 1) + fib(n - 2)

fn main() = fib(32)
`,
    js: () => {
      const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
      return String(fib(32));
    },
  },
  {
    name: "floats",
    about: "points of the Mandelbrot set, a loop over floats",
    lark: `fn escapes(cx, cy) = {
  fn go(x, y, n) =
    if n == 200 || x * x + y * y > 4.0 then n
    else go(x * x - y * y + cx, 2.0 * x * y + cy, n + 1)
  go(0.0, 0.0, 0)
}

fn row(y, x, total) =
  if x == 300 then total
  else row(y, x + 1, total + escapes(to_float(x) / 150.0 - 1.5, to_float(y) / 150.0 - 1.0))

fn rows(y, total) = if y == 300 then total else rows(y + 1, row(y, 0, total))

fn main() = rows(0, 0)
`,
    js: () => {
      let total = 0;
      for (let py = 0; py < 300; py++) {
        for (let px = 0; px < 300; px++) {
          const cx = px / 150 - 1.5;
          const cy = py / 150 - 1;
          let [x, y, n] = [0, 0, 0];
          while (n < 200 && x * x + y * y <= 4) {
            const next = x * x - y * y + cx;
            y = 2 * x * y + cy;
            x = next;
            n++;
          }
          total += n;
        }
      }
      return String(total);
    },
  },
  {
    name: "integers",
    about: "the longest Collatz sequence, a loop with divisions",
    lark: `fn steps(n, count) =
  if n == 1 then count
  else if n % 2 == 0 then steps(n / 2, count + 1)
  else steps(3 * n + 1, count + 1)

fn longest(n, best, where) =
  if n == 100000 then (where, best)
  else {
    let count = steps(n, 0)
    if count > best then longest(n + 1, count, n) else longest(n + 1, best, where)
  }

fn main() = longest(1, 0, 0)
`,
    js: () => {
      let [best, where] = [0, 0];
      for (let start = 1; start < 100_000; start++) {
        let [n, count] = [start, 0];
        while (n !== 1) {
          n = n % 2 === 0 ? n / 2 : 3 * n + 1;
          count++;
        }
        if (count > best) [best, where] = [count, start];
      }
      return `(${where}, ${best})`;
    },
  },
  {
    name: "trees",
    about: "making and walking many short-lived binary trees",
    lark: `type Tree = Leaf | Node(Tree, Tree)

fn make(depth) = if depth == 0 then Node(Leaf, Leaf) else Node(make(depth - 1), make(depth - 1))

fn count(tree) = match tree {
  Leaf => 0
  Node(left, right) => 1 + count(left) + count(right)
}

fn main() = range(0, 40) |> map(fn(_) => count(make(13))) |> sum
`,
    js: () => {
      interface Node {
        left: Node | null;
        right: Node | null;
      }
      const make = (depth: number): Node =>
        depth === 0 ? { left: null, right: null } : { left: make(depth - 1), right: make(depth - 1) };
      const count = (tree: Node | null): number => (tree === null ? 0 : 1 + count(tree.left) + count(tree.right));
      let total = 0;
      for (let i = 0; i < 40; i++) total += count(make(13));
      return String(total);
    },
  },
  {
    name: "search tree",
    about: "inserting into a search tree that is never changed in place",
    lark: `type Tree<a> = Leaf | Node(Tree<a>, a, Tree<a>)

fn insert(tree, value) = match tree {
  Leaf => Node(Leaf, value, Leaf)
  Node(left, here, right) =>
    if value < here then Node(insert(left, value), here, right)
    else if value > here then Node(left, here, insert(right, value))
    else tree
}

fn depth(tree) = match tree {
  Leaf => 0
  Node(left, _, right) => 1 + max(depth(left), depth(right))
}

fn fill(tree, n, seed) =
  if n == 0 then tree else fill(insert(tree, seed), n - 1, (seed * 1103 + 12345) % 1000003)

fn main() = depth(fill(Leaf, 30000, 42))
`,
    js: () => {
      const insert = (tree: JsTree | null, key: number): JsTree => {
        if (tree === null) return { left: null, key, right: null };
        if (key < tree.key) return { left: insert(tree.left, key), key: tree.key, right: tree.right };
        if (key > tree.key) return { left: tree.left, key: tree.key, right: insert(tree.right, key) };
        return tree;
      };
      const depth = (tree: JsTree | null): number =>
        tree === null ? 0 : 1 + Math.max(depth(tree.left), depth(tree.right));
      let tree: JsTree | null = null;
      let seed = 42;
      for (let i = 0; i < 30_000; i++) {
        tree = insert(tree, seed);
        seed = (seed * 1103 + 12345) % 1_000_003;
      }
      return String(depth(tree));
    },
  },
  {
    name: "queens",
    about: "all solutions of the eleven queens puzzle, with linked lists on both sides",
    lark: `fn safe(queen, distance, others) = match others {
  [] => true
  [other, ..rest] =>
    queen != other
      && queen != other + distance
      && queen != other - distance
      && safe(queen, distance + 1, rest)
}

fn place(row, placed, size) = {
  fn try(column) =
    if column > size then 0
    else {
      let found = if safe(column, 1, placed) then place(row + 1, [column, ..placed], size) else 0
      found + try(column + 1)
    }
  if row > size then 1 else try(1)
}

fn main() = place(1, [], 11)
`,
    js: () => {
      const safe = (queen: number, placed: JsList<number> | null): boolean => {
        for (let distance = 1; placed !== null; distance++, placed = placed.tail) {
          const other = placed.head;
          if (queen === other || queen === other + distance || queen === other - distance) return false;
        }
        return true;
      };
      const place = (row: number, placed: JsList<number> | null, size: number): number => {
        if (row > size) return 1;
        let found = 0;
        for (let column = 1; column <= size; column++) {
          if (safe(column, placed)) found += place(row + 1, { head: column, tail: placed }, size);
        }
        return found;
      };
      return String(place(1, null, 11));
    },
  },
  {
    name: "pipeline",
    about: "map, filter and fold over 1,000 numbers, 1,000 times, with array methods in JavaScript",
    lark: `fn work(size) =
  range(0, size)
    |> map(fn(x) => x * 3)
    |> filter(fn(x) => x % 2 == 0)
    |> fold(0, fn(total, x) => total + x)

fn main() = range(0, 1000) |> fold(0, fn(total, i) => total + work(1000 + i % 2))
`,
    js: () => {
      let total = 0;
      for (let i = 0; i < 1000; i++) total += arrayWork(1000 + (i % 2));
      return String(total);
    },
  },
  {
    name: "long list",
    about: "the same work once, on a million numbers",
    lark: `fn work(size) =
  range(0, size)
    |> map(fn(x) => x * 3)
    |> filter(fn(x) => x % 2 == 0)
    |> fold(0, fn(total, x) => total + x)

fn main() = work(1000000)
`,
    js: () => String(arrayWork(1_000_000)),
  },
  {
    name: "sorting",
    about: "sorting 100,000 numbers, with `Array.sort` in JavaScript",
    lark: `fn numbers(n, seed, done) =
  if n == 0 then done else numbers(n - 1, (seed * 1103 + 12345) % 1000003, [seed, ..done])

fn main() = numbers(100000, 42, []) |> sort |> take(3)
`,
    js: () => {
      const numbers: number[] = [];
      let seed = 42;
      for (let i = 0; i < 100_000; i++) {
        numbers.push(seed);
        seed = (seed * 1103 + 12345) % 1_000_003;
      }
      numbers.sort((a, b) => a - b);
      return `[${numbers.slice(0, 3).join(", ")}]`;
    },
  },
  {
    name: "text",
    about: "building, splitting and counting words",
    lark: `fn count(words, wanted, n) = match words {
  [] => n
  [word, ..rest] => count(rest, wanted, if word == wanted then n + 1 else n)
}

fn main() = {
  let numbers = range(0, 50000) |> map(fn(n) => show(n % 100))
  numbers |> join(" ") |> split(" ") |> count("42", 0)
}
`,
    js: () => {
      const numbers = Array.from({ length: 50_000 }, (_, n) => String(n % 100));
      const found = numbers
        .join(" ")
        .split(" ")
        .filter((word) => word === "42");
      return String(found.length);
    },
  },
];
