import { describe, expect, it } from "vite-plus/test";
import { createSeedSnapshot } from "./fixture";
import {
  createScenarioRunner,
  formatReport,
  type ScenarioName,
  type ScenarioResult,
} from "./harness";

const SCENARIOS: readonly ScenarioName[] = ["mount", "search-typing", "toggle-star", "switch-list"];

describe("render-count harness (1000 tasks / 10 lists)", () => {
  it("measures renders per component for the key interaction scenarios", async () => {
    const snapshot = createSeedSnapshot();
    const run = await createScenarioRunner(snapshot);

    const results: ScenarioResult[] = [];
    for (const scenario of SCENARIOS) {
      results.push(await run(scenario));
    }

    console.warn(`\n${formatReport(results)}\n`);

    for (const result of results) {
      expect(result.commitCount).toBeGreaterThan(0);
      expect(result.totalRenders["App"]).toBeGreaterThan(0);
    }
  }, 120_000);
});
