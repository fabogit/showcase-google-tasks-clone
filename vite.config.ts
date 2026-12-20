import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// [TECHNICAL DEBT] `compiler: true` is the native (Rust) React Compiler, delivered by
// `oxc-transform-react`, which both oxc and @vitejs/plugin-react label experimental. Costs:
//  - the dependency is pinned to an exact version (0.x, ~weekly releases) and plugin-react's peer
//    range is narrow (`>=0.152 <0.157`), so every upgrade must be done by hand;
//  - the dev-only "reset memo cache on HMR" option has no effect in the Rust port, so a stale
//    memo cache can survive a hot edit (a full reload clears it; production is unaffected).
// On every upgrade run `node scripts/react-compiler-diagnostics.mjs` and review its output.
export default defineConfig({
  plugins: [react({ compiler: true })],
  fmt: {
    ignorePatterns: ["dist/**", "coverage/**", ".agents/**", ".claude/**", "docs/**"],
    semi: true,
    singleQuote: false,
    sortPackageJson: true,
  },
  lint: {
    ignorePatterns: ["dist/**", "coverage/**", ".agents/**", ".claude/**", "docs/**"],
    plugins: ["eslint", "typescript", "oxc", "react", "jsx-a11y", "vitest"],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      "no-console": ["warn", { allow: ["warn", "error"] }],
      "react/rules-of-hooks": "error",
      "react/exhaustive-deps": "warn",
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/test/**", "src/perf/**", "src/**/*.d.ts"],
      reporter: ["text", "html"],
    },
  },
});
