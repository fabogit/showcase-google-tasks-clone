import { describe, expect, it } from "vite-plus/test";
import { calendarDate, formatDueDateLabel, type CalendarDate } from "../domain/calendarDate";
import type { TaskEntity } from "../domain/types";
import { selectListTaskGroups, selectSidebarCounts, selectStarredTasks } from "../domain/selectors";
import { createStableListGroupsSelector } from "../domain/stableListGroups";
import { bench, formatBenchTable, type BenchStats } from "./bench";
import { createSeedSnapshot } from "./fixture";

// Report-only micro-benchmarks for the CPU-side items (P2 sidebar counters, P3 date formatter,
// P6a title sort). No time assertions.
const TASK_COUNTS = [1000, 5000] as const;
const FIXED_TODAY: CalendarDate = calendarDate("2026-11-15");

// Baseline for P2: the per-list scan the sidebar used before `selectSidebarCounts` (one full
// pass over `tasks` per list). Kept here only so the benchmark can still show the before/after.
function countActiveInList(tasks: readonly TaskEntity[], listId: string): number {
  let count = 0;
  for (const task of tasks) {
    if (task.listId === listId && !task.isCompleted) {
      count += 1;
    }
  }
  return count;
}

describe("selector / formatter cost (P2, P3, P6a, P7, report only)", () => {
  it("measures sidebar counters, due-date labels and title sort at 1k and 5k tasks", () => {
    const rows: { label: string; stats: BenchStats }[] = [];

    for (const taskCount of TASK_COUNTS) {
      const snapshot = createSeedSnapshot({ taskCount });
      const { lists, tasks } = snapshot;

      rows.push({
        label: `${taskCount}: sidebar counters (lists × per-list scan + starred sort)`,
        stats: bench(() => {
          let total = selectStarredTasks(tasks).length;
          for (const list of lists) {
            total += countActiveInList(tasks, list.id);
          }
          return total;
        }),
      });

      rows.push({
        label: `${taskCount}: sidebar counters, single pass (selectSidebarCounts)`,
        stats: bench(() => selectSidebarCounts(tasks)),
      });

      const dueDates = tasks.flatMap((task) => (task.dueDate ? [task.dueDate] : []));
      rows.push({
        label: `${taskCount}: formatDueDateLabel × ${dueDates.length} dates`,
        stats: bench(() => {
          for (const dueDate of dueDates) {
            formatDueDateLabel(dueDate, FIXED_TODAY);
          }
        }),
      });

      const singleList = createSeedSnapshot({ taskCount, listCount: 1 });
      const titleSortedList = { ...singleList.lists[0], sortMode: "title" as const };
      rows.push({
        label: `${taskCount}: selectListTaskGroups, one list, sortMode=title`,
        stats: bench(() => selectListTaskGroups(singleList.tasks, titleSortedList)),
      });

      // Same tasks every call: measures the structural-sharing pass on top of the selector.
      const selectStable = createStableListGroupsSelector();
      selectStable(singleList.tasks, titleSortedList);
      rows.push({
        label: `${taskCount}: stable selector (P7), one list, sortMode=title, nothing changed`,
        stats: bench(() => selectStable(singleList.tasks, titleSortedList)),
      });
    }

    expect(rows).toHaveLength(TASK_COUNTS.length * 5);
    console.warn(`\n${formatBenchTable(rows)}\n`);
  }, 120_000);
});
