import { describe, expect, it } from "vite-plus/test";
import { parseWorkspaceSnapshotV2 } from "../domain/schema";
import { bench, formatBenchTable, type BenchStats } from "./bench";
import { createSeedSnapshot } from "./fixture";

// P5: benchmark only. Persistence stays synchronous (revisit with the IndexedDB migration).
// localStorage here is jsdom's, which is slower than a browser's: treat numbers as relative.
const TASK_COUNTS = [1000, 5000] as const;
const STORAGE_KEY = "perf.persistence.bench";

describe("persistence cost (P5, report only)", () => {
  it("measures stringify, setItem, parse and schema validation at 1k and 5k tasks", () => {
    const rows: { label: string; stats: BenchStats }[] = [];
    const payloadSizes: string[] = [];

    for (const taskCount of TASK_COUNTS) {
      const snapshot = createSeedSnapshot({ taskCount });
      const serialized = JSON.stringify(snapshot);
      const parsedJson: unknown = JSON.parse(serialized);
      // jsdom skips the write when the value is unchanged, so alternate the payload.
      let flip = 0;
      const nextVariant = (): string => ((flip += 1) % 2 === 0 ? serialized : `${serialized} `);
      let revision = 0;
      payloadSizes.push(`${taskCount} tasks → ${(serialized.length / 1024).toFixed(0)} KiB`);

      rows.push(
        { label: `${taskCount}: JSON.stringify`, stats: bench(() => JSON.stringify(snapshot)) },
        {
          label: `${taskCount}: localStorage.setItem (pre-serialized, value changes)`,
          stats: bench(() => localStorage.setItem(STORAGE_KEY, nextVariant())),
        },
        {
          label: `${taskCount}: save = stringify + setItem`,
          stats: bench(() => {
            revision += 1;
            localStorage.setItem(
              STORAGE_KEY,
              JSON.stringify({ ...snapshot, updatedAt: snapshot.updatedAt + revision }),
            );
          }),
        },
        { label: `${taskCount}: JSON.parse`, stats: bench(() => JSON.parse(serialized)) },
        {
          label: `${taskCount}: parseWorkspaceSnapshotV2`,
          stats: bench(() => parseWorkspaceSnapshotV2(parsedJson)),
        },
        {
          label: `${taskCount}: load = JSON.parse + parseWorkspaceSnapshotV2`,
          stats: bench(() => parseWorkspaceSnapshotV2(JSON.parse(serialized))),
        },
      );
    }

    expect(rows).toHaveLength(TASK_COUNTS.length * 6);
    localStorage.removeItem(STORAGE_KEY);
    console.warn(`\nPayload: ${payloadSizes.join("; ")}\n${formatBenchTable(rows)}\n`);
  }, 120_000);
});
