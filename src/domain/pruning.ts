import { isRecord } from "../utils/isRecord";
import type { TaskEntity } from "./types";

export const MS_PER_DAY = 86_400_000;

export type PruningPolicy =
  | { readonly mode: "off" }
  | { readonly mode: "olderThanDays"; readonly days: number }
  | { readonly mode: "keepLatest"; readonly maxCompletedGroups: number };

export const DEFAULT_PRUNING_POLICY: PruningPolicy = { mode: "off" };

export interface PruningPreview {
  readonly eligibleTaskIds: readonly string[];
  readonly eligibleGroupCount: number;
  readonly eligibleTaskCount: number;
  readonly protectedSubtaskCount: number;
}

interface CompletedGroup {
  readonly root: TaskEntity;
  readonly subtasks: TaskEntity[];
}

/**
 * Runtime type guard for persisted or untrusted pruning policies.
 * Enforces safe integers so extreme values (e.g. `1e25`) are rejected.
 */
export function isPruningPolicy(value: unknown): value is PruningPolicy {
  if (!isRecord(value)) {
    return false;
  }

  if (value.mode === "off") {
    return true;
  }

  if (value.mode === "olderThanDays") {
    return typeof value.days === "number" && Number.isSafeInteger(value.days) && value.days >= 1;
  }

  if (value.mode === "keepLatest") {
    return (
      typeof value.maxCompletedGroups === "number" &&
      Number.isSafeInteger(value.maxCompletedGroups) &&
      value.maxCompletedGroups >= 0
    );
  }

  return false;
}

function getCompletionTimestamp(task: TaskEntity): number {
  return task.completedAt ?? task.updatedAt;
}

function getGroupCompletedAt(group: CompletedGroup): number {
  let maxTimestamp = getCompletionTimestamp(group.root);
  for (const subtask of group.subtasks) {
    maxTimestamp = Math.max(maxTimestamp, getCompletionTimestamp(subtask));
  }
  return maxTimestamp;
}

function compareGroupsNewestFirst(a: CompletedGroup, b: CompletedGroup): number {
  const completedDiff = getGroupCompletedAt(b) - getGroupCompletedAt(a);
  if (completedDiff !== 0) {
    return completedDiff;
  }
  const updatedDiff = b.root.updatedAt - a.root.updatedAt;
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  // Locale-independent descending tie-break so ordering stays deterministic across environments.
  if (a.root.id > b.root.id) return -1;
  if (a.root.id < b.root.id) return 1;
  return 0;
}

/**
 * Pure, assist-only selector returning completed root groups (parent + completed subtasks)
 * eligible for user-confirmed pruning under `policy`.
 *
 * Contracts:
 * - Never selects active tasks.
 * - Completed subtasks under active, missing (orphan), or non-root parents are never eligible
 *   and are counted in `protectedSubtaskCount`.
 * - Defensive `active-child` guard: a malformed completed root that still has any active child
 *   is never eligible, and any completed sibling under it is counted in `protectedSubtaskCount`.
 * - `olderThanDays` uses a strict `<` boundary (`groupCompletedAt < now - days * MS_PER_DAY`),
 *   so groups completed exactly at the cutoff are kept. Non-finite `now` yields no eligible tasks.
 * - `keepLatest` (`maxCompletedGroups`) is **workspace-wide**, keeping the newest N completed
 *   root groups across all lists.
 */
export function selectPrunableCompletedTasks(
  tasks: readonly TaskEntity[],
  policy: PruningPolicy,
  now: number,
): PruningPreview {
  const taskById = new Map<string, TaskEntity>();
  const rootsWithActiveChild = new Set<string>();

  for (const task of tasks) {
    taskById.set(task.id, task);
    if (task.parentId !== null && !task.isCompleted) {
      rootsWithActiveChild.add(task.parentId);
    }
  }

  const groupsByRootId = new Map<string, CompletedGroup>();
  for (const task of tasks) {
    if (task.parentId === null && task.isCompleted && !rootsWithActiveChild.has(task.id)) {
      groupsByRootId.set(task.id, { root: task, subtasks: [] });
    }
  }

  let protectedSubtaskCount = 0;
  for (const task of tasks) {
    if (task.parentId === null || !task.isCompleted) {
      continue;
    }
    const parent = taskById.get(task.parentId);
    if (
      parent === undefined ||
      parent.parentId !== null ||
      !parent.isCompleted ||
      rootsWithActiveChild.has(parent.id)
    ) {
      protectedSubtaskCount += 1;
      continue;
    }
    groupsByRootId.get(parent.id)?.subtasks.push(task);
  }

  if (!isPruningPolicy(policy) || policy.mode === "off") {
    return {
      eligibleTaskIds: [],
      eligibleGroupCount: 0,
      eligibleTaskCount: 0,
      protectedSubtaskCount,
    };
  }

  const allGroups = Array.from(groupsByRootId.values());
  let eligibleGroups: CompletedGroup[];

  if (policy.mode === "olderThanDays") {
    if (!Number.isFinite(now)) {
      return {
        eligibleTaskIds: [],
        eligibleGroupCount: 0,
        eligibleTaskCount: 0,
        protectedSubtaskCount,
      };
    }
    const cutoff = now - policy.days * MS_PER_DAY;
    eligibleGroups = allGroups.filter((group) => getGroupCompletedAt(group) < cutoff);
  } else {
    allGroups.sort(compareGroupsNewestFirst);
    eligibleGroups = allGroups.slice(policy.maxCompletedGroups);
  }

  const eligibleTaskIds: string[] = [];
  for (const group of eligibleGroups) {
    eligibleTaskIds.push(group.root.id);
    for (const subtask of group.subtasks) {
      eligibleTaskIds.push(subtask.id);
    }
  }

  return {
    eligibleTaskIds,
    eligibleGroupCount: eligibleGroups.length,
    eligibleTaskCount: eligibleTaskIds.length,
    protectedSubtaskCount,
  };
}
