import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: [
      "tests/**/*.test.ts",
      "tests/**/*.test.tsx",
      "src/core/**/*.test.ts",
      "src/core/**/*.test.tsx",
      "src/shared/**/*.test.ts",
      "src/shared/**/*.test.tsx",
      "src/lib/**/*.test.ts",
      "src/lib/**/*.test.tsx",
      "src/features/**/*.test.tsx",
      "src/features/**/*.test.ts",
      "src/routes/**/*.test.tsx",
      "src/routes/**/*.test.ts",
      // Shared UI primitives were previously untested by discovery: a component
      // test placed beside src/components/** was silently never collected.
      "src/components/**/*.test.tsx",
      "src/components/**/*.test.ts",
    ],
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    // TIMEOUT POLICY — budgets import/worker cost, not slow assertions.
    //
    // isolate stays on, so every test FILE gets a fresh forked worker and pays
    // a cold transform+import of its module graph; a full run forks this
    // ~400-file suite across 2 physical cores, so import cost is contended and
    // spiky. Measured on this host: a pure module imports in ~8ms, a .tsx
    // screen through its React/lucide graph in ~600ms idle — seconds under
    // load. The old 5000ms default then reported "Test timed out in 5000ms"
    // for tests whose bodies take 5ms and which pass alone. That is a false red.
    //
    // 20s/60s absorbs that import+setup cost. It is NOT permission to tolerate
    // a slow assertion: a test that needs more than ~1s of its OWN work is
    // still wrong — split it, or inject/fake the thing being awaited. Do not
    // raise these numbers to cover a hang, and never add retries: retries turn
    // a reproducible failure into an intermittent one.
    testTimeout: 20_000,
    hookTimeout: 60_000,
    // Each test file gets its own forked worker (isolate stays on) and each
    // jsdom environment costs several seconds to build. On this 4-vCPU QA host
    // the default maxWorkers (availableParallelism - 1 = 3) plus concurrent
    // agent tooling leaves no core headroom: import-heavy tests then blow even
    // the 20s budget above and fresh workers miss Vitest's 90s start deadline
    // ("Timeout waiting for worker to respond"). Capping concurrency at 2
    // reduces self-contention only - no timeout, isolation, or assertion is
    // relaxed, and every test still runs.
    maxWorkers: 2,
  },
});
