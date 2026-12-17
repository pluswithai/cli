import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The terminal shows this computer's time: the tests run on one clock wherever they run.
    env: { TZ: "UTC" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html"],
      // 100% coverage, enforced: anything less fails `npm test`.
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
});
