import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/test/**/*.{test,spec}.{ts,mts}",
      "tests/**/*.{test,spec}.{ts,mts}",
    ],
    exclude: [
      "packages/*/test/**/*.contract.{test,spec}.{ts,mts}",
      "packages/*/test/contracts/**/*.{test,spec}.{ts,mts}",
      "packages/*/test/workerd/**/*.{test,spec}.{ts,mts}",
    ],
    testTimeout: 10_000,
  },
});
