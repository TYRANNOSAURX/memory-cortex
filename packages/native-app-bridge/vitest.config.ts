import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/native-app-bridge/test/**/*.test.ts"],
  },
});
