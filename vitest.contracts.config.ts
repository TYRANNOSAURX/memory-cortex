import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/test/**/*.contract.{test,spec}.{ts,mts}",
      "packages/*/test/contracts/**/*.{test,spec}.{ts,mts}",
    ],
    testTimeout: 30_000,
  },
});
