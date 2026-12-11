import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["node_modules", "dist", "**/node_modules/**", "**/dist/**"],
    testTimeout: 60_000,
  },
});
