import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const PROJECT_ROOT_DIR = fileURLToPath(new URL(".", import.meta.url));
const PACKAGE_JSON_URL = new URL("./package.json", import.meta.url);
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function readAppVersion(): string {
  const raw = readFileSync(PACKAGE_JSON_URL, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "string" ||
    parsed.version.trim().length === 0
  ) {
    throw new Error('Invalid package.json: expected a non-empty string "version" field.');
  }
  return parsed.version.trim();
}

function normalizeBuildCommitSha(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return COMMIT_SHA_PATTERN.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : null;
}

function resolveAppCommitSha(): string | null {
  const envSha = process.env.CF_PAGES_COMMIT_SHA;
  if (typeof envSha === "string" && envSha.trim().length > 0) {
    return normalizeBuildCommitSha(envSha);
  }
  try {
    const output = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: PROJECT_ROOT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    return normalizeBuildCommitSha(output);
  } catch {
    return null;
  }
}

const appVersion = readAppVersion();
const appCommitSha = resolveAppCommitSha();

export const appBuildDefines = {
  __APP_VERSION__: JSON.stringify(appVersion),
  __APP_COMMIT_SHA__: JSON.stringify(appCommitSha),
} as const;

// [TECHNICAL DEBT] `compiler: true` is the native (Rust) React Compiler, delivered by
// `oxc-transform-react`, which both oxc and @vitejs/plugin-react label experimental. Costs:
//  - the dependency is pinned to an exact version (0.x, ~weekly releases) and plugin-react's peer
//    range is narrow (`>=0.152 <0.157`), so every upgrade must be done by hand;
//  - the dev-only "reset memo cache on HMR" option has no effect in the Rust port, so a stale
//    memo cache can survive a hot edit (a full reload clears it; production is unaffected).
// On every upgrade run `node scripts/react-compiler-diagnostics.mjs` and review its output.
export default defineConfig({
  define: appBuildDefines,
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
