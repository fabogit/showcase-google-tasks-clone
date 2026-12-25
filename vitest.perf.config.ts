import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";
import { appBuildDefines } from "./vite.config";

// Separate from vite.config.ts on purpose: the perf harness needs its own setup file (React
// must load after the render counter) and its results are timing-sensitive, so it never runs
// as part of `pnpm test`. Run it with `pnpm perf`.
// The compiler is enabled here as in vite.config.ts, so the harness measures what ships.
export default defineConfig({
  define: appBuildDefines,
  plugins: [react({ compiler: true })],
  test: {
    environment: "jsdom",
    include: ["src/**/*.perf.{ts,tsx}"],
    setupFiles: ["./src/perf/setup.ts"],
    silent: false,
  },
});
