import { describe, expect, it } from "vite-plus/test";
import { selectListTaskGroups } from "./selectors";
import { createStableListGroupsSelector } from "./stableListGroups";
import type { TaskEntity, TaskListEntity } from "./types";

const LIST: TaskListEntity = {
  id: "l1",
  title: "List",
  sortMode: "manual",
  createdAt: 1,
  updatedAt: 1,
};

function task(id: string, overrides: Partial<TaskEntity> = {}): TaskEntity {
  return {
    id,
    listId: "l1",
    parentId: null,
    title: `Task ${id}`,
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: false,
    position: Number(id.replace(/\D/g, "")),
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

const A = task("a1");
const A_SUB = task("a2", { parentId: "a1" });
const B = task("b3");
const C = task("c4");
const DONE = task("d5", { isCompleted: true, completedAt: 5 });
const TASKS: readonly TaskEntity[] = [A, A_SUB, B, C, DONE];

describe("createStableListGroupsSelector", () => {
  it("always returns a value deeply equal to selectListTaskGroups", () => {
    const select = createStableListGroupsSelector();
    const changed = [A, A_SUB, { ...B, isStarred: true }, C, DONE];
    for (const tasks of [TASKS, changed, TASKS, changed.slice(0, 3)]) {
      expect(select(tasks, LIST)).toEqual(selectListTaskGroups(tasks, LIST));
    }
    expect(select(TASKS, LIST, "task c")).toEqual(selectListTaskGroups(TASKS, LIST, "task c"));
  });

  it("returns the very same result when the inputs did not change structurally", () => {
    const select = createStableListGroupsSelector();
    const first = select(TASKS, LIST);
    expect(select([...TASKS], LIST)).toBe(first);
  });

  it("reuses unchanged items and replaces only the item whose task changed", () => {
    const select = createStableListGroupsSelector();
    const first = select(TASKS, LIST);
    const starredB = { ...B, isStarred: true };
    const second = select([A, A_SUB, starredB, C, DONE], LIST);

    expect(second).not.toBe(first);
    expect(second.activeItems).not.toBe(first.activeItems);
    const [firstA, firstB, firstC] = first.activeItems;
    const [secondA, secondB, secondC] = second.activeItems;
    expect(secondA).toBe(firstA);
    expect(secondC).toBe(firstC);
    expect(secondB).not.toBe(firstB);
    expect(secondB.task).toBe(starredB);
    expect(second.completedItems).toBe(first.completedItems);
    expect(second.completedTasks).toBe(first.completedTasks);
  });

  it("replaces a root item when only one of its subtasks changed", () => {
    const select = createStableListGroupsSelector();
    const first = select(TASKS, LIST);
    const editedSub = { ...A_SUB, title: "edited" };
    const second = select([A, editedSub, B, C, DONE], LIST);

    expect(second.activeItems[0]).not.toBe(first.activeItems[0]);
    expect(second.activeItems[0].subtasks).toEqual([editedSub]);
    expect(second.activeItems[1]).toBe(first.activeItems[1]);
  });

  it("replaces a root item when its total subtask count changed but its visible subtasks did not", () => {
    const select = createStableListGroupsSelector();
    const first = select(TASKS, LIST, "task a1");
    const hiddenSub = task("a6", { parentId: "a1", title: "zzz" });
    const second = select([...TASKS, hiddenSub], LIST, "task a1");

    expect(first.activeItems[0].totalSubtaskCount).toBe(1);
    expect(second.activeItems[0].totalSubtaskCount).toBe(2);
    expect(second.activeItems[0]).not.toBe(first.activeItems[0]);
  });

  it("keeps reusing items when the order changes, and returns nothing for another list", () => {
    const select = createStableListGroupsSelector();
    const first = select(TASKS, LIST);
    const reordered = select([A, A_SUB, task("b3", { position: -1 }), C, DONE], LIST);
    expect(reordered.activeItems.map((item) => item.task.id)).toEqual(["b3", "a1", "c4"]);
    expect(reordered.activeItems[1]).toBe(first.activeItems[0]);
    expect(select(TASKS, { ...LIST, id: "other" }).activeItems).toEqual([]);
  });
});
