import { normalizeTaskPositions, parseWorkspaceSnapshotV2 } from "./schema";
import {
  WORKSPACE_SCHEMA_VERSION,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
} from "./types";

/**
 * Something the user should hear about after a merge. Notices depend only on the merged
 * data, never on which side was "local", so both merge orders produce the same list.
 */
export type MergeNotice =
  | {
      readonly kind: "tasks-moved";
      readonly fromListTitle: string;
      readonly toListTitle: string;
      readonly count: number;
    }
  | { readonly kind: "list-kept"; readonly listTitle: string };

export interface MergeResult {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly notices: readonly MergeNotice[];
}

type Side = "local" | "remote";

interface Picked<T> {
  readonly value: T;
  /** The side the value came from; `null` when both sides agree (nothing was chosen). */
  readonly side: Side | null;
}

const LIST_FIELDS: readonly (keyof TaskListEntity)[] = [
  "id",
  "title",
  "sortMode",
  "createdAt",
  "updatedAt",
];

const TASK_FIELDS: readonly (keyof TaskEntity)[] = [
  "id",
  "listId",
  "parentId",
  "title",
  "notes",
  "dueDate",
  "isCompleted",
  "isStarred",
  "position",
  "createdAt",
  "updatedAt",
  "completedAt",
];

function isSame<T>(a: T, b: T): boolean {
  return a === b;
}

function isSameTuple<T extends readonly unknown[]>(a: T, b: T): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameEntity<T extends object>(a: T, b: T, fields: readonly (keyof T)[]): boolean {
  return a === b || fields.every((field) => a[field] === b[field]);
}

function sameEntities<T extends object>(
  a: readonly T[],
  b: readonly T[],
  fields: readonly (keyof T)[],
): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => sameEntity(item, b[i], fields)));
}

/** Structural equality, array order included. Used to short-circuit and to keep references. */
export function areWorkspacesEquivalent(a: WorkspaceSnapshotV2, b: WorkspaceSnapshotV2): boolean {
  return (
    a === b ||
    (a.updatedAt === b.updatedAt &&
      sameEntities(a.lists, b.lists, LIST_FIELDS) &&
      sameEntities(a.tasks, b.tasks, TASK_FIELDS))
  );
}

/**
 * Three-way choice for one value (or one atomic group of values).
 * - one side equals the base: the other side's change wins;
 * - both sides agree: that value;
 * - both changed it differently: `conflict` picks the winner. It must depend only on the two
 *   values, never on which one is local, or the two tabs would diverge.
 * `base` is `undefined` when the entity did not exist in the base (added on both sides).
 */
function pick<T>(
  base: T | undefined,
  local: T,
  remote: T,
  equals: (a: T, b: T) => boolean,
  conflict: (local: T, remote: T) => Side,
): Picked<T> {
  if (equals(local, remote)) {
    return { value: local, side: null };
  }
  if (base !== undefined && equals(local, base)) {
    return { value: remote, side: "remote" };
  }
  if (base !== undefined && equals(remote, base)) {
    return { value: local, side: "local" };
  }
  return conflict(local, remote) === "local"
    ? { value: local, side: "local" }
    : { value: remote, side: "remote" };
}

/**
 * Same-field conflict: the entity with the newer `updatedAt` wins (the entity's, because
 * schema v2 has no per-field timestamps), and an exact tie falls to a stable comparison of
 * the serialized values.
 */
function resolveByRecency(
  localAt: number,
  remoteAt: number,
  local: unknown,
  remote: unknown,
): Side {
  if (localAt !== remoteAt) {
    return localAt > remoteAt ? "local" : "remote";
  }
  return JSON.stringify(local) > JSON.stringify(remote) ? "local" : "remote";
}

/** Timestamps: the later one wins a conflict (`updatedAt`) or the earlier one (`createdAt`). */
const preferLarger = (local: number, remote: number): Side => (local > remote ? "local" : "remote");
const preferSmaller = (local: number, remote: number): Side =>
  local < remote ? "local" : "remote";

function compareCreated(
  a: { readonly createdAt: number; readonly id: string },
  b: { readonly createdAt: number; readonly id: string },
): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function mergeList(
  base: TaskListEntity | undefined,
  local: TaskListEntity,
  remote: TaskListEntity,
): TaskListEntity {
  const byRecency = (a: unknown, b: unknown): Side =>
    resolveByRecency(local.updatedAt, remote.updatedAt, a, b);

  return {
    id: local.id,
    title: pick(base?.title, local.title, remote.title, isSame, byRecency).value,
    sortMode: pick(base?.sortMode, local.sortMode, remote.sortMode, isSame, byRecency).value,
    createdAt: pick(base?.createdAt, local.createdAt, remote.createdAt, isSame, preferSmaller)
      .value,
    updatedAt: pick(base?.updatedAt, local.updatedAt, remote.updatedAt, isSame, preferLarger).value,
  };
}

type Completion = readonly [isCompleted: boolean, completedAt: number | null];
type Placement = readonly [listId: string, parentId: string | null];

function mergeTask(
  base: TaskEntity | undefined,
  local: TaskEntity,
  remote: TaskEntity,
): TaskEntity {
  const byRecency = (a: unknown, b: unknown): Side =>
    resolveByRecency(local.updatedAt, remote.updatedAt, a, b);

  // Groups that must stay consistent are chosen as one unit: a completion flag taken from one
  // side with the timestamp of the other, or a list from one side with the parent of the other,
  // would describe a task neither tab ever had.
  const completion = pick<Completion>(
    base && [base.isCompleted, base.completedAt],
    [local.isCompleted, local.completedAt],
    [remote.isCompleted, remote.completedAt],
    isSameTuple,
    byRecency,
  ).value;
  const placement = pick<Placement>(
    base && [base.listId, base.parentId],
    [local.listId, local.parentId],
    [remote.listId, remote.parentId],
    isSameTuple,
    byRecency,
  );
  // A position only means something inside its sibling group, so it follows the placement
  // when one side moved the task. Otherwise (same group on both sides) it merges on its own.
  const position =
    placement.side === "local"
      ? local.position
      : placement.side === "remote"
        ? remote.position
        : pick(base?.position, local.position, remote.position, isSame, byRecency).value;

  return {
    id: local.id,
    listId: placement.value[0],
    parentId: placement.value[1],
    title: pick(base?.title, local.title, remote.title, isSame, byRecency).value,
    notes: pick(base?.notes, local.notes, remote.notes, isSame, byRecency).value,
    dueDate: pick(base?.dueDate, local.dueDate, remote.dueDate, isSame, byRecency).value,
    isCompleted: completion[0],
    isStarred: pick(base?.isStarred, local.isStarred, remote.isStarred, isSame, byRecency).value,
    position,
    createdAt: pick(base?.createdAt, local.createdAt, remote.createdAt, isSame, preferSmaller)
      .value,
    updatedAt: pick(base?.updatedAt, local.updatedAt, remote.updatedAt, isSame, preferLarger).value,
    completedAt: completion[1],
  };
}

/**
 * Merges the entities of one kind. An id in `base` survives only if BOTH sides still have it
 * (a deletion on either side wins, which is how deletions are detected without tombstones).
 * An id missing from `base` was added; it is kept from whichever side(s) have it. Result order:
 * base order first, then additions by `(createdAt, id)`, so it does not depend on the side.
 */
function mergeEntities<T extends { readonly id: string; readonly createdAt: number }>(
  base: readonly T[],
  local: readonly T[],
  remote: readonly T[],
  mergeOne: (base: T | undefined, local: T, remote: T) => T,
): T[] {
  const localById = new Map(local.map((entity) => [entity.id, entity]));
  const remoteById = new Map(remote.map((entity) => [entity.id, entity]));
  const baseIds = new Set<string>();
  const merged: T[] = [];

  for (const baseEntity of base) {
    baseIds.add(baseEntity.id);
    const localEntity = localById.get(baseEntity.id);
    const remoteEntity = remoteById.get(baseEntity.id);
    if (localEntity !== undefined && remoteEntity !== undefined) {
      merged.push(mergeOne(baseEntity, localEntity, remoteEntity));
    }
  }

  const added: T[] = [];
  const seen = new Set<string>();
  for (const candidate of [...local, ...remote]) {
    if (baseIds.has(candidate.id) || seen.has(candidate.id)) {
      continue;
    }
    seen.add(candidate.id);
    const localEntity = localById.get(candidate.id);
    const remoteEntity = remoteById.get(candidate.id);
    added.push(
      localEntity !== undefined && remoteEntity !== undefined
        ? mergeOne(undefined, localEntity, remoteEntity)
        : candidate,
    );
  }
  added.sort(compareCreated);

  return merged.concat(added);
}

/** Position given to tasks the repair steps re-attach: the end of their sibling group. */
const END_OF_GROUP = Number.MAX_SAFE_INTEGER;

interface RepairResult {
  readonly lists: readonly TaskListEntity[];
  readonly tasks: readonly TaskEntity[];
  readonly notices: readonly MergeNotice[];
}

/**
 * Restores the workspace invariants that a merge of two individually valid snapshots can
 * break. The steps run in a fixed order and are deterministic (no step depends on which side
 * was local, on array order, or on the clock):
 *
 * 1. no list left (each tab deleted a different one): keep the first base list by `(createdAt, id)`;
 * 2. a task in a list that no longer exists (added to a list deleted on the other side): move it
 *    to `lists[0]`, root tasks at the end of the group;
 * 3. orphan (its parent no longer exists) or self-parent: promote to root, at the end of the group;
 * 4. depth: a task whose parent is not a root, judged on the tasks AS LEFT BY STEP 3 and all at
 *    once (never one by one, so the result does not depend on visiting order), is promoted to
 *    root at the end of the group. Chains (A→B→C), cycles (A→B→A) and concurrent indents all
 *    resolve this way; a task whose parent was itself promoted by step 3 stays under it;
 * 5. a subtask whose list differs from its parent's follows the parent;
 * 6. an active subtask under a completed parent: the parent is reopened (as `parse` does on
 *    load), so open work is never hidden;
 * 7. duplicate positions are renumbered by `normalizeTaskPositions`.
 *
 * `baseLists` supplies the title of a deleted list for the notice, and step 1's candidates.
 */
function repair(
  baseLists: readonly TaskListEntity[],
  mergedLists: readonly TaskListEntity[],
  mergedTasks: readonly TaskEntity[],
): RepairResult {
  const notices: MergeNotice[] = [];

  let lists = mergedLists;
  if (lists.length === 0) {
    const [kept] = [...baseLists].sort(compareCreated);
    if (kept !== undefined) {
      lists = [kept];
      notices.push({ kind: "list-kept", listTitle: kept.title });
    }
  }

  let tasks = mergedTasks;

  const listIds = new Set(lists.map((list) => list.id));
  const firstList = lists[0];
  const movedFromListId = new Map<string, string>();
  if (firstList !== undefined) {
    tasks = tasks.map((task) => {
      if (listIds.has(task.listId)) {
        return task;
      }
      movedFromListId.set(task.id, task.listId);
      return {
        ...task,
        listId: firstList.id,
        position: task.parentId === null ? END_OF_GROUP : task.position,
      };
    });
  }

  const taskIds = new Set(tasks.map((task) => task.id));
  tasks = tasks.map((task) =>
    task.parentId !== null && (task.parentId === task.id || !taskIds.has(task.parentId))
      ? { ...task, parentId: null, position: END_OF_GROUP }
      : task,
  );

  const parentIdById = new Map(tasks.map((task) => [task.id, task.parentId]));
  tasks = tasks.map((task) =>
    task.parentId !== null && parentIdById.get(task.parentId) !== null
      ? { ...task, parentId: null, position: END_OF_GROUP }
      : task,
  );

  const listIdById = new Map(tasks.map((task) => [task.id, task.listId]));
  tasks = tasks.map((task) => {
    const parentListId = task.parentId === null ? undefined : listIdById.get(task.parentId);
    return parentListId !== undefined && parentListId !== task.listId
      ? { ...task, listId: parentListId }
      : task;
  });

  // Counted after step 5: a subtask that ended up following its parent to another list was not
  // moved to `lists[0]`, so it must not appear in the notice.
  if (firstList !== undefined && movedFromListId.size > 0) {
    const movedCountByList = new Map<string, number>();
    for (const task of tasks) {
      const fromListId = movedFromListId.get(task.id);
      if (fromListId !== undefined && task.listId === firstList.id) {
        movedCountByList.set(fromListId, (movedCountByList.get(fromListId) ?? 0) + 1);
      }
    }
    const baseTitleById = new Map(baseLists.map((list) => [list.id, list.title]));
    for (const [listId, count] of [...movedCountByList].sort(([a], [b]) => (a < b ? -1 : 1))) {
      notices.push({
        kind: "tasks-moved",
        fromListTitle: baseTitleById.get(listId) ?? "a deleted list",
        toListTitle: firstList.title,
        count,
      });
    }
  }

  const parentsToReopen = new Set<string>();
  for (const task of tasks) {
    if (task.parentId !== null && !task.isCompleted) {
      parentsToReopen.add(task.parentId);
    }
  }
  if (parentsToReopen.size > 0) {
    tasks = tasks.map((task) =>
      parentsToReopen.has(task.id) && task.isCompleted
        ? { ...task, isCompleted: false, completedAt: null }
        : task,
    );
  }

  return { lists, tasks: normalizeTaskPositions(tasks), notices };
}

/**
 * Pure three-way merge of two workspace snapshots that both derive from `base`.
 *
 * - Field-level: a field changed by one side wins; only the same field changed on both sides is
 *   a conflict, settled by the entity's `updatedAt`, then by a stable comparison of the values.
 * - Deletions are found by comparing with `base`; a deletion wins over any edit of that entity.
 * - The invariants a merge can break are repaired (see `repair`), and the result always passes
 *   `parseWorkspaceSnapshotV2`.
 * - Symmetric: `mergeWorkspaces(b, l, r)` equals `mergeWorkspaces(b, r, l)`, so two tabs that
 *   merge the same pair of snapshots end up with the same workspace.
 *
 * When one side did not change anything since `base`, the other side is returned as is (same
 * reference), which is what lets an idle tab adopt a remote write without writing it back.
 */
export function mergeWorkspaces(
  base: WorkspaceSnapshotV2,
  local: WorkspaceSnapshotV2,
  remote: WorkspaceSnapshotV2,
): MergeResult {
  if (areWorkspacesEquivalent(local, base)) {
    return { snapshot: remote, notices: [] };
  }
  if (areWorkspacesEquivalent(remote, base)) {
    return { snapshot: local, notices: [] };
  }

  const mergedLists = mergeEntities(base.lists, local.lists, remote.lists, mergeList);
  const mergedTasks = mergeEntities(base.tasks, local.tasks, remote.tasks, mergeTask);
  const repaired = repair(base.lists, mergedLists, mergedTasks);

  const candidate: WorkspaceSnapshotV2 = {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    lists: repaired.lists,
    tasks: repaired.tasks,
    updatedAt: pick(base.updatedAt, local.updatedAt, remote.updatedAt, isSame, preferLarger).value,
  };

  // The repair steps already guarantee the invariants; parsing is the safety net, and also the
  // canonical form (trimmed titles, dense positions) every other code path produces.
  const parsed = parseWorkspaceSnapshotV2(candidate);
  if (parsed === null) {
    throw new Error("mergeWorkspaces produced a snapshot that fails schema validation.");
  }

  if (areWorkspacesEquivalent(parsed, local)) {
    return { snapshot: local, notices: repaired.notices };
  }
  if (areWorkspacesEquivalent(parsed, remote)) {
    return { snapshot: remote, notices: repaired.notices };
  }
  return { snapshot: parsed, notices: repaired.notices };
}
