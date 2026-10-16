import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/convex/**/*.test.ts", "tests/pipeline/**/*.test.ts", "tests/internal/**/*.test.ts", "tests/setup/**/*.test.ts", "tests/docs/**/*.test.ts"],
    environment: "node",
    testTimeout: 10_000,
  },
});
