import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "./calendarDate";
import { parseWorkspaceSnapshotV2 } from "./schema";
import {
  WORKSPACE_SCHEMA_VERSION,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
} from "./types";
import { mergeWorkspaces } from "./workspaceMerge";
import { workspaceReducer } from "./workspaceReducer";

function list(id: string, overrides: Partial<TaskListEntity> = {}): TaskListEntity {
  return { id, title: id, sortMode: "manual", createdAt: 1, updatedAt: 1, ...overrides };
}

function task(id: string, overrides: Partial<TaskEntity> = {}): TaskEntity {
  return {
    id,
    listId: "l1",
    parentId: null,
    title: id,
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: false,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

function snapshot(
  tasks: readonly TaskEntity[],
  lists: readonly TaskListEntity[] = [list("l1")],
  updatedAt = 1,
): WorkspaceSnapshotV2 {
  return { schemaVersion: WORKSPACE_SCHEMA_VERSION, lists, tasks, updatedAt };
}

/** Replaces the tasks with the given ids by `change(task)`. */
function edit(
  source: WorkspaceSnapshotV2,
  changes: Readonly<Record<string, Partial<TaskEntity>>>,
  updatedAt?: number,
): WorkspaceSnapshotV2 {
  return {
    ...source,
    updatedAt: updatedAt ?? source.updatedAt,
    tasks: source.tasks.map((item) => {
      const change = changes[item.id];
      return change ? { ...item, ...change } : item;
    }),
  };
}

function withoutTasks(source: WorkspaceSnapshotV2, ...ids: string[]): WorkspaceSnapshotV2 {
  return { ...source, tasks: source.tasks.filter((item) => !ids.includes(item.id)) };
}

/**
 * Merges in both orders and checks what must hold for EVERY merge: the result is valid and
 * canonical (passes `parseWorkspaceSnapshotV2` unchanged) and both orders agree (symmetry).
 * Convergence is a protocol property (the base advances after a write), covered separately.
 */
function merge(base: WorkspaceSnapshotV2, local: WorkspaceSnapshotV2, remote: WorkspaceSnapshotV2) {
  const result = mergeWorkspaces(base, local, remote);
  const swapped = mergeWorkspaces(base, remote, local);

  expect(parseWorkspaceSnapshotV2(result.snapshot)).toEqual(result.snapshot);
  expect(swapped.snapshot).toEqual(result.snapshot);
  expect(swapped.notices).toEqual(result.notices);

  return result;
}

function byId(snap: WorkspaceSnapshotV2, id: string): TaskEntity {
  const found = snap.tasks.find((item) => item.id === id);
  if (!found) {
    throw new Error(`task ${id} not found`);
  }
  return found;
}

describe("mergeWorkspaces: identity and independent edits", () => {
  const base = snapshot([task("a", { position: 0 }), task("b", { position: 1 })]);

  it("returns the other side untouched (same reference) when one side did not change", () => {
    const changed = edit(base, { a: { title: "A2", updatedAt: 5 } }, 5);

    expect(mergeWorkspaces(base, base, changed).snapshot).toBe(changed);
    expect(mergeWorkspaces(base, changed, base).snapshot).toBe(changed);
    expect(mergeWorkspaces(base, { ...base }, changed).snapshot).toBe(changed);
  });

  it("keeps edits to different fields of the same task from both sides", () => {
    const local = edit(base, { a: { title: "Local title", updatedAt: 10 } }, 10);
    const remote = edit(base, { a: { notes: "Remote notes", updatedAt: 20 } }, 20);

    const { snapshot: merged } = merge(base, local, remote);

    expect(byId(merged, "a")).toMatchObject({
      title: "Local title",
      notes: "Remote notes",
      updatedAt: 20,
    });
    expect(merged.updatedAt).toBe(20);
  });

  it("keeps edits to different tasks from both sides", () => {
    const local = edit(base, { a: { isStarred: true, updatedAt: 3 } }, 3);
    const remote = edit(base, { b: { title: "B2", updatedAt: 4 } }, 4);

    const { snapshot: merged } = merge(base, local, remote);

    expect(byId(merged, "a").isStarred).toBe(true);
    expect(byId(merged, "b").title).toBe("B2");
  });

  it("keeps the same edit made on both sides", () => {
    const local = edit(base, { a: { title: "Same", updatedAt: 3 } }, 3);
    const remote = edit(base, { a: { title: "Same", updatedAt: 4 } }, 4);

    expect(byId(merge(base, local, remote).snapshot, "a").title).toBe("Same");
  });

  it("merges list renames and sort modes field by field", () => {
    const listBase = snapshot([], [list("l1", { title: "Home" })]);
    const local = {
      ...listBase,
      lists: [list("l1", { title: "Home", sortMode: "title", updatedAt: 5 })],
    };
    const remote = {
      ...listBase,
      lists: [list("l1", { title: "House", sortMode: "manual", updatedAt: 6 })],
    };

    expect(merge(listBase, local, remote).snapshot.lists).toEqual([
      list("l1", { title: "House", sortMode: "title", updatedAt: 6 }),
    ]);
  });
});

describe("mergeWorkspaces: same-field conflicts", () => {
  const base = snapshot([task("a")]);

  it("the entity with the newer updatedAt wins", () => {
    const local = edit(base, { a: { title: "Local", updatedAt: 10 } });
    const remote = edit(base, { a: { title: "Remote", updatedAt: 20 } });

    expect(byId(merge(base, local, remote).snapshot, "a").title).toBe("Remote");
    expect(byId(merge(base, remote, local).snapshot, "a").title).toBe("Remote");
  });

  it("falls back to a stable value comparison on an exact updatedAt tie, whichever side holds it", () => {
    const one = edit(base, { a: { title: "alpha", updatedAt: 10 } });
    const other = edit(base, { a: { title: "beta", updatedAt: 10 } });

    expect(byId(merge(base, one, other).snapshot, "a").title).toBe("beta");
    expect(byId(merge(base, other, one).snapshot, "a").title).toBe("beta");
  });

  it("compares the ENTITY's updatedAt, not the field's: a newer edit of another field wins the conflict", () => {
    // Local changed the title at t=10. Remote changed the title at t=5 and the notes at t=20,
    // so its entity updatedAt is 20 and its (older) title wins. Schema v2 has no per-field
    // timestamps; this test pins the documented limitation.
    const local = edit(base, { a: { title: "Local title", updatedAt: 10 } });
    const remote = edit(base, { a: { title: "Remote title", notes: "n", updatedAt: 20 } });

    const merged = byId(merge(base, local, remote).snapshot, "a");

    expect(merged.title).toBe("Remote title");
    expect(merged.notes).toBe("n");
  });

  it("resolves each field on its own: a conflict on one field does not drag the others", () => {
    const local = edit(base, { a: { title: "Local", isStarred: true, updatedAt: 30 } });
    const remote = edit(base, { a: { title: "Remote", notes: "n", updatedAt: 20 } });

    expect(byId(merge(base, local, remote).snapshot, "a")).toMatchObject({
      title: "Local",
      notes: "n",
      isStarred: true,
      updatedAt: 30,
    });
  });

  it("treats the completion flag and its timestamp as one unit", () => {
    const local = edit(base, { a: { isCompleted: true, completedAt: 50, updatedAt: 50 } });
    const remote = edit(base, { a: { isCompleted: true, completedAt: 60, updatedAt: 60 } });

    expect(byId(merge(base, local, remote).snapshot, "a")).toMatchObject({
      isCompleted: true,
      completedAt: 60,
    });
  });

  it("completing on one side and starring on the other keeps both", () => {
    const local = edit(base, { a: { isCompleted: true, completedAt: 50, updatedAt: 50 } });
    const remote = edit(base, { a: { isStarred: true, updatedAt: 60 } });

    expect(byId(merge(base, local, remote).snapshot, "a")).toMatchObject({
      isCompleted: true,
      completedAt: 50,
      isStarred: true,
    });
  });

  it("merges due dates field by field", () => {
    const local = edit(base, { a: { dueDate: calendarDate("2026-12-24"), updatedAt: 5 } });
    const remote = edit(base, { a: { title: "x", updatedAt: 6 } });

    expect(byId(merge(base, local, remote).snapshot, "a")).toMatchObject({
      dueDate: "2026-12-24",
      title: "x",
    });
  });

  it("merges a same-id task added on both sides", () => {
    const empty = snapshot([]);
    const local = snapshot([task("t", { title: "Local", updatedAt: 5 })]);
    const remote = snapshot([task("t", { title: "Remote", updatedAt: 9, createdAt: 0 })]);

    const merged = merge(empty, local, remote).snapshot;

    expect(merged.tasks).toHaveLength(1);
    expect(byId(merged, "t")).toMatchObject({ title: "Remote", createdAt: 0, updatedAt: 9 });
  });
});

describe("mergeWorkspaces: clock skew", () => {
  const base = snapshot([task("a"), task("b", { position: 1 })]);

  it("timestamps are ignored unless the same field conflicts: a far-past clock still applies its edit", () => {
    const local = edit(base, { a: { title: "From the future", updatedAt: 9_000_000_000_000 } });
    const remote = edit(base, { a: { notes: "From the past", updatedAt: 0 } });

    expect(byId(merge(base, local, remote).snapshot, "a")).toMatchObject({
      title: "From the future",
      notes: "From the past",
    });
  });

  it("an edit with a timestamp older than the base is not lost (undo restores old timestamps)", () => {
    const aged = edit(base, { a: { updatedAt: 100 } });
    const local = edit(aged, { a: { title: "Edited", updatedAt: 50 } });
    const remote = edit(aged, { b: { title: "B2", updatedAt: 200 } });

    const merged = merge(aged, local, remote).snapshot;

    expect(byId(merged, "a").title).toBe("Edited");
    expect(byId(merged, "b").title).toBe("B2");
  });

  it("only a real conflict lets the skewed clock win", () => {
    const local = edit(base, { a: { title: "Skewed", updatedAt: 9_000_000_000_000 } });
    const remote = edit(base, { a: { title: "Honest", updatedAt: 1_700_000_000_000 } });

    expect(byId(merge(base, local, remote).snapshot, "a").title).toBe("Skewed");
  });
});

describe("mergeWorkspaces: deletions", () => {
  const base = snapshot([task("a"), task("b", { position: 1 }), task("c", { position: 2 })]);

  it("a deletion wins over an edit of the same task, whichever side deletes", () => {
    const deleted = withoutTasks(base, "a");
    const edited = edit(base, { a: { title: "Edited", updatedAt: 99 } }, 99);

    expect(merge(base, deleted, edited).snapshot.tasks.map((item) => item.id)).toEqual(["b", "c"]);
    expect(merge(base, edited, deleted).snapshot.tasks.map((item) => item.id)).toEqual(["b", "c"]);
  });

  it("keeps additions from both sides and renumbers positions without gaps", () => {
    const local = withoutTasks(base, "a");
    const remote = snapshot([...base.tasks, task("d", { position: 3, createdAt: 5 })]);

    const merged = merge(base, local, remote).snapshot;

    expect(merged.tasks.map((item) => [item.id, item.position])).toEqual([
      ["b", 0],
      ["c", 1],
      ["d", 2],
    ]);
  });

  it("orders additions by (createdAt, id), not by side", () => {
    const local = snapshot([...base.tasks, task("z", { position: 3, createdAt: 7 })]);
    const remote = snapshot([...base.tasks, task("y", { position: 3, createdAt: 7 })]);

    const merged = merge(base, local, remote).snapshot;

    expect(merged.tasks.map((item) => item.id)).toEqual(["a", "b", "c", "y", "z"]);
    expect(merged.tasks.slice(3).map((item) => item.position)).toEqual([3, 4]);
  });

  it("deleting a task deletes its subtasks on that side, and the merge follows", () => {
    const withSub = snapshot([
      task("p"),
      task("s", { parentId: "p", title: "sub", position: 0 }),
      task("q", { position: 1 }),
    ]);
    const local = withoutTasks(withSub, "p", "s");
    const remote = edit(withSub, { s: { title: "sub edited", updatedAt: 9 } });

    expect(merge(withSub, local, remote).snapshot.tasks.map((item) => item.id)).toEqual(["q"]);
  });
});

describe("mergeWorkspaces: lists", () => {
  const twoLists = snapshot(
    [task("a", { listId: "l1" }), task("b", { listId: "l2" })],
    [list("l1", { createdAt: 1 }), list("l2", { createdAt: 2 })],
  );

  it("moves tasks added to a list deleted on the other side into the first list, with a notice", () => {
    const local: WorkspaceSnapshotV2 = {
      ...twoLists,
      tasks: [...twoLists.tasks, task("n", { listId: "l2", position: 1, createdAt: 9 })],
    };
    const remote: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [twoLists.lists[0]],
      tasks: twoLists.tasks.filter((item) => item.listId === "l1"),
    };

    const result = merge(twoLists, local, remote);

    expect(result.snapshot.lists.map((item) => item.id)).toEqual(["l1"]);
    expect(result.snapshot.tasks.map((item) => [item.id, item.listId])).toEqual([
      ["a", "l1"],
      ["n", "l1"],
    ]);
    expect(result.notices).toEqual([
      { kind: "tasks-moved", fromListTitle: "l2", toListTitle: "l1", count: 1 },
    ]);
  });

  it("delete wins over a move: a task moved out of a list deleted on the other side is gone", () => {
    const local = edit(twoLists, { b: { listId: "l1", position: 5, updatedAt: 9 } }, 9);
    const remote: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [twoLists.lists[0]],
      tasks: twoLists.tasks.filter((item) => item.listId === "l1"),
    };

    const result = merge(twoLists, local, remote);

    expect(result.snapshot.tasks.map((item) => item.id)).toEqual(["a"]);
    expect(result.notices).toEqual([]);
  });

  it("keeps one list when each side deleted a different list, so the workspace is never empty", () => {
    const local: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [twoLists.lists[1]],
      tasks: twoLists.tasks.filter((item) => item.listId === "l2"),
    };
    const remote: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [twoLists.lists[0]],
      tasks: twoLists.tasks.filter((item) => item.listId === "l1"),
    };

    const result = merge(twoLists, local, remote);

    expect(result.snapshot.lists.map((item) => item.id)).toEqual(["l1"]);
    expect(result.notices).toEqual([{ kind: "list-kept", listTitle: "l1" }]);
  });

  it("appends lists added on both sides by (createdAt, id)", () => {
    const local: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [...twoLists.lists, list("lz", { createdAt: 5 })],
    };
    const remote: WorkspaceSnapshotV2 = {
      ...twoLists,
      lists: [...twoLists.lists, list("ly", { createdAt: 5 })],
    };

    expect(merge(twoLists, local, remote).snapshot.lists.map((item) => item.id)).toEqual([
      "l1",
      "l2",
      "ly",
      "lz",
    ]);
  });

  it("does not count a subtask that follows its parent as moved to the first list", () => {
    const base = snapshot(
      [task("p", { listId: "l1" })],
      [list("l1", { createdAt: 1 }), list("l2", { createdAt: 2 }), list("l3", { createdAt: 3 })],
    );
    // Local deletes l3 and adds a subtask of p... in l3 is impossible, so: remote deletes l3
    // while local adds a task and a subtask of the (still existing) p, both in l3.
    const local: WorkspaceSnapshotV2 = {
      ...base,
      tasks: [
        ...base.tasks,
        task("s", { listId: "l3", parentId: "p", createdAt: 5 }),
        task("n", { listId: "l3", createdAt: 6 }),
      ],
    };
    const remote: WorkspaceSnapshotV2 = { ...base, lists: base.lists.filter((x) => x.id !== "l3") };

    const result = merge(base, local, remote);

    expect(byId(result.snapshot, "s").listId).toBe("l1");
    expect(result.notices).toEqual([
      { kind: "tasks-moved", fromListTitle: "l3", toListTitle: "l1", count: 2 },
    ]);
  });
});

describe("mergeWorkspaces: hierarchy repair", () => {
  it("concurrent indents that would nest two levels promote the deeper task to the top level", () => {
    const base = snapshot([
      task("a", { position: 0 }),
      task("b", { position: 1 }),
      task("t", { position: 2 }),
    ]);
    // Local: t under a. Remote: a under b. Result would be t -> a -> b.
    const local = edit(base, { t: { parentId: "a", position: 0, updatedAt: 5 } });
    const remote = edit(base, { a: { parentId: "b", position: 0, updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "a").parentId).toBe("b");
    expect(byId(merged, "t").parentId).toBeNull();
  });

  it("a chain A→B→C keeps B under C and promotes A", () => {
    const base = snapshot([task("a"), task("b", { position: 1 }), task("c", { position: 2 })]);
    const local = edit(base, { a: { parentId: "b", updatedAt: 5 } });
    const remote = edit(base, { b: { parentId: "c", updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "a").parentId).toBeNull();
    expect(byId(merged, "b").parentId).toBe("c");
    expect(byId(merged, "c").parentId).toBeNull();
  });

  it("a cycle A→B→A promotes both, evaluated on the same state so order cannot matter", () => {
    const base = snapshot([task("a"), task("b", { position: 1 })]);
    const local = edit(base, { a: { parentId: "b", updatedAt: 5 } });
    const remote = edit(base, { b: { parentId: "a", updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(merged.tasks.map((item) => item.parentId)).toEqual([null, null]);
  });

  it("a self-parent is promoted", () => {
    const base = snapshot([task("a"), task("b", { position: 1 })]);
    const local = edit(base, { a: { parentId: "a", updatedAt: 5 } });
    const remote = edit(base, { b: { title: "B2", updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "a").parentId).toBeNull();
    expect(byId(merged, "b").title).toBe("B2");
  });

  it("an orphan whose parent was deleted on the other side becomes a top-level task, last", () => {
    const base = snapshot([task("p"), task("q", { position: 1 })]);
    const local: WorkspaceSnapshotV2 = {
      ...base,
      tasks: [...base.tasks, task("s", { parentId: "p", createdAt: 5 })],
    };
    const remote = withoutTasks(base, "p");

    const merged = merge(base, local, remote).snapshot;

    expect(merged.tasks.map((item) => [item.id, item.parentId, item.position])).toEqual([
      ["q", null, 0],
      ["s", null, 1],
    ]);
  });

  it("an orphan promoted from a deleted parent keeps its own subtree valid (depth is judged after orphans)", () => {
    const base = snapshot([task("p"), task("s", { parentId: "p" }), task("x", { position: 1 })]);
    // Remote deletes p only (s becomes an orphan), local nests x under s? Not allowed locally
    // (s is a subtask), so local nests x under p and remote deletes p: x is orphaned too.
    const local = edit(base, { x: { parentId: "p", position: 1, updatedAt: 5 } });
    const remote = withoutTasks(base, "p", "s");

    const merged = merge(base, local, remote).snapshot;

    expect(merged.tasks.map((item) => [item.id, item.parentId])).toEqual([["x", null]]);
  });

  it("a subtask whose parent was moved to another list on the other side follows the parent", () => {
    const base = snapshot([task("p")], [list("l1"), list("l2", { createdAt: 2 })]);
    const local: WorkspaceSnapshotV2 = {
      ...base,
      tasks: [...base.tasks, task("s", { parentId: "p", createdAt: 5 })],
    };
    const remote = edit(base, { p: { listId: "l2", updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "s")).toMatchObject({ parentId: "p", listId: "l2" });
  });

  it("an active subtask added under a parent completed on the other side reopens the parent", () => {
    const base = snapshot([task("p")]);
    const local: WorkspaceSnapshotV2 = {
      ...base,
      tasks: [...base.tasks, task("s", { parentId: "p", createdAt: 5 })],
    };
    const remote = edit(base, { p: { isCompleted: true, completedAt: 7, updatedAt: 7 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "p")).toMatchObject({ isCompleted: false, completedAt: null });
    expect(byId(merged, "s").isCompleted).toBe(false);
  });

  it("keeps a completed parent when its subtasks are all completed too", () => {
    const base = snapshot([task("p"), task("s", { parentId: "p" })]);
    const local = edit(base, {
      p: { isCompleted: true, completedAt: 7, updatedAt: 7 },
      s: { isCompleted: true, completedAt: 7, updatedAt: 7 },
    });
    const remote = edit(base, { p: { title: "P2", updatedAt: 8 } });

    expect(byId(merge(base, local, remote).snapshot, "p")).toMatchObject({
      isCompleted: true,
      title: "P2",
    });
  });
});

describe("mergeWorkspaces: positions", () => {
  const base = snapshot([task("a", { position: 0 }), task("b", { position: 1 })]);

  it("two tasks added at the top on both sides get distinct dense positions", () => {
    // Each tab inserts at -1 and renumbers: the existing tasks shift by one on both sides.
    const local = snapshot([
      task("x", { position: 0, createdAt: 5 }),
      task("a", { position: 1 }),
      task("b", { position: 2 }),
    ]);
    const remote = snapshot([
      task("y", { position: 0, createdAt: 6 }),
      task("a", { position: 1 }),
      task("b", { position: 2 }),
    ]);

    const merged = merge(base, local, remote).snapshot;

    expect(
      [...merged.tasks].sort((p, q) => p.position - q.position).map((item) => item.id),
    ).toEqual(["x", "y", "a", "b"]);
    expect(merged.tasks.map((item) => item.position).sort((p, q) => p - q)).toEqual([0, 1, 2, 3]);
  });

  it("a reorder on one side and an edit on the other keep both", () => {
    const local = edit(base, {
      a: { position: 1, updatedAt: 5 },
      b: { position: 0, updatedAt: 5 },
    });
    const remote = edit(base, { a: { title: "A2", updatedAt: 6 } });

    const merged = merge(base, local, remote).snapshot;

    expect(byId(merged, "a")).toMatchObject({ title: "A2", position: 1 });
    expect(byId(merged, "b").position).toBe(0);
  });

  it("the position follows the placement when one side moved the task", () => {
    const lists = [list("l1"), list("l2", { createdAt: 2 })];
    const start = snapshot(
      [task("a", { position: 0 }), task("m", { listId: "l2", position: 0 })],
      lists,
    );
    const local = edit(start, { a: { listId: "l2", position: 0, updatedAt: 5 } });
    const remote = edit(start, { m: { title: "M2", updatedAt: 6 } });

    const merged = merge(start, local, remote).snapshot;

    expect(byId(merged, "a")).toMatchObject({ listId: "l2" });
    expect(
      merged.tasks
        .filter((item) => item.listId === "l2")
        .map((item) => item.position)
        .sort((p, q) => p - q),
    ).toEqual([0, 1]);
  });

  it("concurrent moves of the same task to different lists: the newer one wins, position included", () => {
    const lists = [list("l1"), list("l2", { createdAt: 2 }), list("l3", { createdAt: 3 })];
    const start = snapshot([task("a")], lists);
    const local = edit(start, { a: { listId: "l2", updatedAt: 5 } });
    const remote = edit(start, { a: { listId: "l3", updatedAt: 9 } });

    expect(byId(merge(start, local, remote).snapshot, "a").listId).toBe("l3");
  });

  it("an exact (position, createdAt) tie is ordered by id, not by array order", () => {
    const start = snapshot([]);
    const local = snapshot([task("m", { position: 0 }), task("k", { position: 0 })]);
    const remote = snapshot([task("k", { position: 0 }), task("m", { position: 0 })]);

    const merged = merge(start, local, remote).snapshot;

    expect(merged.tasks.map((item) => [item.id, item.position])).toEqual([
      ["k", 0],
      ["m", 1],
    ]);
  });
});

describe("mergeWorkspaces: symmetry on mixed scenarios", () => {
  const lists = [list("l1"), list("l2", { createdAt: 2 })];
  const base = snapshot(
    [
      task("a", { position: 0 }),
      task("b", { position: 1 }),
      task("c", { position: 2 }),
      task("s", { parentId: "a", position: 0 }),
      task("m", { listId: "l2", position: 0 }),
    ],
    lists,
  );

  const scenarios: readonly (readonly [string, WorkspaceSnapshotV2, WorkspaceSnapshotV2])[] = [
    [
      "title conflict + other-field edits",
      edit(base, { a: { title: "A-L", notes: "nl", updatedAt: 10 } }),
      edit(base, { a: { title: "A-R", isStarred: true, updatedAt: 10 } }),
    ],
    [
      "delete vs edit + addition",
      withoutTasks(base, "b"),
      {
        ...edit(base, { b: { title: "B2", updatedAt: 9 } }),
        tasks: [
          ...edit(base, { b: { title: "B2", updatedAt: 9 } }).tasks,
          task("n", { createdAt: 9 }),
        ],
      },
    ],
    [
      "move vs complete vs reorder",
      edit(base, { c: { listId: "l2", position: 5, updatedAt: 4 } }),
      edit(base, {
        c: { isCompleted: true, completedAt: 6, updatedAt: 6 },
        a: { position: 1, updatedAt: 6 },
        b: { position: 0, updatedAt: 6 },
      }),
    ],
    [
      "indent vs delete parent",
      edit(base, { c: { parentId: "b", position: 0, updatedAt: 5 } }),
      withoutTasks(base, "b"),
    ],
    [
      "both complete the parent with different timestamps",
      edit(base, { a: { isCompleted: true, completedAt: 8, updatedAt: 8 } }),
      edit(base, { a: { isCompleted: true, completedAt: 9, updatedAt: 9 } }),
    ],
    [
      "list rename vs list delete",
      { ...base, lists: [list("l1", { title: "Renamed", updatedAt: 5 }), lists[1]] },
      {
        ...base,
        lists: [lists[0]],
        tasks: base.tasks.filter((item) => item.listId === "l1"),
      },
    ],
    [
      "same title, different updatedAt and notes",
      edit(base, { b: { title: "Same", updatedAt: 5 } }),
      edit(base, { b: { title: "Same", notes: "r", updatedAt: 7 } }),
    ],
    [
      "dueDate vs starred vs title on different tasks",
      edit(base, { a: { dueDate: calendarDate("2027-01-01"), updatedAt: 3 } }),
      edit(base, { b: { isStarred: true, updatedAt: 4 }, c: { title: "C2", updatedAt: 4 } }),
    ],
  ];

  it.each(scenarios)("%s", (_name, local, remote) => {
    // `merge` asserts validity and symmetry for each scenario.
    const result = merge(base, local, remote);
    expect(result.snapshot.lists.length).toBeGreaterThan(0);
  });
});

describe("mergeWorkspaces: convergence of two tabs", () => {
  it("both tabs reach the same workspace whichever one merges first", () => {
    const base = snapshot([task("a"), task("b", { position: 1 })]);
    const tabA = edit(base, { a: { title: "A-from-A", updatedAt: 10 } });
    const tabB = edit(base, { a: { title: "A-from-B", updatedAt: 11 }, b: { isStarred: true } });

    // Tab A writes first and tab B merges (base: what B last saw), or the other way round.
    const bMerged = mergeWorkspaces(base, tabB, tabA).snapshot;
    const aMerged = mergeWorkspaces(base, tabA, tabB).snapshot;

    expect(aMerged).toEqual(bMerged);
    // Tab A then receives B's merge with nothing unsaved of its own: it adopts it as is.
    expect(mergeWorkspaces(tabA, tabA, bMerged).snapshot).toBe(bMerged);
  });
});

describe("mergeWorkspaces: REPLACE_WORKSPACE same-ID conflicts", () => {
  it("picks the imported record over a concurrent Tab B edit even when the backup timestamp is older", () => {
    const base = snapshot(
      [task("a", { title: "Original A", updatedAt: 100 })],
      [list("l1", { updatedAt: 100 })],
      100,
    );
    const concurrentTabBEdit = edit(base, { a: { title: "Tab B title", updatedAt: 120 } }, 120);
    const staleBackup = snapshot(
      [task("a", { title: "Imported title", updatedAt: 50 })],
      [list("l1", { updatedAt: 50 })],
      50,
    );

    // "Imported title" < "Tab B title" so a timestamp tie would pick Tab B, not the import.
    const replaced = workspaceReducer(
      { snapshot: base, undoEntry: null },
      { type: "REPLACE_WORKSPACE", snapshot: staleBackup, now: 150, undoId: "undo-import" },
    );

    expect(byId(replaced.snapshot, "a").updatedAt).toBe(150);
    const merged = merge(base, replaced.snapshot, concurrentTabBEdit).snapshot;
    expect(byId(merged, "a")).toMatchObject({ title: "Imported title", updatedAt: 150 });
  });

  it("uses monotonic maxExistingUpdatedAt + 1 so imported records beat concurrent edits under backward clock skew", () => {
    const base = snapshot(
      [
        task("a", { title: "Original A", position: 0, updatedAt: 100 }),
        task("b", { title: "Skewed B", position: 1, updatedAt: 200 }),
      ],
      [list("l1", { updatedAt: 100 })],
      100,
    );
    const concurrentTabBEdit = edit(base, { a: { title: "Tab B title", updatedAt: 120 } }, 120);
    const staleBackup = snapshot(
      [task("a", { title: "Imported title", position: 0, updatedAt: 50 })],
      [list("l1", { updatedAt: 50 })],
      50,
    );

    // "Imported title" < "Tab B title" and action.now (110) < Tab B edit (120).
    const replaced = workspaceReducer(
      { snapshot: base, undoEntry: null },
      { type: "REPLACE_WORKSPACE", snapshot: staleBackup, now: 110, undoId: "undo-import" },
    );

    expect(replaced.snapshot.updatedAt).toBe(201);
    const merged = merge(base, replaced.snapshot, concurrentTabBEdit).snapshot;
    expect(byId(merged, "a")).toMatchObject({ title: "Imported title", updatedAt: 201 });
  });
});
