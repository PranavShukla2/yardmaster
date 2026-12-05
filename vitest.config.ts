import { defineConfig } from "vitest/config";

// Load workspace packages from their TypeScript source, so tests never need a build first.
// Vitest runs Node tests in Vite's SSR environment, which reads `ssr.resolve.conditions`;
// setting them replaces Vite's defaults, so those are listed again after ours.
const conditions = ["@yardmaster/source", "module", "node", "development|production"];

export default defineConfig({
  test: {
    dir: "packages",
  },
  resolve: { conditions },
  ssr: { resolve: { conditions } },
});
