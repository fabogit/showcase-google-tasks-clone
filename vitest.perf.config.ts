import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// Separate from vite.config.ts on purpose: the perf harness needs its own setup file (React
// must load after the render counter) and its results are timing-sensitive, so it never runs
// as part of `pnpm test`. Run it with `pnpm perf`.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.perf.{ts,tsx}"],
    setupFiles: ["./src/perf/setup.ts"],
    silent: false,
  },
});
