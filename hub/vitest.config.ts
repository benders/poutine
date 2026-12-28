import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["test/helpers/isolate-key-paths.ts"],
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    exclude: ["test/**/*.integration.test.ts"],
    testTimeout: 10000,
  },
});
