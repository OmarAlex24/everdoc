import { defineConfig } from "vitest/config";

export default defineConfig({
  // Resolve workspace packages to their TypeScript sources so tests never depend on a prior build.
  ssr: {
    resolve: {
      conditions: ["@groundtruth/source", "module", "node", "import", "default"],
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
});
