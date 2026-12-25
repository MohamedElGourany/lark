import { defineConfig } from "vitest/config";

// Some tests start processes or run many programs, which takes a while on a busy machine.
export default defineConfig({ test: { testTimeout: 30_000 } });
