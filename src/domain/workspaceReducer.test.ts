import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "./calendarDate";
import { createEmptyWorkspace } from "./schema";
import {
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  WORKSPACE_SCHEMA_VERSION,
  type TaskEntity,
  type WorkspaceState,
} from "./types";
import {
  applyBatchActions,
  createInitialWorkspaceState,
  workspaceReducer,
  type BatchableWorkspaceAction,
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
      {
        type: "REORDER_TASKS",
        listId: "list-1",
        parentId: null,
        orderedTaskIds: ["x", "p"],
        now: 30,
        undoId: "u-test",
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
      undoId: "u-test",
    });
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBe("b");

    // Cannot indent B (which now has subtask C) under A
    const blockedIndent = workspaceReducer(state, {
      type: "INDENT_TASK",
      taskId: "b",
      targetParentId: "a",
      now: 6,
      undoId: "u-test",
    });
    expect(blockedIndent).toBe(state);

    // Move B (and its child C) to list-2
    state = workspaceReducer(state, {
      type: "MOVE_TASK_TO_LIST",
      taskId: "b",
      targetListId: "list-2",
      now: 7,
      undoId: "u-test",
    });
    expect(state.snapshot.tasks.find((t) => t.id === "b")?.listId).toBe("list-2");
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.listId).toBe("list-2");
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBe("b");

    // Outdent C back to root in list-2
    state = workspaceReducer(state, {
      type: "OUTDENT_TASK",
      taskId: "c",
      now: 8,
      undoId: "u-test",
    });
    expect(state.snapshot.tasks.find((t) => t.id === "c")?.parentId).toBeNull();
  });

  describe("undo for structural actions", () => {
    const seeded = () =>
      applyActions([
        { type: "ADD_LIST", id: "list-2", title: "Work", now: 5 },
        { type: "ADD_TASK", id: "a", listId: "list-1", title: "Alpha", now: 10 },
        { type: "ADD_TASK", id: "b", listId: "list-1", title: "Beta", now: 11 },
      ]);
    // Newest root goes on top, so the visual order is: b, a.

    it("move to list registers an undo labelled with the target list", () => {
      const before = seeded();
      const moved = workspaceReducer(before, {
        type: "MOVE_TASK_TO_LIST",
        taskId: "a",
        targetListId: "list-2",
        now: 20,
        undoId: "u-move",
      });

      expect(moved.undoEntry).toMatchObject({ id: "u-move", label: 'Moved to "Work"' });
      expect(moved.snapshot.tasks.find((t) => t.id === "a")?.listId).toBe("list-2");

      expect(workspaceReducer(moved, { type: "UNDO" }).snapshot).toBe(before.snapshot);
    });

    it("indent and outdent register their own undo with distinct labels", () => {
      const before = seeded();
      const indented = workspaceReducer(before, {
        type: "INDENT_TASK",
        taskId: "a",
        targetParentId: "b",
        now: 20,
        undoId: "u-indent",
      });
      expect(indented.undoEntry).toMatchObject({
        id: "u-indent",
        label: 'Made subtask of "Beta"',
      });
      expect(indented.snapshot.tasks.find((t) => t.id === "a")?.parentId).toBe("b");
      expect(workspaceReducer(indented, { type: "UNDO" }).snapshot).toBe(before.snapshot);

      const outdented = workspaceReducer(indented, {
        type: "OUTDENT_TASK",
        taskId: "a",
        now: 30,
        undoId: "u-outdent",
      });
      expect(outdented.undoEntry).toMatchObject({
        id: "u-outdent",
        label: "Moved to top level",
      });
      expect(outdented.snapshot.tasks.find((t) => t.id === "a")?.parentId).toBeNull();
      // Outdent is not the inverse of indent: its undo returns to the indented state.
      expect(workspaceReducer(outdented, { type: "UNDO" }).snapshot).toBe(indented.snapshot);
    });

    it("reorder is undoable only when it switches Date/Title sorting to My order", () => {
      const titleSorted = applyActions(
        [{ type: "SET_LIST_SORT_MODE", listId: "list-1", sortMode: "title", now: 12 }],
        seeded(),
      );
      const reorder = (state: typeof titleSorted, parentId: string | null, now: number) =>
        workspaceReducer(state, {
          type: "REORDER_TASKS",
          listId: "list-1",
          parentId,
          orderedTaskIds: ["a", "b"],
          now,
          undoId: `u-reorder-${now}`,
        });

      const switched = reorder(titleSorted, null, 20);
      expect(switched.snapshot.lists.find((l) => l.id === "list-1")?.sortMode).toBe("manual");
      expect(switched.undoEntry).toMatchObject({
        id: "u-reorder-20",
        label: "Sorting changed to My order",
      });
      const undone = workspaceReducer(switched, { type: "UNDO" });
      expect(undone.snapshot).toBe(titleSorted.snapshot);
      expect(undone.snapshot.lists.find((l) => l.id === "list-1")?.sortMode).toBe("title");

      // Already in My order: a plain reorder registers no undo (and clears any stale one).
      const manualOrder = reorder(switched, null, 30);
      expect(manualOrder.undoEntry).toBeNull();

      // Reordering subtasks never changes the list sort mode, so no undo either.
      const withSub = applyActions(
        [
          { type: "ADD_TASK", id: "s1", listId: "list-1", parentId: "a", title: "S1", now: 13 },
          { type: "ADD_TASK", id: "s2", listId: "list-1", parentId: "a", title: "S2", now: 14 },
        ],
        titleSorted,
      );
      const subReordered = workspaceReducer(withSub, {
        type: "REORDER_TASKS",
        listId: "list-1",
        parentId: "a",
        orderedTaskIds: ["s2", "s1"],
        now: 40,
        undoId: "u-sub",
      });
      expect(subReordered.undoEntry).toBeNull();
      expect(subReordered.snapshot.lists.find((l) => l.id === "list-1")?.sortMode).toBe("title");
    });
  });

  it("clamps task titles, notes and list titles to the Google Tasks limits", () => {
    const longTitle = "t".repeat(MAX_TASK_TITLE_LENGTH + 50);
    const longNotes = "n".repeat(MAX_TASK_NOTES_LENGTH + 50);
    const longListTitle = "l".repeat(MAX_LIST_TITLE_LENGTH + 50);

    let state = applyActions([
      { type: "ADD_LIST", id: "list-2", title: longListTitle, now: 10 },
      {
        type: "ADD_TASK",
        id: "t1",
        listId: "list-1",
        title: longTitle,
        notes: longNotes,
        now: 11,
      },
      { type: "ADD_TASK", id: "t2", listId: "list-1", title: "Short", now: 12 },
    ]);

    const task = (id: string) => state.snapshot.tasks.find((t) => t.id === id);
    expect(state.snapshot.lists[1].title).toHaveLength(MAX_LIST_TITLE_LENGTH);
    expect(task("t1")?.title).toHaveLength(MAX_TASK_TITLE_LENGTH);
    expect(task("t1")?.notes).toHaveLength(MAX_TASK_NOTES_LENGTH);

    state = workspaceReducer(state, {
      type: "UPDATE_TASK",
      taskId: "t2",
      patch: { title: longTitle, notes: longNotes },
      now: 20,
    });
    expect(task("t2")?.title).toHaveLength(MAX_TASK_TITLE_LENGTH);
    expect(task("t2")?.notes).toHaveLength(MAX_TASK_NOTES_LENGTH);

    state = workspaceReducer(state, {
      type: "RENAME_LIST",
      listId: "list-1",
      title: longListTitle,
      now: 21,
    });
    expect(state.snapshot.lists[0].title).toHaveLength(MAX_LIST_TITLE_LENGTH);
  });

  describe("pre-limit (legacy) text is never truncated by an edit", () => {
    const LEGACY_LENGTH = 1500;
    const LEGACY_NOTES_LENGTH = 9000; // above the 8192 limit

    function legacyState() {
      const base = applyActions([
        { type: "ADD_TASK", id: "t1", listId: "list-1", title: "placeholder", now: 10 },
      ]);
      const snapshot = {
        ...base.snapshot,
        lists: base.snapshot.lists.map((list) => ({ ...list, title: "L".repeat(LEGACY_LENGTH) })),
        tasks: base.snapshot.tasks.map((task) => ({
          ...task,
          title: "T".repeat(LEGACY_LENGTH),
          notes: "N".repeat(LEGACY_NOTES_LENGTH),
        })),
      };
      return createInitialWorkspaceState(snapshot);
    }

    it("lets an edit shorten an oversized title or notes without cutting it to the limit", () => {
      const state = workspaceReducer(legacyState(), {
        type: "UPDATE_TASK",
        taskId: "t1",
        patch: { title: "T".repeat(1490), notes: "N".repeat(8500) },
        now: 20,
      });

      const task = state.snapshot.tasks[0];
      expect(task.title).toHaveLength(1490);
      expect(task.notes).toHaveLength(8500);
    });

    it("cannot grow an oversized value beyond its current length", () => {
      const state = workspaceReducer(legacyState(), {
        type: "UPDATE_TASK",
        taskId: "t1",
        patch: { title: "T".repeat(1600), notes: "N".repeat(9500) },
        now: 20,
      });

      const task = state.snapshot.tasks[0];
      expect(task.title).toHaveLength(LEGACY_LENGTH);
      expect(task.notes).toHaveLength(LEGACY_NOTES_LENGTH);
    });

    it("applies the same rule to list renames", () => {
      const shortened = workspaceReducer(legacyState(), {
        type: "RENAME_LIST",
        listId: "list-1",
        title: "S".repeat(1490),
        now: 20,
      });
      expect(shortened.snapshot.lists[0].title).toHaveLength(1490);

      const grown = workspaceReducer(legacyState(), {
        type: "RENAME_LIST",
        listId: "list-1",
        title: "S".repeat(1600),
        now: 20,
      });
      expect(grown.snapshot.lists[0].title).toHaveLength(LEGACY_LENGTH);
    });

    it("still caps new text and values that are within the limit", () => {
      const state = workspaceReducer(
        applyActions([{ type: "ADD_TASK", id: "t1", listId: "list-1", title: "Short", now: 10 }]),
        {
          type: "UPDATE_TASK",
          taskId: "t1",
          patch: { title: "x".repeat(2000), notes: "y".repeat(9000) },
          now: 20,
        },
      );

      expect(state.snapshot.tasks[0].title).toHaveLength(MAX_TASK_TITLE_LENGTH);
      expect(state.snapshot.tasks[0].notes).toHaveLength(MAX_TASK_NOTES_LENGTH);

      const added = workspaceReducer(state, {
        type: "ADD_TASK",
        id: "t2",
        listId: "list-1",
        title: "z".repeat(2000),
        now: 30,
      });
      expect(added.snapshot.tasks.find((t) => t.id === "t2")?.title).toHaveLength(
        MAX_TASK_TITLE_LENGTH,
      );
    });
  });

  it("keeps values exactly at the limit and never leaves trailing whitespace after clamping", () => {
    const exact = "x".repeat(MAX_TASK_TITLE_LENGTH);
    const padded = `${"y".repeat(MAX_TASK_TITLE_LENGTH - 1)} ${"z".repeat(10)}`;

    const state = applyActions([
      { type: "ADD_TASK", id: "a", listId: "list-1", title: exact, now: 10 },
      { type: "ADD_TASK", id: "b", listId: "list-1", title: padded, now: 11 },
    ]);

    expect(state.snapshot.tasks.find((t) => t.id === "a")?.title).toBe(exact);
    // The cut lands right after the space: it is trimmed away.
    expect(state.snapshot.tasks.find((t) => t.id === "b")?.title).toBe(
      "y".repeat(MAX_TASK_TITLE_LENGTH - 1),
    );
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
      undoId: "u-test",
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
          dueDate: calendarDate("2026-12-01"),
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
        undoId: "u-test",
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

  describe("scoped position renumbering", () => {
    function task(
      id: string,
      listId: string,
      parentId: string | null,
      position: number,
      overrides: Partial<TaskEntity> = {},
    ): TaskEntity {
      return {
        id,
        listId,
        parentId,
        title: id,
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position,
        createdAt: 10,
        updatedAt: 10,
        completedAt: null,
        ...overrides,
      };
    }

    // Untouched groups deliberately carry gapped positions: a full renumber would rewrite them,
    // so identity AND unchanged positions prove the action never looked at those groups.
    const initial = createInitialWorkspaceState({
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      updatedAt: 10,
      lists: [
        { id: "A", title: "A", sortMode: "manual", createdAt: 1, updatedAt: 1 },
        { id: "B", title: "B", sortMode: "manual", createdAt: 1, updatedAt: 1 },
        { id: "C", title: "C", sortMode: "manual", createdAt: 1, updatedAt: 1 },
      ],
      tasks: [
        task("a1", "A", null, 0),
        task("a2", "A", null, 1),
        task("a3", "A", null, 2),
        task("a2-s1", "A", "a2", 0),
        task("a2-s2", "A", "a2", 1),
        task("a3-s1", "A", "a3", 0),
        task("b1", "B", null, 0),
        task("b2", "B", null, 1),
        task("c1", "C", null, 4),
        task("c2", "C", null, 9),
        task("c1-s1", "C", "c1", 3),
        task("c1-s2", "C", "c1", 8),
      ],
    });
    const untouched = (ids: readonly string[]) => ids.map((id) => byId(initial, id));

    function byId(state: typeof initial, id: string): TaskEntity {
      const found = state.snapshot.tasks.find((t) => t.id === id);
      if (!found) {
        throw new Error(`missing task ${id}`);
      }
      return found;
    }

    function positionsOf(state: typeof initial, listId: string, parentId: string | null) {
      return state.snapshot.tasks
        .filter((t) => t.listId === listId && t.parentId === parentId)
        .map((t) => t.position)
        .sort((x, y) => x - y);
    }

    function expectKeptIdentity(next: typeof initial, ids: readonly string[]) {
      for (const [index, before] of untouched(ids).entries()) {
        expect(byId(next, ids[index])).toBe(before);
      }
    }

    it("keeps untouched groups by identity when a root is deleted", () => {
      const next = workspaceReducer(initial, {
        type: "DELETE_TASK",
        taskId: "a1",
        now: 50,
        undoId: "u",
      });
      expectKeptIdentity(next, [
        "a2-s1",
        "a2-s2",
        "a3-s1",
        "b1",
        "b2",
        "c1",
        "c2",
        "c1-s1",
        "c1-s2",
      ]);
      expect(positionsOf(next, "A", null)).toEqual([0, 1]);
      expect(byId(next, "c2").position).toBe(9);
    });

    it("keeps untouched groups by identity when a subtask is deleted", () => {
      const next = workspaceReducer(initial, {
        type: "DELETE_TASK",
        taskId: "a2-s1",
        now: 50,
        undoId: "u",
      });
      expectKeptIdentity(next, ["a1", "a2", "a3", "a3-s1", "b1", "c1", "c1-s2"]);
      expect(positionsOf(next, "A", "a2")).toEqual([0]);
    });

    it("renumbers only the list it clears completed tasks from", () => {
      const withCompleted = applyActions(
        [
          { type: "TOGGLE_TASK_COMPLETED", taskId: "a1", now: 20, undoId: "u" },
          { type: "TOGGLE_TASK_COMPLETED", taskId: "a2-s1", now: 21, undoId: "u" },
          { type: "TOGGLE_TASK_COMPLETED", taskId: "b1", now: 22, undoId: "u" },
        ],
        initial,
      );
      const next = workspaceReducer(withCompleted, {
        type: "CLEAR_COMPLETED_TASKS",
        listId: "A",
        now: 50,
        undoId: "u",
      });

      expect(next.snapshot.tasks.some((t) => t.id === "a1" || t.id === "a2-s1")).toBe(false);
      expect(positionsOf(next, "A", null)).toEqual([0, 1]);
      expect(positionsOf(next, "A", "a2")).toEqual([0]);
      // Lists B and C were not cleared: same objects, gaps included.
      for (const id of ["b1", "b2", "c1", "c2", "c1-s1", "c1-s2"]) {
        expect(byId(next, id)).toBe(byId(withCompleted, id));
      }
    });

    it("moves across lists renumbering only the source and destination groups", () => {
      const next = workspaceReducer(initial, {
        type: "MOVE_TASK_TO_LIST",
        taskId: "a2",
        targetListId: "B",
        now: 50,
        undoId: "u",
      });

      expectKeptIdentity(next, ["a3-s1", "c1", "c2", "c1-s1", "c1-s2"]);
      expect(positionsOf(next, "A", null)).toEqual([0, 1]);
      expect(positionsOf(next, "B", null)).toEqual([0, 1, 2]);
      expect(byId(next, "a2").position).toBe(0);
      expect(byId(next, "b1").position).toBe(1);
      expect(byId(next, "a2-s1").listId).toBe("B");
      expect(positionsOf(next, "B", "a2")).toEqual([0, 1]);
      // The untouched sibling a1 only had its position shifted when it really moved (it did not).
      expect(byId(next, "a1")).toBe(byId(initial, "a1"));
    });

    it("indents renumbering only the old root group and the new parent's subtasks", () => {
      const next = workspaceReducer(initial, {
        type: "INDENT_TASK",
        taskId: "a1",
        targetParentId: "a3",
        now: 50,
        undoId: "u",
      });

      expectKeptIdentity(next, ["a2-s1", "a2-s2", "a3-s1", "b1", "c1", "c2", "c1-s1", "c1-s2"]);
      expect(positionsOf(next, "A", null)).toEqual([0, 1]);
      expect(positionsOf(next, "A", "a3")).toEqual([0, 1]);
      expect(byId(next, "a1").parentId).toBe("a3");
    });

    it("outdents renumbering only the old subtask group and the root group", () => {
      const next = workspaceReducer(initial, {
        type: "OUTDENT_TASK",
        taskId: "a2-s1",
        now: 50,
        undoId: "u",
      });

      expectKeptIdentity(next, ["a1", "a3-s1", "b1", "c1", "c2", "c1-s1", "c1-s2"]);
      expect(positionsOf(next, "A", null)).toEqual([0, 1, 2, 3]);
      expect(positionsOf(next, "A", "a2")).toEqual([0]);
      // Promoted right after its former parent.
      expect(byId(next, "a2-s1").position).toBe(byId(next, "a2").position + 1);
    });

    it("reorders one sibling group leaving every other task untouched", () => {
      const next = workspaceReducer(initial, {
        type: "REORDER_TASKS",
        listId: "A",
        parentId: null,
        orderedTaskIds: ["a3", "a1", "a2"],
        now: 50,
        undoId: "u",
      });

      expectKeptIdentity(next, ["a2-s1", "a2-s2", "a3-s1", "b1", "b2", "c1", "c2", "c1-s1"]);
      expect(positionsOf(next, "A", null)).toEqual([0, 1, 2]);
      expect(byId(next, "a3").position).toBe(0);
      // Moved siblings are stamped; the one whose position is unchanged keeps its identity.
      expect(byId(next, "a3").updatedAt).toBe(50);
      expect(byId(next, "a2")).not.toBe(byId(initial, "a2"));
    });

    it("keeps an unmoved sibling untouched on a reorder", () => {
      const next = workspaceReducer(initial, {
        type: "REORDER_TASKS",
        listId: "A",
        parentId: null,
        orderedTaskIds: ["a1", "a3", "a2"],
        now: 50,
        undoId: "u",
      });

      expect(byId(next, "a1")).toBe(byId(initial, "a1"));
      expect(byId(next, "a2").updatedAt).toBe(50);
      expect(byId(next, "a3").updatedAt).toBe(50);
    });

    it("adds a task renumbering only its own sibling group", () => {
      const root = workspaceReducer(initial, {
        type: "ADD_TASK",
        id: "a-new",
        listId: "A",
        title: "New",
        now: 50,
      });
      expect(byId(root, "a-new").position).toBe(0);
      expect(positionsOf(root, "A", null)).toEqual([0, 1, 2, 3]);
      expectKeptIdentity(root, ["a2-s1", "a3-s1", "b1", "c1", "c2", "c1-s1", "c1-s2"]);

      const sub = workspaceReducer(initial, {
        type: "ADD_TASK",
        id: "a2-new",
        listId: "A",
        parentId: "a2",
        title: "New sub",
        now: 50,
      });
      expect(byId(sub, "a2-new").position).toBe(2);
      expectKeptIdentity(sub, ["a1", "a2", "a3", "a3-s1", "b1", "c1", "c1-s1"]);
    });

    it("still undoes structural actions back to the exact previous snapshot", () => {
      const moved = workspaceReducer(initial, {
        type: "MOVE_TASK_TO_LIST",
        taskId: "a2",
        targetListId: "B",
        now: 50,
        undoId: "u",
      });
      expect(workspaceReducer(moved, { type: "UNDO" }).snapshot).toBe(initial.snapshot);
    });
  });

  describe("no-op guards", () => {
    // list-1: r1 (with subtask s1), r2, c1 (completed). list-2: x1. A pending undo exists too, so
    // a guard that wrongly rebuilt the state would also visibly drop it.
    const seeded = () =>
      applyActions([
        { type: "ADD_LIST", id: "list-2", title: "Work", now: 1 },
        { type: "ADD_TASK", id: "r1", listId: "list-1", title: "Root one", now: 2 },
        { type: "ADD_TASK", id: "r2", listId: "list-1", title: "Root two", now: 3 },
        { type: "ADD_TASK", id: "s1", listId: "list-1", parentId: "r1", title: "Sub", now: 4 },
        { type: "ADD_TASK", id: "c1", listId: "list-1", title: "Done", now: 5 },
        { type: "ADD_TASK", id: "x1", listId: "list-2", title: "Elsewhere", now: 6 },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "c1", now: 7, undoId: "u-seed" },
      ]);

    const cases: ReadonlyArray<readonly [string, WorkspaceAction]> = [
      ["ADD_LIST with a blank title", { type: "ADD_LIST", id: "l3", title: "   ", now: 10 }],
      ["ADD_LIST with an existing id", { type: "ADD_LIST", id: "list-2", title: "Dup", now: 10 }],
      [
        "RENAME_LIST on an unknown list",
        { type: "RENAME_LIST", listId: "ghost", title: "X", now: 10 },
      ],
      [
        "RENAME_LIST to a blank title",
        { type: "RENAME_LIST", listId: "list-2", title: "  ", now: 10 },
      ],
      [
        "RENAME_LIST to the current title",
        { type: "RENAME_LIST", listId: "list-2", title: " Work ", now: 10 },
      ],
      [
        "DELETE_LIST on an unknown list",
        { type: "DELETE_LIST", listId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "SET_LIST_SORT_MODE on an unknown list",
        { type: "SET_LIST_SORT_MODE", listId: "ghost", sortMode: "title", now: 10 },
      ],
      [
        "SET_LIST_SORT_MODE to the current mode",
        { type: "SET_LIST_SORT_MODE", listId: "list-2", sortMode: "manual", now: 10 },
      ],
      [
        "ADD_TASK with a blank title",
        { type: "ADD_TASK", id: "n", listId: "list-1", title: " ", now: 10 },
      ],
      [
        "ADD_TASK in an unknown list",
        { type: "ADD_TASK", id: "n", listId: "ghost", title: "T", now: 10 },
      ],
      [
        "ADD_TASK with an existing id",
        { type: "ADD_TASK", id: "r1", listId: "list-1", title: "T", now: 10 },
      ],
      [
        "ADD_TASK under a missing parent",
        { type: "ADD_TASK", id: "n", listId: "list-1", parentId: "ghost", title: "T", now: 10 },
      ],
      [
        "ADD_TASK under a parent in another list",
        { type: "ADD_TASK", id: "n", listId: "list-1", parentId: "x1", title: "T", now: 10 },
      ],
      [
        "ADD_TASK under a subtask (depth 2)",
        { type: "ADD_TASK", id: "n", listId: "list-1", parentId: "s1", title: "T", now: 10 },
      ],
      [
        "ADD_TASK under a completed parent",
        { type: "ADD_TASK", id: "n", listId: "list-1", parentId: "c1", title: "T", now: 10 },
      ],
      [
        "UPDATE_TASK on an unknown task",
        { type: "UPDATE_TASK", taskId: "ghost", patch: { title: "X" }, now: 10 },
      ],
      [
        "UPDATE_TASK with a blank title",
        { type: "UPDATE_TASK", taskId: "r1", patch: { title: "   " }, now: 10 },
      ],
      [
        "UPDATE_TASK that changes nothing",
        { type: "UPDATE_TASK", taskId: "r1", patch: { title: "Root one", notes: "" }, now: 10 },
      ],
      [
        "TOGGLE_TASK_COMPLETED on an unknown task",
        { type: "TOGGLE_TASK_COMPLETED", taskId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "TOGGLE_TASK_STARRED on an unknown task",
        { type: "TOGGLE_TASK_STARRED", taskId: "ghost", now: 10 },
      ],
      [
        "DELETE_TASK on an unknown task",
        { type: "DELETE_TASK", taskId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "CLEAR_COMPLETED_TASKS on an unknown list",
        { type: "CLEAR_COMPLETED_TASKS", listId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "CLEAR_COMPLETED_TASKS on a list with nothing completed",
        { type: "CLEAR_COMPLETED_TASKS", listId: "list-2", now: 10, undoId: "u" },
      ],
      [
        "MOVE_TASK_TO_LIST for an unknown task",
        {
          type: "MOVE_TASK_TO_LIST",
          taskId: "ghost",
          targetListId: "list-2",
          now: 10,
          undoId: "u",
        },
      ],
      [
        "MOVE_TASK_TO_LIST into the task's own list",
        { type: "MOVE_TASK_TO_LIST", taskId: "r1", targetListId: "list-1", now: 10, undoId: "u" },
      ],
      [
        "MOVE_TASK_TO_LIST into an unknown list",
        { type: "MOVE_TASK_TO_LIST", taskId: "r1", targetListId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK for an unknown task",
        { type: "INDENT_TASK", taskId: "ghost", targetParentId: "r2", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK under an unknown parent",
        { type: "INDENT_TASK", taskId: "r2", targetParentId: "ghost", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK under itself",
        { type: "INDENT_TASK", taskId: "r2", targetParentId: "r2", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK across lists",
        { type: "INDENT_TASK", taskId: "r2", targetParentId: "x1", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK on a task that is already a subtask",
        { type: "INDENT_TASK", taskId: "s1", targetParentId: "r2", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK under a subtask",
        { type: "INDENT_TASK", taskId: "r2", targetParentId: "s1", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK under a completed parent",
        { type: "INDENT_TASK", taskId: "r2", targetParentId: "c1", now: 10, undoId: "u" },
      ],
      [
        "INDENT_TASK of a task that has subtasks",
        { type: "INDENT_TASK", taskId: "r1", targetParentId: "r2", now: 10, undoId: "u" },
      ],
      [
        "OUTDENT_TASK for an unknown task",
        { type: "OUTDENT_TASK", taskId: "ghost", now: 10, undoId: "u" },
      ],
      ["OUTDENT_TASK on a root task", { type: "OUTDENT_TASK", taskId: "r1", now: 10, undoId: "u" }],
      [
        "REORDER_TASKS in an unknown list",
        {
          type: "REORDER_TASKS",
          listId: "ghost",
          parentId: null,
          orderedTaskIds: ["r1"],
          now: 10,
          undoId: "u",
        },
      ],
    ];

    it.each(cases)("%s returns the very same state", (_label, action) => {
      const state = seeded();
      expect(state.undoEntry).not.toBeNull();

      expect(workspaceReducer(state, action)).toBe(state);
    });

    it("UNDO and DISMISS_UNDO without a pending undo return the same state", () => {
      const state = createInitialWorkspaceState(
        createEmptyWorkspace({ now: () => 1, createId: () => "list-1" }),
      );

      expect(workspaceReducer(state, { type: "UNDO" })).toBe(state);
      expect(workspaceReducer(state, { type: "DISMISS_UNDO" })).toBe(state);
    });

    it("DISMISS_UNDO drops the pending undo but keeps the snapshot", () => {
      const state = seeded();

      const dismissed = workspaceReducer(state, { type: "DISMISS_UNDO" });

      expect(dismissed.undoEntry).toBeNull();
      expect(dismissed.snapshot).toBe(state.snapshot);
    });
  });

  describe("defensive input handling", () => {
    const threeRoots = () =>
      applyActions([
        { type: "ADD_TASK", id: "a", listId: "list-1", title: "A", now: 1 },
        { type: "ADD_TASK", id: "b", listId: "list-1", title: "B", now: 2 },
        { type: "ADD_TASK", id: "c", listId: "list-1", title: "C", now: 3 },
      ]);
    // Newest first: c, b, a.

    it("REORDER_TASKS honours the first occurrence of a duplicated id", () => {
      const state = threeRoots();

      const reordered = workspaceReducer(state, {
        type: "REORDER_TASKS",
        listId: "list-1",
        parentId: null,
        orderedTaskIds: ["a", "c", "a", "b"],
        now: 10,
        undoId: "u",
      });

      const order = [...reordered.snapshot.tasks]
        .sort((x, y) => x.position - y.position)
        .map((task) => task.id);
      expect(order).toEqual(["a", "c", "b"]);
    });

    it("OUTDENT_TASK promotes a subtask whose parent no longer exists without moving it", () => {
      const base = applyActions([
        { type: "ADD_TASK", id: "p", listId: "list-1", title: "P", now: 1 },
        { type: "ADD_TASK", id: "s", listId: "list-1", parentId: "p", title: "S", now: 2 },
        { type: "ADD_TASK", id: "z", listId: "list-1", title: "Z", now: 3 },
      ]);
      // Hand-built: the reducer accepts any state, and a parent can vanish from a hydrated one.
      const orphaned = {
        ...base,
        snapshot: {
          ...base.snapshot,
          tasks: base.snapshot.tasks.filter((task) => task.id !== "p"),
        },
      };

      const next = workspaceReducer(orphaned, {
        type: "OUTDENT_TASK",
        taskId: "s",
        now: 10,
        undoId: "u",
      });

      const promoted = next.snapshot.tasks.find((task) => task.id === "s");
      expect(promoted?.parentId).toBeNull();
      expect(next.undoEntry?.label).toBe("Moved to top level");
      expect(new Set(next.snapshot.tasks.map((task) => task.position)).size).toBe(2);
    });
  });

  describe("REPLACE_WORKSPACE", () => {
    const validReplacement = (overrides?: Partial<WorkspaceState["snapshot"]>) => ({
      schemaVersion: 2 as const,
      lists: [
        {
          id: "imp-list-1",
          title: "Imported",
          sortMode: "manual" as const,
          createdAt: 10,
          updatedAt: 999_999,
        },
      ],
      tasks: [
        {
          id: "imp-task-1",
          listId: "imp-list-1",
          parentId: null,
          title: "Imported task",
          notes: "note",
          dueDate: null,
          isCompleted: true,
          isStarred: false,
          position: 0,
          createdAt: 20,
          updatedAt: 999_999,
          completedAt: 30,
        },
      ],
      updatedAt: 999_999,
      ...overrides,
    });

    it("rejects invalid snapshots or snapshots with zero valid lists", () => {
      const initial = applyActions([
        { type: "ADD_TASK", id: "t1", listId: "list-1", title: "Keep me", now: 10 },
      ]);
      const emptyLists = { ...validReplacement(), lists: [], tasks: [] };
      const invalidSchema = { ...validReplacement(), schemaVersion: 1 } as unknown as ReturnType<
        typeof validReplacement
      >;

      expect(
        workspaceReducer(initial, {
          type: "REPLACE_WORKSPACE",
          snapshot: emptyLists,
          now: 50,
          undoId: "u1",
        }),
      ).toBe(initial);
      expect(
        workspaceReducer(initial, {
          type: "REPLACE_WORKSPACE",
          snapshot: invalidSchema,
          now: 50,
          undoId: "u2",
        }),
      ).toBe(initial);
    });

    it("clamps over-limit fields defensively, stamps monotonic updatedAt above all existing entities, preserves history, and supports undo", () => {
      const base = applyActions([
        { type: "ADD_TASK", id: "t1", listId: "list-1", title: "Existing", now: 100 },
      ]);
      // Simulate a state where an entity has a newer updatedAt than snapshot.updatedAt.
      const skewedState: WorkspaceState = {
        ...base,
        snapshot: {
          ...base.snapshot,
          updatedAt: 100,
          tasks: base.snapshot.tasks.map((task) => ({ ...task, updatedAt: 500 })),
        },
      };

      const oversizedReplacement = validReplacement({
        lists: [
          {
            id: "imp-list-1",
            title: "L".repeat(MAX_LIST_TITLE_LENGTH + 10),
            sortMode: "manual",
            createdAt: 10,
            updatedAt: 999_999,
          },
        ],
        tasks: [
          {
            id: "imp-task-1",
            listId: "imp-list-1",
            parentId: null,
            title: "T".repeat(MAX_TASK_TITLE_LENGTH + 10),
            notes: "N".repeat(MAX_TASK_NOTES_LENGTH + 10),
            dueDate: null,
            isCompleted: true,
            isStarred: false,
            position: 0,
            createdAt: 20,
            updatedAt: 999_999,
            completedAt: 30,
          },
        ],
      });

      const replaced = workspaceReducer(skewedState, {
        type: "REPLACE_WORKSPACE",
        snapshot: oversizedReplacement,
        now: Number.NaN,
        undoId: "undo-import",
      });

      // Must exceed skewed entity updatedAt (500), never inherit imported 999_999.
      expect(replaced.snapshot.updatedAt).toBe(501);
      expect(replaced.snapshot.lists[0].updatedAt).toBe(501);
      expect(replaced.snapshot.lists[0].createdAt).toBe(10);
      expect(replaced.snapshot.lists[0].title).toHaveLength(MAX_LIST_TITLE_LENGTH);
      expect(replaced.snapshot.tasks[0].updatedAt).toBe(501);
      expect(replaced.snapshot.tasks[0].createdAt).toBe(20);
      expect(replaced.snapshot.tasks[0].completedAt).toBe(30);
      expect(replaced.snapshot.tasks[0].title).toHaveLength(MAX_TASK_TITLE_LENGTH);
      expect(replaced.snapshot.tasks[0].notes).toHaveLength(MAX_TASK_NOTES_LENGTH);
      expect(replaced.undoEntry?.id).toBe("undo-import");
      expect(replaced.undoEntry?.label).toBe("Restored workspace from backup");

      const undone = workspaceReducer(replaced, { type: "UNDO" });
      expect(undone.snapshot).toBe(skewedState.snapshot);
    });

    it("supports custom undoLabel", () => {
      const initial = applyActions([]);
      const replaced = workspaceReducer(initial, {
        type: "REPLACE_WORKSPACE",
        snapshot: validReplacement(),
        now: 1000,
        undoId: "u-custom",
        undoLabel: "Custom restore",
      });
      expect(replaced.undoEntry?.label).toBe("Custom restore");
    });
  });

  describe("PRUNE_COMPLETED_TASKS", () => {
    it("returns the same state for empty, active, orphan, active-parent subtask, partial-child, and active-child malformed root requests", () => {
      const base = applyActions([
        { type: "ADD_TASK", id: "active-root", listId: "list-1", title: "Open", now: 1 },
        {
          type: "ADD_TASK",
          id: "sub-under-active",
          listId: "list-1",
          parentId: "active-root",
          title: "Sub",
          now: 2,
        },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "sub-under-active", now: 3, undoId: "u1" },
        { type: "ADD_TASK", id: "done-root", listId: "list-1", title: "Done", now: 4 },
        {
          type: "ADD_TASK",
          id: "done-sub",
          listId: "list-1",
          parentId: "done-root",
          title: "Done sub",
          now: 5,
        },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "done-root", now: 6, undoId: "u2" },
      ]);
      const withMalformed = {
        ...base,
        snapshot: {
          ...base.snapshot,
          tasks: [
            ...base.snapshot.tasks,
            {
              id: "orphan-done",
              listId: "list-1",
              parentId: "missing",
              title: "Orphan",
              notes: "",
              dueDate: null,
              isCompleted: true,
              isStarred: false,
              position: 9,
              createdAt: 1,
              updatedAt: 2,
              completedAt: 2,
            },
            {
              id: "malformed-root",
              listId: "list-1",
              parentId: null,
              title: "Malformed",
              notes: "",
              dueDate: null,
              isCompleted: true,
              isStarred: false,
              position: 10,
              createdAt: 1,
              updatedAt: 2,
              completedAt: 2,
            },
            {
              id: "active-under-malformed",
              listId: "list-1",
              parentId: "malformed-root",
              title: "Active child",
              notes: "",
              dueDate: null,
              isCompleted: false,
              isStarred: false,
              position: 0,
              createdAt: 1,
              updatedAt: 2,
              completedAt: null,
            },
          ],
        },
      };

      expect(
        workspaceReducer(withMalformed, {
          type: "PRUNE_COMPLETED_TASKS",
          taskIds: [],
          now: 100,
          undoId: "u",
        }),
      ).toBe(withMalformed);
      expect(
        workspaceReducer(withMalformed, {
          type: "PRUNE_COMPLETED_TASKS",
          taskIds: [
            "ghost",
            "active-root",
            "sub-under-active",
            "orphan-done",
            "done-sub",
            "malformed-root",
          ],
          now: 100,
          undoId: "u",
        }),
      ).toBe(withMalformed);
    });

    it("defensively cascades children, normalizes positions, preserves survivor timestamps, bumps snapshot.updatedAt monotonically, and undoes", () => {
      const seeded = applyActions([
        { type: "ADD_TASK", id: "keep-1", listId: "list-1", title: "Keep 1", now: 1 },
        { type: "ADD_TASK", id: "old-root", listId: "list-1", title: "Old root", now: 2 },
        {
          type: "ADD_TASK",
          id: "old-sub",
          listId: "list-1",
          parentId: "old-root",
          title: "Old sub",
          now: 3,
        },
        { type: "ADD_TASK", id: "keep-2", listId: "list-1", title: "Keep 2", now: 4 },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "old-root", now: 10, undoId: "u-comp" },
      ]);
      const keep1Before = seeded.snapshot.tasks.find((t) => t.id === "keep-1");

      // Only pass old-root (omitting old-sub) to verify defensive cascade.
      const pruned = workspaceReducer(seeded, {
        type: "PRUNE_COMPLETED_TASKS",
        taskIds: ["old-root"],
        now: Number.NaN,
        undoId: "u-prune",
      });

      expect(pruned.snapshot.tasks.map((t) => t.id).sort()).toEqual(["keep-1", "keep-2"]);
      expect(pruned.snapshot.tasks.find((t) => t.id === "keep-1")?.updatedAt).toBe(
        keep1Before?.updatedAt,
      );
      expect(
        pruned.snapshot.tasks
          .filter((t) => t.parentId === null)
          .map((t) => t.position)
          .sort((a, b) => a - b),
      ).toEqual([0, 1]);
      // list-1.updatedAt is 100 even though TOGGLE_TASK_COMPLETED set snapshot.updatedAt to 10.
      expect(pruned.snapshot.updatedAt).toBe(101);
      expect(pruned.undoEntry?.label).toBe("Pruned 2 completed tasks");

      const undone = workspaceReducer(pruned, { type: "UNDO" });
      expect(undone.snapshot).toBe(seeded.snapshot);
    });

    it("uses singular undo label when pruning a single completed root task", () => {
      const seeded = applyActions([
        { type: "ADD_TASK", id: "single", listId: "list-1", title: "Single", now: 1 },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "single", now: 2, undoId: "u-comp" },
      ]);
      const pruned = workspaceReducer(seeded, {
        type: "PRUNE_COMPLETED_TASKS",
        taskIds: ["single"],
        now: 10,
        undoId: "u-prune",
      });
      expect(pruned.undoEntry?.label).toBe("Pruned 1 completed task");
    });
  });

  describe("applyBatchActions & APPLY_BATCH_ACTIONS", () => {
    function expectBatchOk(
      result: ReturnType<typeof applyBatchActions>,
    ): Extract<ReturnType<typeof applyBatchActions>, { ok: true }> {
      if (!result.ok) {
        throw new Error(
          `Expected batch to succeed, failed at ${result.failedIndex}: ${result.reason}`,
        );
      }
      return result;
    }

    function expectBatchFailed(
      result: ReturnType<typeof applyBatchActions>,
    ): Extract<ReturnType<typeof applyBatchActions>, { ok: false }> {
      if (result.ok) {
        throw new Error(
          `Expected batch to fail, succeeded with applied=${result.appliedCount}, skipped=${result.skippedCount}`,
        );
      }
      return result;
    }

    function createSeededState(): WorkspaceState {
      return applyActions(
        [
          { type: "ADD_LIST", id: "list-2", title: "Work", now: 10 },
          { type: "ADD_TASK", id: "p1", listId: "list-1", title: "Parent 1", now: 11 },
          {
            type: "ADD_TASK",
            id: "c1",
            listId: "list-1",
            parentId: "p1",
            title: "Child 1",
            now: 12,
          },
          { type: "ADD_TASK", id: "r1", listId: "list-1", title: "Root 1", now: 13 },
          { type: "ADD_TASK", id: "r2", listId: "list-1", title: "Root 2", now: 14 },
          { type: "ADD_TASK", id: "w1", listId: "list-2", title: "Work 1", now: 15 },
          { type: "ADD_TASK", id: "done-root", listId: "list-1", title: "Done root", now: 16 },
          {
            type: "ADD_TASK",
            id: "done-sub",
            listId: "list-1",
            parentId: "done-root",
            title: "Done sub",
            now: 17,
          },
          { type: "TOGGLE_TASK_COMPLETED", taskId: "done-root", now: 18, undoId: "u-done" },
        ],
        createInitialWorkspaceState(
          createEmptyWorkspace({ now: () => 100, createId: () => "list-1" }),
        ),
      );
    }

    it("returns the exact same snapshot and state references for an empty batch", () => {
      const base = createSeededState();
      expect(base.undoEntry).not.toBeNull();

      const result = applyBatchActions(base.snapshot, [], 500);
      const ok = expectBatchOk(result);
      expect(ok.snapshot).toBe(base.snapshot);
      expect(ok.appliedCount).toBe(0);
      expect(ok.skippedCount).toBe(0);

      const next = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: [],
        now: 500,
        undoId: "u-empty",
      });
      expect(next).toBe(base);
      expect(next.undoEntry).toBe(base.undoEntry);
    });

    it("executes multi-step intra-batch dependencies atomically with a single timestamp and single UNDO", () => {
      const base = createInitialWorkspaceState(
        createEmptyWorkspace({ now: () => 100, createId: () => "list-1" }),
      );
      const actions: BatchableWorkspaceAction[] = [
        { type: "ADD_LIST", id: "list-2", title: "  Launch  " },
        { type: "ADD_TASK", id: "parent", listId: "list-2", title: "Prepare release" },
        {
          type: "ADD_TASK",
          id: "child",
          listId: "list-2",
          parentId: "parent",
          title: "Write changelog",
        },
        {
          type: "UPDATE_TASK",
          taskId: "child",
          patch: { notes: "Include issue links", dueDate: calendarDate("2026-12-31") },
        },
        { type: "TOGGLE_TASK_STARRED", taskId: "parent" },
      ];
      const snapshotBefore = structuredClone(base.snapshot);
      const actionsBefore = structuredClone(actions);

      const dryRun = expectBatchOk(applyBatchActions(base.snapshot, actions, 250));
      expect(dryRun.appliedCount).toBe(5);
      expect(dryRun.skippedCount).toBe(0);
      expect(dryRun.snapshot.updatedAt).toBe(250);
      expect(base.snapshot).toEqual(snapshotBefore);
      expect(actions).toEqual(actionsBefore);

      const committed = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions,
        now: 250,
        undoId: "u-batch",
      });
      expect(committed.undoEntry).toEqual({
        id: "u-batch",
        label: "Applied 5 changes",
        previousSnapshot: base.snapshot,
      });

      const createdList = committed.snapshot.lists.find((l) => l.id === "list-2");
      const createdParent = committed.snapshot.tasks.find((t) => t.id === "parent");
      const createdChild = committed.snapshot.tasks.find((t) => t.id === "child");
      expect(createdList).toMatchObject({ title: "Launch", createdAt: 250, updatedAt: 250 });
      expect(createdParent).toMatchObject({
        listId: "list-2",
        parentId: null,
        isStarred: true,
        createdAt: 250,
        updatedAt: 250,
      });
      expect(createdChild).toMatchObject({
        listId: "list-2",
        parentId: "parent",
        notes: "Include issue links",
        dueDate: calendarDate("2026-12-31"),
        createdAt: 250,
        updatedAt: 250,
      });

      const undone = workspaceReducer(committed, { type: "UNDO" });
      expect(undone.snapshot).toBe(base.snapshot);
      expect(undone.undoEntry).toBeNull();
    });

    it("rolls back earlier valid mutations on mid-batch precondition failure and preserves pending undoEntry", () => {
      const base = createSeededState();
      expect(base.undoEntry).not.toBeNull();
      const snapshotBefore = structuredClone(base.snapshot);

      const actions: BatchableWorkspaceAction[] = [
        { type: "ADD_LIST", id: "list-3", title: "Temp list" },
        { type: "ADD_TASK", id: "new-t", listId: "list-3", title: "Temp task" },
        { type: "DELETE_TASK", taskId: "r1" },
        { type: "TOGGLE_TASK_STARRED", taskId: "missing-task" },
      ];

      const failed = expectBatchFailed(applyBatchActions(base.snapshot, actions, 300));
      expect(failed.failedIndex).toBe(3);
      expect(failed.reason).toContain("missing-task");
      expect(base.snapshot).toEqual(snapshotBefore);

      const next = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions,
        now: 300,
        undoId: "u-fail",
      });
      expect(next).toBe(base);
      expect(next.undoEntry).toBe(base.undoEntry);
    });

    it("rolls back deleting list-2 when the next step tries to delete the last remaining list", () => {
      const base = createSeededState();
      const actions: BatchableWorkspaceAction[] = [
        { type: "DELETE_LIST", listId: "list-2" },
        { type: "DELETE_LIST", listId: "list-1" },
      ];

      const failed = expectBatchFailed(applyBatchActions(base.snapshot, actions, 300));
      expect(failed.failedIndex).toBe(1);
      expect(failed.reason).toBe("Cannot delete the last remaining list");

      const next = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions,
        now: 300,
        undoId: "u-last-list",
      });
      expect(next).toBe(base);
      expect(next.snapshot.lists.map((l) => l.id)).toEqual(["list-1", "list-2"]);
      expect(next.snapshot.tasks.some((t) => t.id === "w1")).toBe(true);
    });

    it("rejects every precondition failure across all 15 batchable actions", () => {
      const base = createSeededState();
      const withMalformedRoot: WorkspaceState = {
        ...base,
        snapshot: {
          ...base.snapshot,
          tasks: [
            ...base.snapshot.tasks,
            {
              id: "malformed-done-root",
              listId: "list-1",
              parentId: null,
              title: "Malformed done root",
              notes: "",
              dueDate: null,
              isCompleted: true,
              isStarred: false,
              position: 99,
              createdAt: 1,
              updatedAt: 2,
              completedAt: 2,
            },
            {
              id: "active-child-under-malformed",
              listId: "list-1",
              parentId: "malformed-done-root",
              title: "Active child",
              notes: "",
              dueDate: null,
              isCompleted: false,
              isStarred: false,
              position: 0,
              createdAt: 1,
              updatedAt: 2,
              completedAt: null,
            },
          ],
        },
      };

      const singleListState = createInitialWorkspaceState(
        createEmptyWorkspace({ now: () => 100, createId: () => "list-1" }),
      );

      const cases: readonly [string, WorkspaceState, BatchableWorkspaceAction][] = [
        ["ADD_LIST empty id", base, { type: "ADD_LIST", id: "   ", title: "Valid" }],
        ["ADD_LIST empty title", base, { type: "ADD_LIST", id: "new-l", title: "   " }],
        ["ADD_LIST duplicate id", base, { type: "ADD_LIST", id: "list-1", title: "Dup" }],
        ["RENAME_LIST missing list", base, { type: "RENAME_LIST", listId: "ghost", title: "New" }],
        ["RENAME_LIST empty title", base, { type: "RENAME_LIST", listId: "list-1", title: "  " }],
        ["DELETE_LIST missing list", base, { type: "DELETE_LIST", listId: "ghost" }],
        ["DELETE_LIST last list", singleListState, { type: "DELETE_LIST", listId: "list-1" }],
        [
          "SET_LIST_SORT_MODE missing list",
          base,
          { type: "SET_LIST_SORT_MODE", listId: "ghost", sortMode: "title" },
        ],
        [
          "ADD_TASK empty id",
          base,
          { type: "ADD_TASK", id: "  ", listId: "list-1", title: "Valid" },
        ],
        [
          "ADD_TASK empty title",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "list-1", title: "  " },
        ],
        [
          "ADD_TASK missing list",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "ghost", title: "Valid" },
        ],
        [
          "ADD_TASK duplicate id",
          base,
          { type: "ADD_TASK", id: "r1", listId: "list-1", title: "Dup" },
        ],
        [
          "ADD_TASK missing parent",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "list-1", parentId: "ghost", title: "Sub" },
        ],
        [
          "ADD_TASK cross-list parent",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "list-1", parentId: "w1", title: "Sub" },
        ],
        [
          "ADD_TASK depth > 1",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "list-1", parentId: "c1", title: "Deep" },
        ],
        [
          "ADD_TASK completed parent",
          base,
          { type: "ADD_TASK", id: "t-new", listId: "list-1", parentId: "done-root", title: "Sub" },
        ],
        [
          "UPDATE_TASK missing task",
          base,
          { type: "UPDATE_TASK", taskId: "ghost", patch: { title: "X" } },
        ],
        [
          "UPDATE_TASK empty title",
          base,
          { type: "UPDATE_TASK", taskId: "r1", patch: { title: "   " } },
        ],
        [
          "TOGGLE_TASK_COMPLETED missing task",
          base,
          { type: "TOGGLE_TASK_COMPLETED", taskId: "ghost" },
        ],
        [
          "TOGGLE_TASK_STARRED missing task",
          base,
          { type: "TOGGLE_TASK_STARRED", taskId: "ghost" },
        ],
        ["DELETE_TASK missing task", base, { type: "DELETE_TASK", taskId: "ghost" }],
        [
          "CLEAR_COMPLETED_TASKS missing list",
          base,
          { type: "CLEAR_COMPLETED_TASKS", listId: "ghost" },
        ],
        [
          "MOVE_TASK_TO_LIST missing task",
          base,
          { type: "MOVE_TASK_TO_LIST", taskId: "ghost", targetListId: "list-2" },
        ],
        [
          "MOVE_TASK_TO_LIST missing target list",
          base,
          { type: "MOVE_TASK_TO_LIST", taskId: "r1", targetListId: "ghost" },
        ],
        [
          "INDENT_TASK missing task",
          base,
          { type: "INDENT_TASK", taskId: "ghost", targetParentId: "r2" },
        ],
        [
          "INDENT_TASK missing target parent",
          base,
          { type: "INDENT_TASK", taskId: "r1", targetParentId: "ghost" },
        ],
        [
          "INDENT_TASK self indent",
          base,
          { type: "INDENT_TASK", taskId: "r1", targetParentId: "r1" },
        ],
        [
          "INDENT_TASK cross-list",
          base,
          { type: "INDENT_TASK", taskId: "r1", targetParentId: "w1" },
        ],
        [
          "INDENT_TASK target parent is subtask",
          base,
          { type: "INDENT_TASK", taskId: "r1", targetParentId: "c1" },
        ],
        [
          "INDENT_TASK target parent completed",
          base,
          { type: "INDENT_TASK", taskId: "r1", targetParentId: "done-root" },
        ],
        [
          "INDENT_TASK already subtask of different parent",
          base,
          { type: "INDENT_TASK", taskId: "c1", targetParentId: "r2" },
        ],
        [
          "INDENT_TASK task has subtasks",
          base,
          { type: "INDENT_TASK", taskId: "p1", targetParentId: "r2" },
        ],
        ["OUTDENT_TASK missing task", base, { type: "OUTDENT_TASK", taskId: "ghost" }],
        [
          "REORDER_TASKS missing list",
          base,
          { type: "REORDER_TASKS", listId: "ghost", parentId: null, orderedTaskIds: [] },
        ],
        [
          "REORDER_TASKS missing parent",
          base,
          { type: "REORDER_TASKS", listId: "list-1", parentId: "ghost", orderedTaskIds: [] },
        ],
        [
          "REORDER_TASKS cross-list parent",
          base,
          { type: "REORDER_TASKS", listId: "list-1", parentId: "w1", orderedTaskIds: [] },
        ],
        [
          "REORDER_TASKS subtask parent (depth > 1)",
          base,
          { type: "REORDER_TASKS", listId: "list-1", parentId: "c1", orderedTaskIds: [] },
        ],
        [
          "REORDER_TASKS unknown task in orderedTaskIds",
          base,
          {
            type: "REORDER_TASKS",
            listId: "list-1",
            parentId: null,
            orderedTaskIds: ["r1", "ghost"],
          },
        ],
        [
          "REORDER_TASKS cross-group task in orderedTaskIds",
          base,
          {
            type: "REORDER_TASKS",
            listId: "list-1",
            parentId: null,
            orderedTaskIds: ["r1", "c1"],
          },
        ],
        [
          "PRUNE_COMPLETED_TASKS missing task",
          base,
          { type: "PRUNE_COMPLETED_TASKS", taskIds: ["ghost"] },
        ],
        [
          "PRUNE_COMPLETED_TASKS active task",
          base,
          { type: "PRUNE_COMPLETED_TASKS", taskIds: ["r1"] },
        ],
        [
          "PRUNE_COMPLETED_TASKS completed subtask",
          base,
          { type: "PRUNE_COMPLETED_TASKS", taskIds: ["done-sub"] },
        ],
        [
          "PRUNE_COMPLETED_TASKS mixed root and its completed subtask",
          base,
          { type: "PRUNE_COMPLETED_TASKS", taskIds: ["done-root", "done-sub"] },
        ],
        [
          "PRUNE_COMPLETED_TASKS completed root with active child",
          withMalformedRoot,
          { type: "PRUNE_COMPLETED_TASKS", taskIds: ["malformed-done-root"] },
        ],
      ];

      const results = cases.map(([label, state, action]) => {
        const failed = expectBatchFailed(applyBatchActions(state.snapshot, [action], 500));
        const next = workspaceReducer(state, {
          type: "APPLY_BATCH_ACTIONS",
          actions: [action],
          now: 500,
          undoId: "u-err",
        });
        return {
          label,
          failedIndex: failed.failedIndex,
          hasReason: failed.reason.length > 0,
          unchangedState: next === state,
        };
      });

      expect(results).toEqual(
        cases.map(([label]) => ({
          label,
          failedIndex: 0,
          hasReason: true,
          unchangedState: true,
        })),
      );
    });

    it("treats all idempotent no-op categories as skipped without mutating state when all steps are no-ops", () => {
      const base = createSeededState();
      const orderedRoots = base.snapshot.tasks
        .filter((t) => t.listId === "list-1" && t.parentId === null)
        .sort((a, b) => a.position - b.position)
        .map((t) => t.id);

      const noOps: BatchableWorkspaceAction[] = [
        { type: "RENAME_LIST", listId: "list-2", title: "  Work  " },
        { type: "SET_LIST_SORT_MODE", listId: "list-1", sortMode: "manual" },
        { type: "UPDATE_TASK", taskId: "r1", patch: {} },
        {
          type: "UPDATE_TASK",
          taskId: "r1",
          patch: { title: "  Root 1  ", notes: "", dueDate: null },
        },
        { type: "CLEAR_COMPLETED_TASKS", listId: "list-2" },
        // Subtask moved to same list must stay a no-op and must NOT be promoted to root.
        { type: "MOVE_TASK_TO_LIST", taskId: "c1", targetListId: "list-1" },
        { type: "INDENT_TASK", taskId: "c1", targetParentId: "p1" },
        // Already-indented completed parent-child pair must also be an idempotent no-op.
        { type: "INDENT_TASK", taskId: "done-sub", targetParentId: "done-root" },
        { type: "OUTDENT_TASK", taskId: "r1" },
        {
          type: "REORDER_TASKS",
          listId: "list-1",
          parentId: null,
          orderedTaskIds: orderedRoots,
        },
        // Valid partial subset matching the leading root task keeps all positions identical.
        {
          type: "REORDER_TASKS",
          listId: "list-1",
          parentId: null,
          orderedTaskIds: [orderedRoots[0]],
        },
        { type: "PRUNE_COMPLETED_TASKS", taskIds: [] },
      ];

      const dryRun = expectBatchOk(applyBatchActions(base.snapshot, noOps, 999));
      expect(dryRun.appliedCount).toBe(0);
      expect(dryRun.skippedCount).toBe(noOps.length);
      expect(dryRun.snapshot).toBe(base.snapshot);
      expect(dryRun.snapshot.updatedAt).toBe(base.snapshot.updatedAt);

      const committed = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: noOps,
        now: 999,
        undoId: "u-noop",
      });
      expect(committed).toBe(base);
      expect(committed.undoEntry).toBe(base.undoEntry);

      // Mixing no-ops with one real mutation counts only applied changes in the default label.
      const mixed = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: [...noOps, { type: "TOGGLE_TASK_STARRED", taskId: "r1" }],
        now: 999,
        undoId: "u-mixed",
      });
      expect(mixed.undoEntry?.label).toBe("Applied 1 change");
      expect(mixed.snapshot.tasks.find((t) => t.id === "c1")?.parentId).toBe("p1");
      expect(mixed.snapshot.tasks.find((t) => t.id === "r1")?.isStarred).toBe(true);
    });

    it("applies REORDER_TASKS when it switches sortMode to manual even if zero task positions change", () => {
      const base = applyActions([
        { type: "ADD_LIST", id: "empty-list", title: "Empty", now: 10 },
        { type: "SET_LIST_SORT_MODE", listId: "empty-list", sortMode: "title", now: 11 },
      ]);

      const result = expectBatchOk(
        applyBatchActions(
          base.snapshot,
          [{ type: "REORDER_TASKS", listId: "empty-list", parentId: null, orderedTaskIds: [] }],
          200,
        ),
      );
      expect(result.appliedCount).toBe(1);
      expect(result.skippedCount).toBe(0);
      expect(result.snapshot.lists.find((l) => l.id === "empty-list")?.sortMode).toBe("manual");
    });

    it("enforces a single monotonic timestamp across steps including PRUNE_COMPLETED_TASKS and non-finite now", () => {
      const base = createSeededState();
      // list-1.updatedAt is 100 while base.snapshot.updatedAt is 18.
      const omittedNow = expectBatchOk(
        applyBatchActions(base.snapshot, [{ type: "TOGGLE_TASK_STARRED", taskId: "r1" }]),
      );
      expect(omittedNow.snapshot.updatedAt).toBe(101);

      for (const badNow of [50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const result = expectBatchOk(
          applyBatchActions(base.snapshot, [{ type: "TOGGLE_TASK_STARRED", taskId: "r1" }], badNow),
        );
        expect(result.snapshot.updatedAt).toBe(101);
        expect(result.snapshot.tasks.find((t) => t.id === "r1")?.updatedAt).toBe(101);
      }

      // Deduplicated valid root IDs prune cleanly and reuse the exact same batch effectiveNow (no +1 drift).
      const combined = expectBatchOk(
        applyBatchActions(
          base.snapshot,
          [
            { type: "ADD_TASK", id: "fresh", listId: "list-1", title: "Fresh" },
            { type: "PRUNE_COMPLETED_TASKS", taskIds: ["done-root", "done-root"] },
          ],
          500,
        ),
      );
      expect(combined.appliedCount).toBe(2);
      expect(combined.snapshot.updatedAt).toBe(500);
      expect(combined.snapshot.tasks.find((t) => t.id === "fresh")?.updatedAt).toBe(500);
      expect(combined.snapshot.tasks.some((t) => t.id === "done-root")).toBe(false);
      expect(combined.snapshot.tasks.some((t) => t.id === "done-sub")).toBe(false);
    });

    it("handles custom, whitespace-only, singular, and plural undo labels", () => {
      const base = createSeededState();

      const custom = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: [{ type: "TOGGLE_TASK_STARRED", taskId: "r1" }],
        now: 200,
        undoId: "u-custom",
        undoLabel: "  AI organized tasks  ",
      });
      expect(custom.undoEntry?.label).toBe("AI organized tasks");

      const blankLabel = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: [{ type: "TOGGLE_TASK_STARRED", taskId: "r1" }],
        now: 200,
        undoId: "u-blank",
        undoLabel: "   ",
      });
      expect(blankLabel.undoEntry?.label).toBe("Applied 1 change");

      const plural = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: [
          { type: "TOGGLE_TASK_STARRED", taskId: "r1" },
          { type: "TOGGLE_TASK_STARRED", taskId: "r2" },
        ],
        now: 200,
        undoId: "u-plural",
      });
      expect(plural.undoEntry?.label).toBe("Applied 2 changes");
    });

    it("rolls back deleting a parent when a later step updates its cascade-deleted subtask", () => {
      const base = createSeededState();
      expect(base.undoEntry).not.toBeNull();
      const snapshotBefore = structuredClone(base.snapshot);
      const p1Before = base.snapshot.tasks.find((t) => t.id === "p1");
      const c1Before = base.snapshot.tasks.find((t) => t.id === "c1");
      expect(p1Before).toBeDefined();
      expect(c1Before).toBeDefined();

      const actions: BatchableWorkspaceAction[] = [
        { type: "DELETE_TASK", taskId: "p1" },
        { type: "UPDATE_TASK", taskId: "c1", patch: { title: "Updated subtask" } },
      ];

      const result = applyBatchActions(base.snapshot, actions, 300);
      if (result.ok) {
        throw new Error(
          `Expected batch to fail, succeeded with applied=${result.appliedCount}, skipped=${result.skippedCount}`,
        );
      }

      expect(result.ok).toBe(false);
      expect(result.failedIndex).toBe(1);
      expect(result.reason.length).toBeGreaterThan(0);
      expect(result.reason).toContain("c1");
      expect(base.snapshot).toEqual(snapshotBefore);
      expect(base.snapshot.tasks.find((t) => t.id === "p1")).toBe(p1Before);
      expect(base.snapshot.tasks.find((t) => t.id === "c1")).toBe(c1Before);

      const next = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions,
        now: 300,
        undoId: "u-cascade-fail",
      });
      expect(next).toBe(base);
      expect(next.undoEntry).toBe(base.undoEntry);
    });

    it("chains ADD_TASK, TOGGLE_TASK_COMPLETED, and PRUNE_COMPLETED_TASKS on a newly created root task", () => {
      const base = createSeededState();
      const actions: BatchableWorkspaceAction[] = [
        { type: "ADD_TASK", id: "ephemeral-root", listId: "list-1", title: "Ephemeral root" },
        { type: "TOGGLE_TASK_COMPLETED", taskId: "ephemeral-root" },
        { type: "PRUNE_COMPLETED_TASKS", taskIds: ["ephemeral-root"] },
      ];

      const dryRun = expectBatchOk(applyBatchActions(base.snapshot, actions, 400));
      expect(dryRun.appliedCount).toBe(3);
      expect(dryRun.skippedCount).toBe(0);
      expect(dryRun.snapshot.updatedAt).toBe(400);
      expect(dryRun.snapshot.tasks.some((t) => t.id === "ephemeral-root")).toBe(false);

      const committed = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions,
        now: 400,
        undoId: "u-ephemeral-prune",
      });
      expect(committed.snapshot.tasks.some((t) => t.id === "ephemeral-root")).toBe(false);
      expect(committed.undoEntry).toEqual({
        id: "u-ephemeral-prune",
        label: "Applied 3 changes",
        previousSnapshot: base.snapshot,
      });

      const undone = workspaceReducer(committed, { type: "UNDO" });
      expect(undone.snapshot).toBe(base.snapshot);
      expect(undone.undoEntry).toBeNull();
    });

    it("handles subtask REORDER_TASKS in batch mode for both applied and idempotent no-op cases", () => {
      const base = applyActions(
        [
          {
            type: "ADD_TASK",
            id: "c2",
            listId: "list-1",
            parentId: "p1",
            title: "Child 2",
            now: 19,
          },
          {
            type: "ADD_TASK",
            id: "c3",
            listId: "list-1",
            parentId: "p1",
            title: "Child 3",
            now: 20,
          },
          { type: "TOGGLE_TASK_COMPLETED", taskId: "r2", now: 21, undoId: "u-pending" },
        ],
        createSeededState(),
      );
      expect(base.undoEntry).not.toBeNull();

      const subtaskOrderOf = (state: WorkspaceState) =>
        state.snapshot.tasks
          .filter((t) => t.listId === "list-1" && t.parentId === "p1")
          .sort((a, b) => a.position - b.position)
          .map((t) => t.id);

      expect(subtaskOrderOf(base)).toEqual(["c1", "c2", "c3"]);

      // Applied case: swap c2 and c3 while keeping c1 in place.
      const reorderActions: BatchableWorkspaceAction[] = [
        {
          type: "REORDER_TASKS",
          listId: "list-1",
          parentId: "p1",
          orderedTaskIds: ["c1", "c3", "c2"],
        },
      ];
      const appliedDryRun = expectBatchOk(applyBatchActions(base.snapshot, reorderActions, 500));
      expect(appliedDryRun.appliedCount).toBe(1);
      expect(appliedDryRun.skippedCount).toBe(0);

      const appliedById = new Map(appliedDryRun.snapshot.tasks.map((t) => [t.id, t]));
      expect(appliedById.get("c1")?.position).toBe(0);
      expect(appliedById.get("c3")?.position).toBe(1);
      expect(appliedById.get("c2")?.position).toBe(2);
      expect(appliedById.get("c1")?.updatedAt).toBe(12);
      expect(appliedById.get("p1")?.updatedAt).toBe(11);
      expect(appliedById.get("c2")?.updatedAt).toBe(500);
      expect(appliedById.get("c3")?.updatedAt).toBe(500);

      const committed = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: reorderActions,
        now: 500,
        undoId: "u-sub-reorder",
      });
      expect(committed.undoEntry).toEqual({
        id: "u-sub-reorder",
        label: "Applied 1 change",
        previousSnapshot: base.snapshot,
      });
      expect(subtaskOrderOf(committed)).toEqual(["c1", "c3", "c2"]);

      const undone = workspaceReducer(committed, { type: "UNDO" });
      expect(undone.snapshot).toBe(base.snapshot);
      expect(subtaskOrderOf(undone)).toEqual(["c1", "c2", "c3"]);

      // Idempotent no-op case: requesting the already-current subtask order.
      const noOpActions: BatchableWorkspaceAction[] = [
        {
          type: "REORDER_TASKS",
          listId: "list-1",
          parentId: "p1",
          orderedTaskIds: ["c1", "c2", "c3"],
        },
      ];
      const noOpDryRun = expectBatchOk(applyBatchActions(base.snapshot, noOpActions, 600));
      expect(noOpDryRun.appliedCount).toBe(0);
      expect(noOpDryRun.skippedCount).toBe(1);
      expect(noOpDryRun.snapshot).toBe(base.snapshot);
      expect(noOpDryRun.snapshot.updatedAt).toBe(base.snapshot.updatedAt);

      const unchanged = workspaceReducer(base, {
        type: "APPLY_BATCH_ACTIONS",
        actions: noOpActions,
        now: 600,
        undoId: "u-sub-noop",
      });
      expect(unchanged).toBe(base);
      expect(unchanged.undoEntry).toBe(base.undoEntry);
      const unchangedById = new Map(unchanged.snapshot.tasks.map((t) => [t.id, t]));
      expect(unchangedById.get("c1")?.updatedAt).toBe(12);
      expect(unchangedById.get("c2")?.updatedAt).toBe(19);
      expect(unchangedById.get("c3")?.updatedAt).toBe(20);
    });

    it("rejects excluded action types and omitted per-step fields at compile time", () => {
      const snap = createEmptyWorkspace({ now: () => 100, createId: () => "list-1" });
      const rejected: readonly BatchableWorkspaceAction[] = [
        // @ts-expect-error HYDRATE is excluded from BatchableWorkspaceAction
        { type: "HYDRATE", snapshot: snap },
        // @ts-expect-error UNDO is excluded from BatchableWorkspaceAction
        { type: "UNDO" },
        // @ts-expect-error DISMISS_UNDO is excluded from BatchableWorkspaceAction
        { type: "DISMISS_UNDO" },
        // @ts-expect-error REPLACE_WORKSPACE is excluded from BatchableWorkspaceAction
        { type: "REPLACE_WORKSPACE", snapshot: snap, now: 1, undoId: "u" },
        // @ts-expect-error APPLY_BATCH_ACTIONS is excluded from BatchableWorkspaceAction
        { type: "APPLY_BATCH_ACTIONS", actions: [], now: 1, undoId: "u" },
        // @ts-expect-error per-step now is omitted from BatchableWorkspaceAction
        { type: "ADD_LIST", id: "l", title: "L", now: 1 },
        // @ts-expect-error per-step undoId is omitted from BatchableWorkspaceAction
        { type: "DELETE_TASK", taskId: "r1", undoId: "u" },
      ];
      expect(rejected).toHaveLength(7);
    });
  });

  describe("sibling group isolation without delimiter collisions", () => {
    it("does not renumber unrelated tasks sharing __root__ sentinel or :: delimiters", () => {
      const base = createInitialWorkspaceState({
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        updatedAt: 100,
        lists: [
          { id: "a", title: "A", sortMode: "manual", createdAt: 1, updatedAt: 1 },
          { id: "a::b", title: "A::B", sortMode: "manual", createdAt: 1, updatedAt: 1 },
        ],
        tasks: [
          {
            id: "__root__",
            listId: "a",
            parentId: null,
            title: "Sentinel root",
            notes: "",
            dueDate: null,
            isCompleted: false,
            isStarred: false,
            position: 4,
            createdAt: 1,
            updatedAt: 1,
            completedAt: null,
          },
          {
            id: "b::c",
            listId: "a",
            parentId: null,
            title: "Delimiter parent",
            notes: "",
            dueDate: null,
            isCompleted: false,
            isStarred: false,
            position: 8,
            createdAt: 2,
            updatedAt: 2,
            completedAt: null,
          },
          {
            id: "c",
            listId: "a::b",
            parentId: null,
            title: "Other list parent",
            notes: "",
            dueDate: null,
            isCompleted: false,
            isStarred: false,
            position: 7,
            createdAt: 3,
            updatedAt: 3,
            completedAt: null,
          },
          {
            id: "other-sub",
            listId: "a::b",
            parentId: "c",
            title: "Other list subtask",
            notes: "",
            dueDate: null,
            isCompleted: false,
            isStarred: false,
            position: 9,
            createdAt: 4,
            updatedAt: 4,
            completedAt: null,
          },
        ],
      });

      const addedSub = workspaceReducer(base, {
        type: "ADD_TASK",
        id: "sentinel-sub",
        listId: "a",
        parentId: "__root__",
        title: "Sub of sentinel",
        now: 110,
      });
      const rootTaskAfter = addedSub.snapshot.tasks.find((t) => t.id === "__root__");
      const sentinelSubAfter = addedSub.snapshot.tasks.find((t) => t.id === "sentinel-sub");
      expect(rootTaskAfter).toBe(base.snapshot.tasks[0]);
      expect(sentinelSubAfter?.position).toBe(0);

      const addedDelimSub = workspaceReducer(addedSub, {
        type: "ADD_TASK",
        id: "delim-sub",
        listId: "a",
        parentId: "b::c",
        title: "Sub of delimiter parent",
        now: 120,
      });
      const otherListSubAfter = addedDelimSub.snapshot.tasks.find((t) => t.id === "other-sub");
      expect(otherListSubAfter).toBe(base.snapshot.tasks[3]);
      expect(otherListSubAfter?.position).toBe(9);
    });
  });
});
