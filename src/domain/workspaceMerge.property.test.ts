import { describe, expect, it } from "vite-plus/test";
import { createEmptyWorkspace, parseWorkspaceSnapshotV2 } from "./schema";
import type { TaskEntity, TaskListEntity, WorkspaceSnapshotV2, WorkspaceState } from "./types";
import { mergeWorkspaces } from "./workspaceMerge";
import {
  createInitialWorkspaceState,
  workspaceReducer,
  type WorkspaceAction,
} from "./workspaceReducer";

/**
 * Property tests: random histories, fixed seeds, so a failure names a seed that reproduces it.
 * They check what must hold for ANY input, not what a particular scenario expects:
 * - symmetry: swapping the two sides gives the same snapshot and the same notices (otherwise two
 *   tabs would merge to different results and never converge);
 * - invariants of the result (every task has a list, depth 1, parents in the same list,
 *   no active subtask under a completed parent, dense positions, at least one list);
 * - the result is the canonical form (parsing it again changes nothing);
 * - nothing is lost or invented: a task present on a side survives unless the other side deleted
 *   it from the base.
 */

const CASES = 1000;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function pickFrom<T>(items: readonly T[], next: () => number): T {
  return items[Math.floor(next() * items.length)];
}

function baseState(): WorkspaceState {
  return createInitialWorkspaceState(createEmptyWorkspace({ now: () => 1, createId: () => "l0" }));
}

/** Applies `count` random user actions through the real reducer, so every step is a valid state. */
function applyRandomActions(
  start: WorkspaceState,
  next: () => number,
  count: number,
  prefix: string,
  clock: { now: number },
  freezeClock: boolean,
): WorkspaceState {
  let state = start;
  for (let step = 0; step < count; step += 1) {
    const { lists, tasks } = state.snapshot;
    const now = freezeClock ? clock.now : (clock.now += 1);
    const id = `${prefix}${step}`;
    const list = pickFrom(lists, next);
    const task = tasks.length > 0 ? pickFrom(tasks, next) : undefined;
    const other = tasks.length > 0 ? pickFrom(tasks, next) : undefined;
    let action: WorkspaceAction | null = null;

    switch (Math.floor(next() * 14)) {
      case 0:
        action = { type: "ADD_LIST", id, title: `list ${id}`, now };
        break;
      case 1:
        action = {
          type: "RENAME_LIST",
          listId: list.id,
          title: `renamed ${Math.floor(next() * 3)}`,
          now,
        };
        break;
      case 2:
        action = { type: "DELETE_LIST", listId: list.id, now, undoId: id };
        break;
      case 3:
      case 4: {
        const parent = task && next() < 0.4 ? task : undefined;
        action = {
          type: "ADD_TASK",
          id,
          listId: parent ? parent.listId : list.id,
          title: `task ${id}`,
          now,
          parentId: parent && parent.parentId === null ? parent.id : null,
        };
        break;
      }
      case 5:
        if (task) {
          action = {
            type: "UPDATE_TASK",
            taskId: task.id,
            patch: { title: `edited ${Math.floor(next() * 3)}` },
            now,
          };
        }
        break;
      case 6:
        if (task) {
          action = { type: "TOGGLE_TASK_COMPLETED", taskId: task.id, now, undoId: id };
        }
        break;
      case 7:
        if (task) {
          action = { type: "TOGGLE_TASK_STARRED", taskId: task.id, now };
        }
        break;
      case 8:
        if (task) {
          action = { type: "DELETE_TASK", taskId: task.id, now, undoId: id };
        }
        break;
      case 9:
        if (task) {
          action = {
            type: "MOVE_TASK_TO_LIST",
            taskId: task.id,
            targetListId: list.id,
            now,
            undoId: id,
          };
        }
        break;
      case 10:
        if (task && other) {
          action = {
            type: "INDENT_TASK",
            taskId: task.id,
            targetParentId: other.id,
            now,
            undoId: id,
          };
        }
        break;
      case 11:
        if (task) {
          action = { type: "OUTDENT_TASK", taskId: task.id, now, undoId: id };
        }
        break;
      case 12:
        if (task) {
          const siblings = tasks
            .filter((item) => item.listId === task.listId && item.parentId === task.parentId)
            .map((item) => item.id)
            .sort(() => next() - 0.5);
          action = {
            type: "REORDER_TASKS",
            listId: task.listId,
            parentId: task.parentId,
            orderedTaskIds: siblings,
            now,
            undoId: id,
          };
        }
        break;
      default:
        action = { type: "CLEAR_COMPLETED_TASKS", listId: list.id, now, undoId: id };
    }

    if (action) {
      state = workspaceReducer(state, action);
    }
  }
  return state;
}

function canonical(value: unknown): WorkspaceSnapshotV2 {
  const parsed = parseWorkspaceSnapshotV2(JSON.parse(JSON.stringify(value)));
  if (parsed === null) {
    throw new Error("fixture is not a valid snapshot");
  }
  return parsed;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Edits a snapshot directly (not through the reducer): shapes no single action produces. */
function mutate(base: WorkspaceSnapshotV2, next: () => number, side: string): WorkspaceSnapshotV2 {
  let lists: Mutable<TaskListEntity>[] = base.lists.map((list) => ({ ...list }));
  let tasks: Mutable<TaskEntity>[] = base.tasks.map((item) => ({ ...item }));
  const listIds = ["l0", "l1", "l2", `${side}-list`];

  for (let step = 0, count = 1 + Math.floor(next() * 5); step < count; step += 1) {
    const task = tasks.length > 0 ? pickFrom(tasks, next) : undefined;
    const stamp = Math.floor(next() * 4);
    switch (Math.floor(next() * 9)) {
      case 0:
        if (lists.length > 1) {
          const gone = pickFrom(lists, next).id;
          lists = lists.filter((list) => list.id !== gone);
        }
        break;
      case 1:
        lists.push({
          id: pickFrom(listIds, next),
          title: `new ${side}`,
          sortMode: "manual",
          createdAt: stamp,
          updatedAt: stamp,
        });
        break;
      case 2:
        tasks = tasks.filter((item) => item !== task);
        break;
      case 3:
        tasks.push({
          id: next() < 0.3 ? "shared-new" : `${side}-t${step}`,
          listId: pickFrom(listIds, next),
          parentId: task && next() < 0.5 ? task.id : null,
          title: `added ${side}`,
          notes: "",
          dueDate: null,
          isCompleted: next() < 0.3,
          isStarred: false,
          position: Math.floor(next() * 4),
          createdAt: stamp,
          updatedAt: stamp,
          completedAt: null,
        });
        break;
      case 4:
        if (task) {
          task.title = `${side}${Math.floor(next() * 2)}`;
          task.updatedAt = stamp;
        }
        break;
      case 5:
        if (task) {
          task.isCompleted = !task.isCompleted;
          task.completedAt = task.isCompleted ? stamp : null;
          task.updatedAt = stamp;
        }
        break;
      case 6:
        if (task) {
          task.listId = pickFrom(listIds, next);
          task.parentId = next() < 0.6 ? pickFrom(tasks, next).id : null;
        }
        break;
      case 7:
        if (task) {
          task.position = Math.floor(next() * 4);
        }
        break;
      default:
        lists[0].title = `${side}-title${Math.floor(next() * 2)}`;
        lists[0].updatedAt = stamp;
    }
  }

  // A direct edit may produce something the schema rejects; the side then stays as it was.
  return (
    parseWorkspaceSnapshotV2({
      schemaVersion: 2,
      lists,
      tasks,
      updatedAt: Math.floor(next() * 4),
    }) ?? base
  );
}

function invariantViolation(snapshot: WorkspaceSnapshotV2): string | null {
  if (snapshot.lists.length === 0) {
    return "no list";
  }
  const byId = new Map(snapshot.tasks.map((item) => [item.id, item]));
  const listIds = new Set(snapshot.lists.map((list) => list.id));
  for (const item of snapshot.tasks) {
    if (!listIds.has(item.listId)) {
      return `task ${item.id} is in a list that does not exist`;
    }
    if (item.isCompleted !== (item.completedAt !== null)) {
      return `task ${item.id} has inconsistent completion fields`;
    }
    if (item.parentId !== null) {
      const parent = byId.get(item.parentId);
      if (!parent) {
        return `task ${item.id} is an orphan`;
      }
      if (parent.parentId !== null) {
        return `task ${item.id} is deeper than one level`;
      }
      if (parent.listId !== item.listId) {
        return `task ${item.id} is in another list than its parent`;
      }
      if (!item.isCompleted && parent.isCompleted) {
        return `active task ${item.id} under a completed parent`;
      }
    }
  }
  const positions = new Map<string, number[]>();
  for (const item of snapshot.tasks) {
    const key = `${item.listId}/${item.parentId}`;
    positions.set(key, [...(positions.get(key) ?? []), item.position]);
  }
  for (const [group, values] of positions) {
    if (!values.sort((a, b) => a - b).every((value, index) => value === index)) {
      return `positions of ${group} are not 0..n-1`;
    }
  }
  return null;
}

/** Runs every property on one (base, local, remote) triple; returns the first failure. */
function check(
  base: WorkspaceSnapshotV2,
  local: WorkspaceSnapshotV2,
  remote: WorkspaceSnapshotV2,
): string | null {
  const forward = mergeWorkspaces(base, local, remote);
  const backward = mergeWorkspaces(base, remote, local);
  if (JSON.stringify(forward) !== JSON.stringify(backward)) {
    return "not symmetric";
  }
  const violation = invariantViolation(forward.snapshot);
  if (violation !== null) {
    return violation;
  }
  if (JSON.stringify(canonical(forward.snapshot)) !== JSON.stringify(forward.snapshot)) {
    return "result is not in canonical form";
  }

  const ids = (snapshot: WorkspaceSnapshotV2) => new Set(snapshot.tasks.map((item) => item.id));
  const [inBase, inLocal, inRemote, inResult] = [base, local, remote, forward.snapshot].map(ids);
  for (const id of new Set([...inLocal, ...inRemote])) {
    const expected = inBase.has(id) ? inLocal.has(id) && inRemote.has(id) : true;
    if (inResult.has(id) !== expected) {
      return `task ${id} ${expected ? "was lost" : "should have been deleted"}`;
    }
  }
  for (const id of inResult) {
    if (!inLocal.has(id) && !inRemote.has(id)) {
      return `task ${id} was invented`;
    }
  }
  return null;
}

function failures(
  build: (seed: number) => [WorkspaceSnapshotV2, WorkspaceSnapshotV2, WorkspaceSnapshotV2],
) {
  const found: string[] = [];
  for (let seed = 1; seed <= CASES && found.length < 5; seed += 1) {
    const [base, local, remote] = build(seed);
    let problem: string | null;
    try {
      problem = check(base, local, remote);
    } catch (error) {
      problem = `threw ${String(error)}`;
    }
    if (problem !== null) {
      found.push(`seed ${seed}: ${problem}`);
    }
  }
  return found;
}

describe("mergeWorkspaces properties (fixed seeds)", () => {
  it("histories produced by the reducer: symmetric, valid, nothing lost or invented", () => {
    expect(
      failures((seed) => {
        const next = random(seed);
        const clock = { now: 1000 };
        const frozen = next() < 0.3; // many equal timestamps: the tie-breaks must decide
        const history = applyRandomActions(
          baseState(),
          next,
          3 + Math.floor(next() * 12),
          "B",
          clock,
          false,
        );
        const base = canonical(history.snapshot);
        const fork: WorkspaceState = { snapshot: base, undoEntry: null };
        const remoteClock = { now: clock.now };
        const local = applyRandomActions(
          fork,
          next,
          1 + Math.floor(next() * 6),
          "L",
          clock,
          frozen,
        );
        const remote = applyRandomActions(
          fork,
          next,
          1 + Math.floor(next() * 6),
          "R",
          remoteClock,
          frozen,
        );
        return [base, local.snapshot, remote.snapshot];
      }),
    ).toEqual([]);
  });

  it("snapshots edited directly (odd parents, lists and positions): same properties", () => {
    expect(
      failures((seed) => {
        const next = random(seed + 100_000);
        const history = applyRandomActions(
          baseState(),
          next,
          2 + Math.floor(next() * 10),
          "B",
          { now: 10 },
          false,
        );
        const base = canonical(history.snapshot);
        return [base, mutate(base, next, "a"), mutate(base, next, "b")];
      }),
    ).toEqual([]);
  });

  it("exercises real merges, not only the shortcuts", () => {
    let merged = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = random(seed + 100_000);
      const history = applyRandomActions(
        baseState(),
        next,
        2 + Math.floor(next() * 10),
        "B",
        { now: 10 },
        false,
      );
      const base = canonical(history.snapshot);
      const local = mutate(base, next, "a");
      const remote = mutate(base, next, "b");
      const result = mergeWorkspaces(base, local, remote).snapshot;
      if (result !== local && result !== remote) {
        merged += 1;
      }
    }
    // If the generator drifted into producing only one-sided changes, the properties above
    // would pass without testing the merge.
    expect(merged).toBeGreaterThan(CASES / 4);
  });
});
