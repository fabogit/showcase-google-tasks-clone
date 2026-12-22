import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_PRUNING_POLICY,
  MS_PER_DAY,
  isPruningPolicy,
  selectPrunableCompletedTasks,
} from "./pruning";
import type { TaskEntity } from "./types";

function makeTask(overrides?: Partial<TaskEntity>): TaskEntity {
  return {
    id: "task-1",
    listId: "list-1",
    parentId: null,
    title: "Task",
    notes: "",
    dueDate: null,
    isCompleted: true,
    isStarred: false,
    position: 0,
    createdAt: 1000,
    updatedAt: 2000,
    completedAt: 2000,
    ...overrides,
  };
}

describe("pruning", () => {
  describe("isPruningPolicy", () => {
    it("accepts valid policy modes", () => {
      expect(isPruningPolicy({ mode: "off" })).toBe(true);
      expect(isPruningPolicy({ mode: "olderThanDays", days: 1 })).toBe(true);
      expect(isPruningPolicy({ mode: "olderThanDays", days: 365 })).toBe(true);
      expect(isPruningPolicy({ mode: "keepLatest", maxCompletedGroups: 0 })).toBe(true);
      expect(isPruningPolicy({ mode: "keepLatest", maxCompletedGroups: 50 })).toBe(true);
    });

    it("rejects invalid, non-safe-integer, or malformed policies", () => {
      const invalidValues: unknown[] = [
        null,
        undefined,
        "off",
        42,
        {},
        { mode: "unknown" },
        { mode: "olderThanDays" },
        { mode: "olderThanDays", days: 0 },
        { mode: "olderThanDays", days: -7 },
        { mode: "olderThanDays", days: 7.5 },
        { mode: "olderThanDays", days: Number.NaN },
        { mode: "olderThanDays", days: Number.POSITIVE_INFINITY },
        { mode: "olderThanDays", days: 1e25 },
        { mode: "olderThanDays", days: "7" },
        { mode: "keepLatest" },
        { mode: "keepLatest", maxCompletedGroups: -1 },
        { mode: "keepLatest", maxCompletedGroups: 10.2 },
        { mode: "keepLatest", maxCompletedGroups: Number.NaN },
        { mode: "keepLatest", maxCompletedGroups: 1e25 },
        { mode: "keepLatest", maxCompletedGroups: "20" },
      ];
      for (const value of invalidValues) {
        expect(isPruningPolicy(value)).toBe(false);
      }
    });
  });

  describe("selectPrunableCompletedTasks", () => {
    const now = 100 * MS_PER_DAY;

    it("returns empty eligible list when mode is off while still reporting protectedSubtaskCount", () => {
      const tasks = [
        makeTask({ id: "active-parent", isCompleted: false, completedAt: null }),
        makeTask({ id: "done-sub", parentId: "active-parent", completedAt: 1000 }),
        makeTask({ id: "done-root", completedAt: 1000 }),
      ];

      expect(selectPrunableCompletedTasks(tasks, DEFAULT_PRUNING_POLICY, now)).toEqual({
        eligibleTaskIds: [],
        eligibleGroupCount: 0,
        eligibleTaskCount: 0,
        protectedSubtaskCount: 1,
      });
    });

    it("evaluates olderThanDays with strict < cutoff and falls back to updatedAt when completedAt is null", () => {
      const cutoff = now - 30 * MS_PER_DAY;
      const tasks = [
        makeTask({ id: "exact-cutoff", completedAt: cutoff }),
        makeTask({ id: "one-ms-older", completedAt: cutoff - 1 }),
        makeTask({ id: "fallback-old", completedAt: null, updatedAt: cutoff - 10 }),
        makeTask({ id: "fallback-new", completedAt: null, updatedAt: cutoff }),
        makeTask({ id: "active", isCompleted: false, completedAt: null, updatedAt: 1 }),
      ];

      const preview = selectPrunableCompletedTasks(tasks, { mode: "olderThanDays", days: 30 }, now);
      expect(preview).toEqual({
        eligibleTaskIds: ["one-ms-older", "fallback-old"],
        eligibleGroupCount: 2,
        eligibleTaskCount: 2,
        protectedSubtaskCount: 0,
      });
    });

    it("returns no eligible tasks when now is non-finite in olderThanDays mode", () => {
      const tasks = [makeTask({ id: "old", completedAt: 1000 })];
      expect(
        selectPrunableCompletedTasks(tasks, { mode: "olderThanDays", days: 1 }, Number.NaN),
      ).toEqual({
        eligibleTaskIds: [],
        eligibleGroupCount: 0,
        eligibleTaskCount: 0,
        protectedSubtaskCount: 0,
      });
      expect(
        selectPrunableCompletedTasks(
          tasks,
          { mode: "olderThanDays", days: 1 },
          Number.POSITIVE_INFINITY,
        ),
      ).toEqual({
        eligibleTaskIds: [],
        eligibleGroupCount: 0,
        eligibleTaskCount: 0,
        protectedSubtaskCount: 0,
      });
    });

    it("evaluates completed parent + completed subtasks atomically using max(completedAt)", () => {
      const cutoff = now - 30 * MS_PER_DAY;
      const tasks = [
        makeTask({ id: "p-kept", completedAt: cutoff - 5000 }),
        makeTask({ id: "c-kept", parentId: "p-kept", completedAt: cutoff + 1 }),
        makeTask({ id: "p-pruned", completedAt: cutoff - 5000 }),
        makeTask({ id: "c-pruned", parentId: "p-pruned", completedAt: cutoff - 1000 }),
      ];

      const preview = selectPrunableCompletedTasks(tasks, { mode: "olderThanDays", days: 30 }, now);
      expect(preview).toEqual({
        eligibleTaskIds: ["p-pruned", "c-pruned"],
        eligibleGroupCount: 1,
        eligibleTaskCount: 2,
        protectedSubtaskCount: 0,
      });
    });

    it("keeps latest N completed groups workspace-wide with deterministic tie-breaking", () => {
      const tasks = [
        makeTask({ id: "g-a", listId: "list-1", completedAt: 5000, updatedAt: 5000 }),
        makeTask({ id: "g-c", listId: "list-2", completedAt: 5000, updatedAt: 5000 }),
        makeTask({ id: "g-b", listId: "list-1", completedAt: 5000, updatedAt: 6000 }),
        makeTask({ id: "g-old", listId: "list-2", completedAt: 4000, updatedAt: 9000 }),
        makeTask({ id: "g-old-sub", listId: "list-2", parentId: "g-old", completedAt: 4000 }),
      ];

      // Newest-first order: g-b (updatedAt 6000), g-c (id > g-a), g-a, g-old (+ g-old-sub)
      const keepTwo = selectPrunableCompletedTasks(
        tasks,
        { mode: "keepLatest", maxCompletedGroups: 2 },
        now,
      );
      expect(keepTwo).toEqual({
        eligibleTaskIds: ["g-a", "g-old", "g-old-sub"],
        eligibleGroupCount: 2,
        eligibleTaskCount: 3,
        protectedSubtaskCount: 0,
      });

      const keepZero = selectPrunableCompletedTasks(
        tasks,
        { mode: "keepLatest", maxCompletedGroups: 0 },
        now,
      );
      expect(keepZero.eligibleGroupCount).toBe(4);
      expect(keepZero.eligibleTaskCount).toBe(5);
    });

    it("protects completed subtasks of active parents, orphans, and malformed completed roots with active children", () => {
      const tasks = [
        makeTask({ id: "active-parent", isCompleted: false, completedAt: null }),
        makeTask({ id: "done-under-active", parentId: "active-parent", completedAt: 100 }),
        makeTask({ id: "done-orphan", parentId: "missing-parent", completedAt: 100 }),
        makeTask({ id: "malformed-parent", isCompleted: true, completedAt: 100 }),
        makeTask({
          id: "active-under-malformed",
          parentId: "malformed-parent",
          isCompleted: false,
          completedAt: null,
        }),
        makeTask({ id: "done-under-malformed", parentId: "malformed-parent", completedAt: 100 }),
        makeTask({ id: "prunable-root", isCompleted: true, completedAt: 100 }),
      ];

      const preview = selectPrunableCompletedTasks(
        tasks,
        { mode: "keepLatest", maxCompletedGroups: 0 },
        now,
      );
      expect(preview).toEqual({
        eligibleTaskIds: ["prunable-root"],
        eligibleGroupCount: 1,
        eligibleTaskCount: 1,
        protectedSubtaskCount: 3,
      });
    });
  });
});
