import { describe, expect, it } from "vite-plus/test";
import { parseWorkspaceSnapshotV2 } from "../domain/schema";
import type { TaskEntity, WorkspaceSnapshotV2 } from "../domain/types";
import { mergeWorkspaces } from "../domain/workspaceMerge";
import {
  LocalStorageTaskRepository,
  WORKSPACE_V2_STORAGE_KEY,
} from "../storage/LocalStorageTaskRepository";
import { bench, benchAsync, formatBenchTable, type BenchStats } from "./bench";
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

// #8: save() now re-reads the store and, when another tab wrote since, merges before writing.
// Report only, like the rest of this file.
describe("save with read-merge-write (#8, report only)", () => {
  const TASKS = 1000;
  const EDITS_PER_SIDE = 10;

  /** Renames `count` tasks starting at `from`, so two sides touch different tasks. */
  function editTasks(
    snapshot: WorkspaceSnapshotV2,
    from: number,
    count: number,
    revision: number,
  ): WorkspaceSnapshotV2 {
    const touched = new Set(snapshot.tasks.slice(from, from + count).map((task) => task.id));
    const tasks: TaskEntity[] = snapshot.tasks.map((task) =>
      touched.has(task.id)
        ? { ...task, title: `Edited ${revision}`, updatedAt: snapshot.updatedAt + revision }
        : task,
    );
    return { ...snapshot, tasks, updatedAt: snapshot.updatedAt + revision };
  }

  it("measures the fast path, a real merge and mergeWorkspaces alone at 1000 tasks", async () => {
    const seed = createSeedSnapshot({ taskCount: TASKS });
    const rows: { label: string; stats: BenchStats }[] = [];
    const seedText = JSON.stringify(seed);

    const freshRepository = async () => {
      localStorage.setItem(WORKSPACE_V2_STORAGE_KEY, seedText);
      const repository = new LocalStorageTaskRepository({ storage: localStorage });
      await repository.load();
      return repository;
    };

    // Fast path: the store still holds what this tab wrote last. Stringify + setItem only.
    {
      const repository = await freshRepository();
      let current = seed;
      let revision = 0;
      rows.push({
        label: `${TASKS}: save, fast path (store unchanged, 10 tasks edited)`,
        stats: await benchAsync(async () => {
          revision += 1;
          current = editTasks(current, 0, EDITS_PER_SIDE, revision);
          const result = await repository.save(current);
          current = result.snapshot;
        }),
      });
    }

    // Real merge: another tab wrote 10 other tasks before each save, so save parses the stored
    // text, validates it, merges, serializes and writes.
    {
      const repository = await freshRepository();
      let current = seed;
      let revision = 0;
      let nextLocal = current;
      rows.push({
        label: `${TASKS}: save, real merge (10 edits here + 10 edits from another tab)`,
        stats: await benchAsync(
          async () => {
            const result = await repository.save(nextLocal);
            current = result.snapshot;
          },
          {
            before: () => {
              revision += 1;
              const otherTab = editTasks(current, 500, EDITS_PER_SIDE, revision);
              localStorage.setItem(WORKSPACE_V2_STORAGE_KEY, JSON.stringify(otherTab));
              nextLocal = editTasks(current, 0, EDITS_PER_SIDE, revision);
            },
          },
        ),
      });
    }

    // The merge on its own: it also runs on every remote event (and in the hook's rebase).
    const local = editTasks(seed, 0, EDITS_PER_SIDE, 1);
    const remote = editTasks(seed, 500, EDITS_PER_SIDE, 2);
    rows.push({
      label: `${TASKS}: mergeWorkspaces alone (10 edits per side)`,
      stats: bench(() => mergeWorkspaces(seed, local, remote)),
    });
    // The shortcut an idle tab takes when it adopts a remote write. The local copy is distinct
    // from the base (as after a real load), so the cost shown includes the structural comparison.
    const idleLocal = parseWorkspaceSnapshotV2(JSON.parse(seedText));
    if (idleLocal === null) {
      throw new Error("The seed workspace must be valid.");
    }
    rows.push({
      label: `${TASKS}: mergeWorkspaces, idle local tab (adopts remote)`,
      stats: bench(() => mergeWorkspaces(seed, idleLocal, remote)),
    });

    expect(mergeWorkspaces(seed, local, remote).snapshot.tasks).toHaveLength(TASKS);
    localStorage.removeItem(WORKSPACE_V2_STORAGE_KEY);
    console.warn(`\nread-merge-write at ${TASKS} tasks\n${formatBenchTable(rows)}\n`);
  }, 120_000);
});
