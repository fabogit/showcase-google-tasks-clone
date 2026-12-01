import { describe, expect, it } from "vite-plus/test";
import { createEmptyWorkspace } from "./schema";
import {
  createInitialWorkspaceState,
  workspaceReducer,
  type WorkspaceAction,
} from "./workspaceReducer";

function applyActions(
  actions: readonly WorkspaceAction[],
  initial = createInitialWorkspaceState(
    createEmptyWorkspace({ now: () => 100, createId: () => "list-1" }),
  ),
) {
  return actions.reduce(workspaceReducer, initial);
}

describe("workspaceReducer", () => {
  it("creates, renames, sorts, and guards deletion of the last list", () => {
    let state = applyActions([
      { type: "ADD_LIST", id: "list-2", title: "  Shopping  ", now: 101 },
      { type: "RENAME_LIST", listId: "list-2", title: "Groceries", now: 102 },
      {
        type: "SET_LIST_SORT_MODE",
        listId: "list-2",
        sortMode: "title",
        now: 103,
      },
      {
        type: "ADD_TASK",
        id: "t1",
        listId: "list-2",
        title: "Apples",
        now: 104,
      },
    ]);

    expect(state.snapshot.lists).toHaveLength(2);
    expect(state.snapshot.lists[1].title).toBe("Groceries");
    expect(state.snapshot.lists[1].sortMode).toBe("title");

    // Delete second list and its tasks, then undo atomically
    state = workspaceReducer(state, {
      type: "DELETE_LIST",
      listId: "list-2",
      now: 105,
      undoId: "undo-1",
    });
    expect(state.snapshot.lists).toHaveLength(1);
    expect(state.snapshot.tasks).toHaveLength(0);
    expect(state.undoEntry?.label).toBe('Deleted list "Groceries"');

    // Cannot delete last remaining list
    const unchanged = workspaceReducer(state, {
      type: "DELETE_LIST",
      listId: "list-1",
      now: 106,
      undoId: "undo-2",
    });
    expect(unchanged).toBe(state);
    expect(unchanged.snapshot.lists).toHaveLength(1);

    // Undo restores list and its task
    state = workspaceReducer(state, { type: "UNDO" });
    expect(state.snapshot.lists).toHaveLength(2);
    expect(state.snapshot.tasks).toHaveLength(1);
    expect(state.undoEntry).toBeNull();
  });

  it("clears the pending undo when a later action registers no undo of its own", () => {
    const base = applyActions([
      { type: "ADD_TASK", id: "a", listId: "list-1", title: "A", now: 10 },
      { type: "ADD_TASK", id: "b", listId: "list-1", title: "B", now: 11 },
    ]);

    // delete A -> star B -> Undo must not restore A while dropping B's star.
    const afterDelete = workspaceReducer(base, {
      type: "DELETE_TASK",
      taskId: "a",
      now: 20,
      undoId: "undo-a",
    });
    expect(afterDelete.undoEntry?.label).toBe("Task deleted");

    const afterStar = workspaceReducer(afterDelete, {
      type: "TOGGLE_TASK_STARRED",
      taskId: "b",
      now: 21,
    });
    expect(afterStar.undoEntry).toBeNull();

    const afterUndo = workspaceReducer(afterStar, { type: "UNDO" });
    expect(afterUndo).toBe(afterStar);
    expect(afterUndo.snapshot.tasks.find((task) => task.id === "b")?.isStarred).toBe(true);
    expect(afterUndo.snapshot.tasks.some((task) => task.id === "a")).toBe(false);
  });

  it("clears the pending undo on every mutating action without its own undo", () => {
    const seeded = applyActions([
      { type: "ADD_LIST", id: "list-2", title: "Other", now: 9 },
      { type: "ADD_TASK", id: "p", listId: "list-1", title: "P", now: 10 },
      { type: "ADD_TASK", id: "c", listId: "list-1", parentId: "p", title: "C", now: 11 },
      { type: "ADD_TASK", id: "x", listId: "list-1", title: "X", now: 12 },
      { type: "ADD_TASK", id: "y", listId: "list-1", title: "Y", now: 13 },
      { type: "ADD_TASK", id: "z", listId: "list-1", title: "Z", now: 14 },
      { type: "TOGGLE_TASK_COMPLETED", taskId: "z", now: 15, undoId: "complete-z" },
    ]);
    const pending = workspaceReducer(seeded, {
      type: "DELETE_TASK",
      taskId: "y",
      now: 20,
      undoId: "delete-y",
    });
    expect(pending.undoEntry?.id).toBe("delete-y");

    const mutations: readonly WorkspaceAction[] = [
      { type: "ADD_LIST", id: "list-3", title: "Third", now: 30 },
      { type: "RENAME_LIST", listId: "list-2", title: "Renamed", now: 30 },
      { type: "SET_LIST_SORT_MODE", listId: "list-1", sortMode: "title", now: 30 },
      { type: "ADD_TASK", id: "n", listId: "list-1", title: "N", now: 30 },
      { type: "UPDATE_TASK", taskId: "p", patch: { title: "P2" }, now: 30 },
      { type: "TOGGLE_TASK_STARRED", taskId: "p", now: 30 },
      { type: "TOGGLE_TASK_COMPLETED", taskId: "z", now: 30, undoId: "unused" }, // reopen
      { type: "MOVE_TASK_TO_LIST", taskId: "p", targetListId: "list-2", now: 30 },
      { type: "OUTDENT_TASK", taskId: "c", now: 30 },
      { type: "INDENT_TASK", taskId: "x", targetParentId: "p", now: 30 },
      {
        type: "REORDER_TASKS",
        listId: "list-1",
        parentId: null,
        orderedTaskIds: ["x", "p"],
        now: 30,
      },
    ];

    const outcomes = mutations.map((action) => {
      const next = workspaceReducer(pending, action);
      return {
        type: action.type,
        changedSnapshot: next.snapshot !== pending.snapshot,
        undoEntry: next.undoEntry,
      };
    });
    expect(outcomes).toEqual(
      mutations.map((action) => ({
        type: action.type,
        changedSnapshot: true,
        undoEntry: null,
      })),
    );
  });

  it("completes parent + subtasks together and reopens parent when uncompleting a subtask", () => {
    let state = applyActions([
      { type: "ADD_TASK", id: "p1", listId: "list-1", title: "Parent", now: 10 },
      {
        type: "ADD_TASK",
        id: "c1",
        listId: "list-1",
        parentId: "p1",
        title: "Child 1",
        now: 11,
      },
      {
        type: "ADD_TASK",
        id: "c2",
        listId: "list-1",
        parentId: "p1",
        title: "Child 2",
        now: 12,
      },
    ]);

    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "p1",
      now: 20,
      undoId: "u1",
    });

    expect(state.snapshot.tasks.every((t) => t.isCompleted)).toBe(true);
    expect(state.undoEntry?.label).toBe("Task completed");

    // Uncompleting child reopens both child and parent
    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "c1",
      now: 30,
      undoId: "u2",
    });
    const byId = new Map(state.snapshot.tasks.map((t) => [t.id, t]));
    expect(byId.get("c1")?.isCompleted).toBe(false);
    expect(byId.get("p1")?.isCompleted).toBe(false);
    expect(byId.get("c2")?.isCompleted).toBe(true);

    // Completing parent again completes the remaining active child (c1, now=40).
    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "p1",
      now: 40,
      undoId: "u3",
    });
    expect(state.snapshot.tasks.every((t) => t.isCompleted)).toBe(true);

    // Reopening the parent only reopens the subtask closed by this cascade (c1).
    // c2 was completed at now=20, i.e. before this cascade, so it stays completed.
    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "p1",
      now: 50,
      undoId: "u4",
    });
    const reopened = new Map(state.snapshot.tasks.map((t) => [t.id, t]));
    expect(reopened.get("p1")?.isCompleted).toBe(false);
    expect(reopened.get("c1")?.isCompleted).toBe(false);
    expect(reopened.get("c2")?.isCompleted).toBe(true);
  });

  it("reopening a parent keeps subtasks that were completed independently", () => {
    let state = applyActions([
      { type: "ADD_TASK", id: "p", listId: "list-1", title: "Parent", now: 10 },
      { type: "ADD_TASK", id: "done", listId: "list-1", parentId: "p", title: "Done", now: 11 },
      { type: "ADD_TASK", id: "open", listId: "list-1", parentId: "p", title: "Open", now: 12 },
    ]);

    // The user finishes one subtask on its own, then completes the parent.
    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "done",
      now: 20,
      undoId: "u1",
    });
    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "p",
      now: 30,
      undoId: "u2",
    });
    let byId = new Map(state.snapshot.tasks.map((t) => [t.id, t]));
    expect(byId.get("done")?.completedAt).toBe(20);
    expect(byId.get("open")?.completedAt).toBe(30); // closed by the cascade

    state = workspaceReducer(state, {
      type: "TOGGLE_TASK_COMPLETED",
      taskId: "p",
      now: 40,
      undoId: "u3",
    });
    byId = new Map(state.snapshot.tasks.map((t) => [t.id, t]));
    expect(byId.get("p")).toMatchObject({ isCompleted: false, completedAt: null });
    expect(byId.get("open")).toMatchObject({ isCompleted: false, completedAt: null });
    expect(byId.get("done")).toMatchObject({ isCompleted: true, completedAt: 20 });
  });

  it("deletes parent + subtasks atomically and supports undo + dismiss", () => {
    let state = applyActions([
      { type: "ADD_TASK", id: "p1", listId: "list-1", title: "Parent", now: 10 },
      {
        type: "ADD_TASK",
        id: "c1",
        listId: "list-1",
        parentId: "p1",
        title: "Child",
        now: 11,
      },
      {
        type: "ADD_TASK",
        id: "r2",
        listId: "list-1",
        title: "Other",
        now: 12,
      },
    ]);

    state = workspaceReducer(state, {
      type: "DELETE_TASK",
      taskId: "p1",
      now: 20,
      undoId: "undo-del",
    });

    expect(state.snapshot.tasks.map((t) => t.id)).toEqual(["r2"]);
    expect(state.undoEntry?.label).toBe("Task deleted");

    state = workspaceReducer(state, { type: "UNDO" });
    expect(state.snapshot.tasks.map((t) => t.id)).toEqual(["p1", "c1", "r2"]);

    // Verify DISMISS_UNDO clears active undo entry
    state = workspaceReducer(state, {
      type: "DELETE_TASK",
      taskId: "r2",
      now: 25,
      undoId: "undo-del-2",
    });
    state = workspaceReducer(state, { type: "DISMISS_UNDO" });
    expect(state.undoEntry).toBeNull();
  });

  it("enforces 1-level indent/outdent guards and moves root + subtasks across lists", () => {
    let state = applyActions([
      { type: "ADD_LIST", id: "list-2", title: "Target", now: 1 },
      { type: "ADD_TASK", id: "a", listId: "list-1", title: "Task A", now: 2 },
      { type: "ADD_TASK", id: "b", listId: "list-1", title: "Task B", now: 3 },
      { type: "ADD_TASK", id: "c", listId: "list-1", title: "Task C", now: 4 },
    ]);

    // Indent C under B
    state = workspaceReducer(state, {
      type: "INDENT_TASK",
      taskId: "c",
      targetParentId: "b",
      now: 5,
    });
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBe("b");

    // Cannot indent B (which now has subtask C) under A
    const blockedIndent = workspaceReducer(state, {
      type: "INDENT_TASK",
      taskId: "b",
      targetParentId: "a",
      now: 6,
    });
    expect(blockedIndent).toBe(state);

    // Move B (and its child C) to list-2
    state = workspaceReducer(state, {
      type: "MOVE_TASK_TO_LIST",
      taskId: "b",
      targetListId: "list-2",
      now: 7,
    });
    expect(state.snapshot.tasks.find((t) => t.id === "b")?.listId).toBe("list-2");
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.listId).toBe("list-2");
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBe("b");

    // Outdent C back to root in list-2
    state = workspaceReducer(state, {
      type: "OUTDENT_TASK",
      taskId: "c",
      now: 8,
    });
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBeNull();
  });

  it("reorder only bumps updatedAt on tasks whose position changed", () => {
    // New root tasks are inserted on top: final order is c, b, a.
    const seeded = applyActions([
      { type: "ADD_TASK", id: "a", listId: "list-1", title: "A", now: 10 },
      { type: "ADD_TASK", id: "b", listId: "list-1", title: "B", now: 11 },
      { type: "ADD_TASK", id: "c", listId: "list-1", title: "C", now: 12 },
      { type: "ADD_TASK", id: "other", listId: "list-1", parentId: "a", title: "Sub", now: 13 },
    ]);
    const positionOf = (state: typeof seeded, id: string) =>
      state.snapshot.tasks.find((task) => task.id === id)?.position;
    expect([positionOf(seeded, "c"), positionOf(seeded, "b"), positionOf(seeded, "a")]).toEqual([
      0, 1, 2,
    ]);

    // Swap the last two roots: c stays first, b and a move.
    const state = workspaceReducer(seeded, {
      type: "REORDER_TASKS",
      listId: "list-1",
      parentId: null,
      orderedTaskIds: ["c", "a", "b"],
      now: 99,
    });

    const updatedAtById = new Map(state.snapshot.tasks.map((task) => [task.id, task.updatedAt]));
    expect(updatedAtById.get("c")).toBe(12); // unmoved sibling untouched
    expect(updatedAtById.get("a")).toBe(99);
    expect(updatedAtById.get("b")).toBe(99);
    expect(updatedAtById.get("other")).toBe(13); // different parent group untouched
    expect(positionOf(state, "a")).toBe(1);
    expect(positionOf(state, "b")).toBe(2);
  });

  it("reorders tasks, resets sortMode to manual, updates metadata, and clears completed", () => {
    let state = applyActions([
      {
        type: "SET_LIST_SORT_MODE",
        listId: "list-1",
        sortMode: "title",
        now: 1,
      },
      { type: "ADD_TASK", id: "t1", listId: "list-1", title: "First", now: 2 },
      { type: "ADD_TASK", id: "t2", listId: "list-1", title: "Second", now: 3 },
      {
        type: "UPDATE_TASK",
        taskId: "t1",
        patch: {
          title: "First edited",
          notes: "Details",
          dueDate: "2026-12-01",
        },
        now: 4,
      },
      { type: "TOGGLE_TASK_STARRED", taskId: "t1", now: 5 },
      {
        type: "REORDER_TASKS",
        listId: "list-1",
        parentId: null,
        orderedTaskIds: ["t1", "t2"],
        now: 6,
      },
      {
        type: "TOGGLE_TASK_COMPLETED",
        taskId: "t2",
        now: 7,
        undoId: "u-complete",
      },
    ]);

    expect(state.snapshot.lists[0].sortMode).toBe("manual");
    const t1 = state.snapshot.tasks.find((t) => t.id === "t1");
    expect(t1?.title).toBe("First edited");
    expect(t1?.notes).toBe("Details");
    expect(t1?.dueDate).toBe("2026-12-01");
    expect(t1?.isStarred).toBe(true);
    expect(t1?.position).toBe(0);

    state = workspaceReducer(state, {
      type: "CLEAR_COMPLETED_TASKS",
      listId: "list-1",
      now: 8,
      undoId: "u-clear",
    });
    expect(state.snapshot.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(state.undoEntry?.label).toBe("Cleared 1 completed task");
  });
});
