import { type Options, allOptimizations, optimizations } from "../compile.js";
import type { Position } from "../syntax/source.js";
import { Compiler } from "./compiler.js";
import { Editor } from "./editor.js";
import type { Problem, RunEvent } from "./messages.js";
import { fromFragment, toFragment } from "./share.js";

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`the page has no ${id}`);
  return found;
}

const examples = element("examples", HTMLSelectElement);
const runButton = element("run", HTMLButtonElement);
const stopButton = element("stop", HTMLButtonElement);
const formatButton = element("format", HTMLButtonElement);
const shareButton = element("share", HTMLButtonElement);
const typeLine = element("type", HTMLElement);
const tip = element("tip", HTMLElement);
const problemList = element("problems", HTMLElement);
const output = element("output", HTMLElement);
const state = element("state", HTMLElement);
const wat = element("wat", HTMLElement);
const watState = element("wat-state", HTMLElement);
const switches = element("switches", HTMLElement);
const result = element("result", HTMLElement);
/** On narrow screens the result is below the program instead of next to it. */
const narrow = matchMedia("(max-width: 800px)");

const compiler = new Compiler();
const editor = new Editor(element("code", HTMLTextAreaElement), element("copy", HTMLElement));

// Checking

let checkTimer: ReturnType<typeof setTimeout> | undefined;

function changed(): void {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => void checkNow(), 200);
  remember(editor.text);
}

async function checkNow(): Promise<void> {
  const { text } = editor;
  const reply = await compiler.ask({ kind: "check", text });
  // The text may have changed while the answer was on its way.
  if (text !== editor.text) return;
  if (reply.kind === "check") {
    editor.mark(reply.problems.map(({ at, severity, message }) => ({ ...at.span, severity, message })));
    showProblems(reply.problems);
    void showType(editor.caret);
  } else if (reply.kind === "refused") {
    editor.mark([]);
    problemList.replaceChildren(paragraph(reply.message));
  }
  if (!element("panel-wat", HTMLElement).hidden) void showWat();
}

function paragraph(text: string): HTMLElement {
  const p = document.createElement("p");
  p.textContent = text;
  return p;
}

function showProblems(problems: readonly Problem[]): void {
  if (problems.length === 0) {
    problemList.replaceChildren(paragraph("No problems."));
    return;
  }
  const list = document.createElement("ol");
  for (const problem of problems) {
    const item = document.createElement("li");
    item.className = `of-${problem.severity}`;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Line ${problem.position.line}: ${problem.message}`;
    button.addEventListener("click", () => editor.select(problem.at.span.start, problem.at.span.end));
    const details = document.createElement("pre");
    details.tabIndex = 0;
    // Without its first lines, which repeat the message and the place.
    details.textContent = problem.rendered.split("\n").slice(3).join("\n");
    item.append(button, details);
    list.append(item);
  }
  problemList.replaceChildren(list);
}

// Types

async function typeAt(offset: number): Promise<string | undefined> {
  const reply = await compiler.ask({ kind: "type", offset });
  return reply.kind === "type" ? reply.found?.text : undefined;
}

async function showType(offset: number): Promise<void> {
  // At the end of a word, the word is still what one is looking at.
  const { text } = editor;
  const at = /\w/.test(text[offset] ?? "") || !/\w/.test(text[offset - 1] ?? "") ? offset : offset - 1;
  const type = await typeAt(at);
  if (offset === editor.caret) typeLine.textContent = type ?? "";
}

let pointed: number | undefined;
let tipTimer: ReturnType<typeof setTimeout> | undefined;

function point(offset: number | undefined, x: number, y: number): void {
  if (offset === pointed) return;
  pointed = offset;
  clearTimeout(tipTimer);
  tip.hidden = true;
  if (offset === undefined || /\s/.test(editor.text[offset] ?? " ")) return;
  tipTimer = setTimeout(async () => {
    const type = await typeAt(offset);
    if (type === undefined || pointed !== offset) return;
    tip.textContent = type;
    tip.hidden = false;
    const { width, height } = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
    tip.style.top = `${y > height + 24 ? y - height - 12 : y + 20}px`;
  }, 150);
}

// Running

let running: Worker | undefined;

function setRunning(worker: Worker | undefined): void {
  running = worker;
  stopButton.disabled = !worker;
  runButton.textContent = worker ? "Run again" : "Run";
}

function endRun(message: string, at?: Position): void {
  running?.terminate();
  setRunning(undefined);
  state.textContent = message;
  if (!at) return;
  const { line, column } = at;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = `Go to line ${line}`;
  button.addEventListener("click", () => {
    const start =
      editor.text
        .split("\n")
        .slice(0, line - 1)
        .reduce((sum, l) => sum + l.length + 1, 0) +
      column -
      1;
    editor.select(start, start + 1);
  });
  state.append(" ", button);
}

function run(): void {
  running?.terminate();
  output.textContent = "";
  selectTab("output");
  state.textContent = "Running…";
  if (narrow.matches) result.scrollIntoView();
  // A new worker each time: stopping a program means ending its worker.
  const worker = new Worker(new URL("./run.worker.js", import.meta.url), { type: "module" });
  setRunning(worker);
  worker.addEventListener("message", ({ data }: MessageEvent<RunEvent>) => {
    if (worker !== running) return;
    if (data.kind === "lines") output.append(`${data.lines.join("\n")}\n`);
    else if (data.kind === "finished") endRun(`Finished in ${data.milliseconds.toFixed(1)} ms.`);
    else if (data.kind === "stopped") endRun(data.message, data.at);
  });
  worker.addEventListener("error", () => {
    if (worker === running) endRun("The program could not be run. It may have used up the memory.");
  });
  worker.postMessage(editor.text);
}

// WebAssembly

function chosenOptions(): Options {
  const boxes = [...switches.querySelectorAll("input")];
  const chosen = Object.fromEntries(boxes.map((box) => [box.name, box.checked]));
  return { ...allOptimizations, ...chosen };
}

async function showWat(): Promise<void> {
  const { text } = editor;
  const reply = await compiler.ask({ kind: "wat", text, options: chosenOptions() });
  if (text !== editor.text) return;
  wat.textContent = reply.kind === "wat" ? reply.text : "";
  if (reply.kind === "wat") watState.textContent = `${reply.bytes.toLocaleString("en")} bytes as a binary module.`;
  if (reply.kind === "refused") watState.textContent = reply.message;
}

const switchLabels: Record<keyof Options, string> = {
  fold: "Compute constants",
  inline: "Inline functions",
  specialize: "Specialize for function arguments",
  loops: "Turn tail calls into loops",
};

for (const name of optimizations) {
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.name = name;
  box.checked = true;
  box.addEventListener("change", () => void showWat());
  label.append(box, switchLabels[name]);
  switches.append(label);
}

// Tabs

const tabs = [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")];

function selectTab(name: string): void {
  for (const tab of tabs) {
    const selected = tab.id === `tab-${name}`;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    element(tab.getAttribute("aria-controls")!, HTMLElement).hidden = !selected;
  }
  if (name === "wat") void showWat();
}

tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => selectTab(tab.id.slice("tab-".length)));
  tab.addEventListener("keydown", ({ key }) => {
    const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const next = tabs[(i + step + tabs.length) % tabs.length]!;
    next.focus();
    next.click();
  });
});

// Keeping and sharing programs

const storageKey = "lark.program";

function remember(text: string): void {
  try {
    localStorage.setItem(storageKey, text);
  } catch {
    // Storage can be turned off or full. The page works without it.
  }
}

function remembered(): string | undefined {
  try {
    return localStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

async function loadExample(name: string): Promise<string> {
  const response = await fetch(new URL(`examples/${name}.lark`, document.baseURI));
  if (!response.ok) throw new Error(`there is no example ${name}`);
  return response.text();
}

async function share(): Promise<void> {
  const url = new URL(location.href);
  url.hash = await toFragment(editor.text);
  history.replaceState(null, "", url);
  try {
    await navigator.clipboard.writeText(url.href);
    shareButton.textContent = "Link copied";
  } catch {
    shareButton.textContent = "Link in address bar";
  }
  setTimeout(() => (shareButton.textContent = "Share"), 2000);
}

/** Puts another program into the editor. What the old one printed goes away with it. */
function open(text: string): void {
  editor.replace(text);
  output.textContent = "";
  endRun("Press Run to compile the program and start it.");
}

async function firstProgram(): Promise<string> {
  return (await fromFragment(location.hash)) ?? remembered() ?? (await loadExample("tour"));
}

// Start

editor.listen({ change: changed, point, caret: (offset) => void showType(offset) });
runButton.addEventListener("click", run);
stopButton.addEventListener("click", () => endRun("Stopped."));
formatButton.addEventListener("click", async () => {
  const { text } = editor;
  const reply = await compiler.ask({ kind: "format", text });
  if (reply.kind === "format" && reply.text !== undefined && text === editor.text) editor.replace(reply.text);
});
shareButton.addEventListener("click", () => void share());
examples.addEventListener("change", async () => {
  if (examples.value !== "") open(await loadExample(examples.value));
  examples.value = "";
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) run();
  if (event.key === "Escape") tip.hidden = true;
});
addEventListener("hashchange", async () => {
  const text = await fromFragment(location.hash);
  if (text !== undefined) open(text);
});
selectTab("output");
editor.start(await firstProgram());
