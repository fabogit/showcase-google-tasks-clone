import { describe, expect, it } from "vite-plus/test";
import {
  selectGlobalSearchResults,
  selectListTaskGroups,
  selectSidebarCounts,
  selectStarredTasks,
} from "./selectors";
import { calendarDate } from "./calendarDate";
import type { TaskEntity, TaskListEntity } from "./types";

const LIST_1: TaskListEntity = {
  id: "l1",
  title: "Personal",
  sortMode: "manual",
  createdAt: 1,
  updatedAt: 1,
};

const LIST_2: TaskListEntity = {
  id: "l2",
  title: "Work",
  sortMode: "dueDate",
  createdAt: 1,
  updatedAt: 1,
};

const SAMPLE_TASKS: readonly TaskEntity[] = [
  {
    id: "t1",
    listId: "l1",
    parentId: null,
    title: "Zebra task",
    notes: "buy apples",
    dueDate: calendarDate("2026-11-29"),
    isCompleted: false,
    isStarred: true,
    position: 0,
    createdAt: 10,
    updatedAt: 10,
    completedAt: null,
  },
  {
    id: "t1-sub",
    listId: "l1",
    parentId: "t1",
    title: "Subtask beta",
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: false,
    position: 0,
    createdAt: 11,
    updatedAt: 11,
    completedAt: null,
  },
  {
    id: "t2",
    listId: "l1",
    parentId: null,
    title: "Alpha task",
    notes: "",
    dueDate: calendarDate("2026-11-27"),
    isCompleted: false,
    isStarred: false,
    position: 1,
    createdAt: 12,
    updatedAt: 12,
    completedAt: null,
  },
  {
    id: "t3",
    listId: "l1",
    parentId: null,
    title: "Done task",
    notes: "",
    dueDate: null,
    isCompleted: true,
    isStarred: true,
    position: 2,
    createdAt: 13,
    updatedAt: 13,
    completedAt: 50,
  },
  {
    id: "w1",
    listId: "l2",
    parentId: null,
    title: "No date work",
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: true,
    position: 0,
    createdAt: 14,
    updatedAt: 20,
    completedAt: null,
  },
  {
    id: "w2",
    listId: "l2",
    parentId: null,
    title: "Urgent work",
    notes: "apples invoice",
    dueDate: calendarDate("2026-11-26"),
    isCompleted: false,
    isStarred: true,
    position: 1,
    createdAt: 15,
    updatedAt: 25,
    completedAt: null,
  },
];

describe("selectors", () => {
  it("counts active tasks per list excluding completed tasks", () => {
    const { activeByListId } = selectSidebarCounts(SAMPLE_TASKS);
    expect(activeByListId.get("l1")).toBe(3);
    expect(activeByListId.get("l2")).toBe(2);
  });

  it("selects active starred tasks sorted by dueDate then updatedAt", () => {
    const starred = selectStarredTasks(SAMPLE_TASKS);
    expect(starred.map((t) => t.id)).toEqual(["w2", "t1", "w1"]);
  });

  it("groups and sorts list tasks by manual, dueDate, and title modes", () => {
    const manual = selectListTaskGroups(SAMPLE_TASKS, LIST_1);
    expect(manual.activeItems.map((i) => i.task.id)).toEqual(["t1", "t2"]);
    expect(manual.activeItems[0].subtasks.map((s) => s.id)).toEqual(["t1-sub"]);
    expect(manual.completedTasks.map((t) => t.id)).toEqual(["t3"]);
    expect(manual.activeCount).toBe(3);
    expect(manual.completedCount).toBe(1);

    const byDueDate = selectListTaskGroups(SAMPLE_TASKS, {
      ...LIST_1,
      sortMode: "dueDate",
    });
    expect(byDueDate.activeItems.map((i) => i.task.id)).toEqual(["t2", "t1"]);

    const byTitle = selectListTaskGroups(SAMPLE_TASKS, {
      ...LIST_1,
      sortMode: "title",
    });
    expect(byTitle.activeItems.map((i) => i.task.id)).toEqual(["t2", "t1"]);

    const workByDue = selectListTaskGroups(SAMPLE_TASKS, LIST_2);
    expect(workByDue.activeItems.map((i) => i.task.id)).toEqual(["w2", "w1"]);
  });

  it("filters list tasks preserving parent context for matching subtasks", () => {
    const subMatch = selectListTaskGroups(SAMPLE_TASKS, LIST_1, "beta");
    expect(subMatch.activeItems).toHaveLength(1);
    expect(subMatch.activeItems[0].task.id).toBe("t1");
    expect(subMatch.activeItems[0].subtasks.map((s) => s.id)).toEqual(["t1-sub"]);
  });

  it("searches globally across all lists with list titles", () => {
    const results = selectGlobalSearchResults(SAMPLE_TASKS, [LIST_1, LIST_2], "APPLES");
    expect(results).toEqual([
      { task: SAMPLE_TASKS[5], listTitle: "Work" },
      { task: SAMPLE_TASKS[0], listTitle: "Personal" },
    ]);
    expect(selectGlobalSearchResults(SAMPLE_TASKS, [LIST_1], "   ")).toEqual([]);
  });

  it("preserves completed hierarchy and annotates completed subtasks of active parents", () => {
    const completedTreeTasks: readonly TaskEntity[] = [
      {
        id: "cp-root",
        listId: "l1",
        parentId: null,
        title: "Completed parent",
        notes: "",
        dueDate: null,
        isCompleted: true,
        isStarred: false,
        position: 0,
        createdAt: 1,
        updatedAt: 100,
        completedAt: 100,
      },
      {
        id: "cp-sub-2",
        listId: "l1",
        parentId: "cp-root",
        title: "Completed child second",
        notes: "",
        dueDate: null,
        isCompleted: true,
        isStarred: false,
        position: 1,
        createdAt: 2,
        updatedAt: 100,
        completedAt: 100,
      },
      {
        id: "cp-sub-1",
        listId: "l1",
        parentId: "cp-root",
        title: "Completed child first",
        notes: "",
        dueDate: null,
        isCompleted: true,
        isStarred: false,
        position: 0,
        createdAt: 3,
        updatedAt: 100,
        completedAt: 100,
      },
      {
        id: "active-parent",
        listId: "l1",
        parentId: null,
        title: "Open parent",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 1,
        createdAt: 4,
        updatedAt: 50,
        completedAt: null,
      },
      {
        id: "done-under-active",
        listId: "l1",
        parentId: "active-parent",
        title: "Finished step",
        notes: "",
        dueDate: null,
        isCompleted: true,
        isStarred: false,
        position: 0,
        createdAt: 5,
        updatedAt: 120,
        completedAt: 120,
      },
    ];

    const groups = selectListTaskGroups(completedTreeTasks, LIST_1);
    expect(groups.completedCount).toBe(4);
    expect(groups.completedItems).toHaveLength(2);
    expect(groups.completedItems[0]).toMatchObject({
      task: { id: "done-under-active" },
      subtasks: [],
      activeParentTitle: "Open parent",
    });
    expect(groups.completedItems[1].task.id).toBe("cp-root");
    expect(groups.completedItems[1].subtasks.map((s) => s.id)).toEqual(["cp-sub-1", "cp-sub-2"]);

    const filtered = selectListTaskGroups(completedTreeTasks, LIST_1, "first");
    expect(filtered.completedItems).toHaveLength(1);
    expect(filtered.completedItems[0].task.id).toBe("cp-root");
    expect(filtered.completedItems[0].subtasks.map((s) => s.id)).toEqual(["cp-sub-1"]);
  });

  it("exposes the total subtask count including completed and search-filtered subtasks", () => {
    const base = {
      listId: "l1",
      notes: "",
      dueDate: null,
      isStarred: false,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    } as const;
    const tasks: TaskEntity[] = [
      { ...base, id: "p", parentId: null, title: "Parent", isCompleted: false, completedAt: null },
      { ...base, id: "a", parentId: "p", title: "Active", isCompleted: false, completedAt: null },
      { ...base, id: "d", parentId: "p", title: "Done", isCompleted: true, completedAt: 5 },
      {
        ...base,
        id: "q",
        parentId: null,
        title: "Childless",
        isCompleted: false,
        completedAt: null,
      },
    ];

    const all = selectListTaskGroups(tasks, LIST_1);
    const parent = all.activeItems.find((item) => item.task.id === "p");
    expect(parent?.subtasks.map((s) => s.id)).toEqual(["a"]);
    expect(parent?.totalSubtaskCount).toBe(2);
    expect(all.activeItems.find((item) => item.task.id === "q")?.totalSubtaskCount).toBe(0);

    // Searching narrows the visible subtasks but not the count used by the indent guard.
    const filtered = selectListTaskGroups(tasks, LIST_1, "active");
    expect(filtered.activeItems).toHaveLength(1);
    expect(filtered.activeItems[0].subtasks.map((s) => s.id)).toEqual(["a"]);
    expect(filtered.activeItems[0].totalSubtaskCount).toBe(2);
  });

  describe("selectSidebarCounts", () => {
    it("matches a naive per-list active count and the starred selector", () => {
      const counts = selectSidebarCounts(SAMPLE_TASKS);

      expect(counts.starred).toBe(selectStarredTasks(SAMPLE_TASKS).length);
      for (const list of [LIST_1, LIST_2]) {
        const naive = SAMPLE_TASKS.filter(
          (task) => task.listId === list.id && !task.isCompleted,
        ).length;
        expect(counts.activeByListId.get(list.id) ?? 0).toBe(naive);
      }
    });

    it("ignores completed tasks, including completed starred ones", () => {
      const tasks: readonly TaskEntity[] = [
        { ...SAMPLE_TASKS[0], id: "a", isCompleted: true, isStarred: true, completedAt: 5 },
        { ...SAMPLE_TASKS[0], id: "b", isCompleted: false, isStarred: true },
        { ...SAMPLE_TASKS[0], id: "c", isCompleted: false, isStarred: false },
      ];

      const counts = selectSidebarCounts(tasks);

      expect(counts.starred).toBe(1);
      expect(counts.activeByListId.get(LIST_1.id)).toBe(2);
    });

    it("returns zero starred and an empty map for no tasks", () => {
      const counts = selectSidebarCounts([]);

      expect(counts.starred).toBe(0);
      expect(counts.activeByListId.size).toBe(0);
    });
  });
});
