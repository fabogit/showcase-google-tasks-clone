import { describe, expect, it } from "vite-plus/test";
import { workspaceReducer, type WorkspaceAction } from "../domain/workspaceReducer";
import type { WorkspaceState } from "../domain/types";
import { bench, formatBenchTable, type BenchStats } from "./bench";
import { createSeedSnapshot } from "./fixture";

// Report-only micro-benchmark for the structural reducer actions (P4: position renumbering is
// scoped to the affected sibling groups). No time assertions: the reducer is pure, so each case
// replays the same transition from the same base state.
const TASK_COUNTS = [1000, 5000] as const;
const NOW = Date.UTC(2026, 10, 15);

describe("structural reducer cost (P4, report only)", () => {
  it("measures add/delete/move/indent/outdent/reorder at 1k and 5k tasks", () => {
    const rows: { label: string; stats: BenchStats }[] = [];

    for (const taskCount of TASK_COUNTS) {
      const snapshot = createSeedSnapshot({ taskCount });
      const state: WorkspaceState = { snapshot, undoEntry: null };
      const [sourceList, targetList] = snapshot.lists;
      const { tasks } = snapshot;

      const rootIds = new Set(tasks.filter((t) => t.parentId === null).map((t) => t.id));
      const parentsWithSubtasks = new Set(
        tasks.flatMap((t) => (t.parentId === null ? [] : [t.parentId])),
      );
      const sourceRoots = tasks.filter(
        (t) => t.listId === sourceList.id && t.parentId === null && !t.isCompleted,
      );
      const leafRoots = sourceRoots.filter((t) => !parentsWithSubtasks.has(t.id));
      const subtask = tasks.find((t) => t.listId === sourceList.id && t.parentId !== null);
      if (leafRoots.length < 2 || !subtask || sourceRoots.length < 2) {
        throw new Error("fixture does not offer the expected task shapes");
      }
      expect(rootIds.has(leafRoots[0].id)).toBe(true);

      const orderedRootIds = sourceRoots.map((t) => t.id);
      [orderedRootIds[0], orderedRootIds[1]] = [orderedRootIds[1], orderedRootIds[0]];

      const cases: [string, WorkspaceAction][] = [
        [
          "add root task",
          { type: "ADD_TASK", id: "bench-new", listId: sourceList.id, title: "New", now: NOW },
        ],
        [
          "delete root task",
          { type: "DELETE_TASK", taskId: sourceRoots[0].id, now: NOW, undoId: "u" },
        ],
        [
          "move to other list",
          {
            type: "MOVE_TASK_TO_LIST",
            taskId: leafRoots[0].id,
            targetListId: targetList.id,
            now: NOW,
            undoId: "u",
          },
        ],
        [
          "indent",
          {
            type: "INDENT_TASK",
            taskId: leafRoots[0].id,
            targetParentId: leafRoots[1].id,
            now: NOW,
            undoId: "u",
          },
        ],
        ["outdent", { type: "OUTDENT_TASK", taskId: subtask.id, now: NOW, undoId: "u" }],
        [
          "reorder roots (swap first two)",
          {
            type: "REORDER_TASKS",
            listId: sourceList.id,
            parentId: null,
            orderedTaskIds: orderedRootIds,
            now: NOW,
            undoId: "u",
          },
        ],
      ];

      for (const [label, action] of cases) {
        const next = workspaceReducer(state, action);
        expect(next).not.toBe(state);
        rows.push({
          label: `${taskCount}: ${label}`,
          stats: bench(() => workspaceReducer(state, action), 50, 10),
        });
      }
    }

    console.warn(`\n${formatBenchTable(rows)}\n`);
  });
});
