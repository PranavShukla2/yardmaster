import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    dir: "packages",
  },
  resolve: {
    // Load workspace packages from their TypeScript source, so tests never need a build first.
    conditions: ["@yardmaster/source"],
  },
});
