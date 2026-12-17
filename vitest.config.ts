import { defineConfig } from "vitest/config";

// Server tests only (the frontend build uses vite.config.ts).
export default defineConfig({
  test: {
    include: ["server/**/*.test.ts"],
    environment: "node",
  },
});
