// Runs oxc-transform-react directly on every source file with recoverable diagnostics enabled, so
// bail-outs and lint findings that Vite would only `warn` about are listed. Run it on every
// oxc-transform-react upgrade: `node scripts/react-compiler-diagnostics.mjs`.
// Exits non-zero if any file has a fatal error, a diagnostic, or (as a canary) no memoized function
// at all, so a silently disabled compiler is caught too.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "oxc-transform-react";

function listFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.(test|perf)\./.test(entry)) out.push(full);
  }
  return out;
}

const report = [];
for (const file of listFiles("src")) {
  const result = transformSync(file, readFileSync(file, "utf8"), {
    jsx: { runtime: "automatic" },
    reactCompiler: { reportDiagnostics: true },
  });
  report.push({
    file,
    fatal: result.fatal,
    compiled: (result.code.match(/\b_c\(\d+\)/g) ?? []).length,
    diagnostics: result.errors.map((error) => `${error.severity}: ${error.message}`),
  });
}
const compiled = report.reduce((sum, entry) => sum + entry.compiled, 0);
const problems = report.filter((entry) => entry.fatal || entry.diagnostics.length > 0);
process.stdout.write(
  JSON.stringify({ files: report.length, memoizedFunctions: compiled, problems }, null, 2) + "\n",
);
if (problems.length > 0 || compiled === 0) process.exitCode = 1;
