import { defineConfig } from "vitest/config";

// The pipeline tests render and analyse hundreds of synthetic frames.
export default defineConfig({
  test: { testTimeout: 60_000, setupFiles: ["src/testing/setup.ts"] },
});
