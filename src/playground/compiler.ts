import type { Numbered, Reply, Request } from "./messages.js";

/** Checking takes milliseconds, but there are short programs whose types are astronomically large. */
const patience = 5000;

/** The compiler in a worker. If it does not answer in time, it is replaced by a new one. */
export class Compiler {
  private worker = this.start();
  private lastId = 0;
  private readonly waiting = new Map<number, (reply: Reply) => void>();

  private start(): Worker {
    const worker = new Worker(new URL("./compiler.worker.js", import.meta.url), { type: "module" });
    worker.addEventListener("message", ({ data }: MessageEvent<Numbered<Reply>>) => {
      this.waiting.get(data.id)?.(data.body);
      this.waiting.delete(data.id);
    });
    worker.addEventListener("error", () => this.restart("The compiler stopped because of a mistake in itself."));
    return worker;
  }

  private restart(message: string): void {
    this.worker.terminate();
    this.worker = this.start();
    for (const resolve of this.waiting.values()) resolve({ kind: "refused", message });
    this.waiting.clear();
  }

  ask(body: Request): Promise<Reply> {
    const id = ++this.lastId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.restart("The compiler took too long, and was stopped."), patience);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      const message: Numbered<Request> = { id, body };
      this.worker.postMessage(message);
    });
  }
}
