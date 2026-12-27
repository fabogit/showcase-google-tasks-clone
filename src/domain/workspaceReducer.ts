import type { CalendarDate } from "./calendarDate";
import { normalizeTaskPositions, parseWorkspaceSnapshotV2WithDiagnostics } from "./schema";
import {
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  type SortMode,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
  type WorkspaceState,
} from "./types";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type DomainMutationAction =
  | {
      readonly type: "ADD_LIST";
      readonly id: string;
      readonly title: string;
      readonly now: number;
    }
  | {
      readonly type: "RENAME_LIST";
      readonly listId: string;
      readonly title: string;
      readonly now: number;
    }
  | {
      readonly type: "DELETE_LIST";
      readonly listId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "SET_LIST_SORT_MODE";
      readonly listId: string;
      readonly sortMode: SortMode;
      readonly now: number;
    }
  | {
      readonly type: "ADD_TASK";
      readonly id: string;
      readonly listId: string;
      readonly parentId?: string | null;
      readonly title: string;
      readonly notes?: string;
      readonly dueDate?: CalendarDate | null;
      readonly isStarred?: boolean;
      readonly now: number;
    }
  | {
      readonly type: "UPDATE_TASK";
      readonly taskId: string;
      readonly patch: {
        readonly title?: string;
        readonly notes?: string;
        readonly dueDate?: CalendarDate | null;
      };
      readonly now: number;
    }
  | {
      readonly type: "TOGGLE_TASK_COMPLETED";
      readonly taskId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "TOGGLE_TASK_STARRED";
      readonly taskId: string;
      readonly now: number;
    }
  | {
      readonly type: "DELETE_TASK";
      readonly taskId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "CLEAR_COMPLETED_TASKS";
      readonly listId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "MOVE_TASK_TO_LIST";
      readonly taskId: string;
      readonly targetListId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "INDENT_TASK";
      readonly taskId: string;
      readonly targetParentId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "OUTDENT_TASK";
      readonly taskId: string;
      readonly now: number;
      readonly undoId: string;
    }
  | {
      readonly type: "REORDER_TASKS";
      readonly listId: string;
      readonly parentId: string | null;
      readonly orderedTaskIds: readonly string[];
      readonly now: number;
      /** Only used when the reorder switches the list to manual sorting. */
      readonly undoId: string;
    }
  | {
      readonly type: "PRUNE_COMPLETED_TASKS";
      readonly taskIds: readonly string[];
      readonly now: number;
      readonly undoId: string;
    };

export type BatchableWorkspaceAction = DistributiveOmit<DomainMutationAction, "now" | "undoId">;

export type WorkspaceAction =
  | DomainMutationAction
  | { readonly type: "HYDRATE"; readonly snapshot: WorkspaceSnapshotV2 }
  | {
      readonly type: "REPLACE_WORKSPACE";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly now: number;
      readonly undoId: string;
      readonly undoLabel?: string;
    }
  | {
      readonly type: "APPLY_BATCH_ACTIONS";
      readonly actions: readonly BatchableWorkspaceAction[];
      readonly now: number;
      readonly undoId: string;
      readonly undoLabel?: string;
    }
  | { readonly type: "UNDO" }
  | { readonly type: "DISMISS_UNDO" };

export type BatchExecutionResult =
  | {
      readonly ok: true;
      readonly snapshot: WorkspaceSnapshotV2;
      readonly appliedCount: number;
      readonly skippedCount: number;
    }
  | {
      readonly ok: false;
      readonly failedIndex: number;
      readonly reason: string;
    };

type ExecutionMode = "standalone" | "batch";

type StepExecutionOutcome =
  | {
      readonly kind: "applied";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly undoLabel?: string;
    }
  | { readonly kind: "noop" }
  | { readonly kind: "invalid"; readonly reason: string };

/**
 * Length cap for an edit of an existing field. Data saved before the limits
 * existed may already be longer: it is never truncated (grandfathering), so an
 * edit may shorten such a value but cannot make it longer than it currently is.
 * New text (ADD_*) has no existing value and is capped at the plain limit.
 */
function editLimit(limit: number, currentValue: string): number {
  return Math.max(limit, currentValue.length);
}

/** Trims, then clamps to `maxLength`; an empty result means "invalid title". */
function normalizeTitle(value: string, maxLength: number): string {
  return value.trim().slice(0, maxLength).trimEnd();
}

function getMaxExistingUpdatedAt(snapshot: WorkspaceSnapshotV2): number {
  let maxUpdatedAt = snapshot.updatedAt;
  for (const list of snapshot.lists) {
    maxUpdatedAt = Math.max(maxUpdatedAt, list.updatedAt);
  }
  for (const task of snapshot.tasks) {
    maxUpdatedAt = Math.max(maxUpdatedAt, task.updatedAt);
  }
  return maxUpdatedAt;
}

function clampNotes(value: string, maxLength: number = MAX_TASK_NOTES_LENGTH): string {
  return value.slice(0, maxLength);
}

export function createInitialWorkspaceState(snapshot: WorkspaceSnapshotV2): WorkspaceState {
  return {
    snapshot,
    undoEntry: null,
  };
}

function buildSnapshot(
  snapshot: WorkspaceSnapshotV2,
  lists: readonly TaskListEntity[],
  tasks: readonly TaskEntity[],
  updatedAt: number,
): WorkspaceSnapshotV2 {
  return {
    schemaVersion: snapshot.schemaVersion,
    lists,
    tasks,
    updatedAt,
  };
}

function withUpdatedSnapshot(
  state: WorkspaceState,
  nextLists: readonly TaskListEntity[],
  nextTasks: readonly TaskEntity[],
  now: number,
  undo?: { readonly id: string; readonly label: string },
): WorkspaceState {
  const nextSnapshot = buildSnapshot(state.snapshot, nextLists, nextTasks, now);

  return {
    snapshot: nextSnapshot,
    undoEntry: undo
      ? {
          id: undo.id,
          label: undo.label,
          previousSnapshot: state.snapshot,
        }
      : // Single-step undo of the last action only: a mutation that registers no
        // undo of its own must invalidate any pending entry, otherwise UNDO would
        // restore `previousSnapshot` and silently discard this later edit.
        null,
  };
}

type SiblingGroup = Pick<TaskEntity, "listId" | "parentId">;

/**
 * Renumbers `position` only inside the given sibling groups. Tasks of every other group are
 * returned untouched (same object identity), so a structural action costs a sort of the
 * affected siblings instead of a regroup and sort of the whole workspace.
 */
function normalizeSiblingGroups(
  tasks: readonly TaskEntity[],
  groups: readonly SiblingGroup[],
): TaskEntity[] {
  const parentsByList = new Map<string, Set<string | null>>();
  for (const group of groups) {
    let parents = parentsByList.get(group.listId);
    if (!parents) {
      parents = new Set<string | null>();
      parentsByList.set(group.listId, parents);
    }
    parents.add(group.parentId);
  }

  const normalizedById = new Map<string, TaskEntity>();

  for (const task of normalizeTaskPositions(
    tasks.filter((task) => parentsByList.get(task.listId)?.has(task.parentId) ?? false),
  )) {
    normalizedById.set(task.id, task);
  }

  return tasks.map((task) => normalizedById.get(task.id) ?? task);
}

function executeBatchableAction(
  snapshot: WorkspaceSnapshotV2,
  action: BatchableWorkspaceAction,
  now: number,
  mode: ExecutionMode,
): StepExecutionOutcome {
  const { lists, tasks } = snapshot;

  switch (action.type) {
    case "ADD_LIST": {
      if (mode === "batch" && !action.id.trim()) {
        return { kind: "invalid", reason: "List id cannot be empty" };
      }

      const title = normalizeTitle(action.title, MAX_LIST_TITLE_LENGTH);
      if (!title) {
        return { kind: "invalid", reason: "List title cannot be empty" };
      }
      if (lists.some((list) => list.id === action.id)) {
        return { kind: "invalid", reason: `List "${action.id}" already exists` };
      }

      const newList: TaskListEntity = {
        id: action.id,
        title,
        sortMode: "manual",
        createdAt: now,
        updatedAt: now,
      };

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, [...lists, newList], tasks, now),
      };
    }

    case "RENAME_LIST": {
      const target = lists.find((list) => list.id === action.listId);
      if (!target) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }

      const title = normalizeTitle(action.title, editLimit(MAX_LIST_TITLE_LENGTH, target.title));
      if (!title) {
        return { kind: "invalid", reason: "List title cannot be empty" };
      }
      if (target.title === title) {
        return { kind: "noop" };
      }

      const nextLists = lists.map((list) =>
        list.id === action.listId ? { ...list, title, updatedAt: now } : list,
      );

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, nextLists, tasks, now),
      };
    }

    case "DELETE_LIST": {
      const target = lists.find((list) => list.id === action.listId);
      if (!target) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }
      if (lists.length <= 1) {
        return { kind: "invalid", reason: "Cannot delete the last remaining list" };
      }

      const nextLists = lists.filter((list) => list.id !== action.listId);
      const nextTasks = tasks.filter((task) => task.listId !== action.listId);

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, nextLists, nextTasks, now),
        undoLabel: `Deleted list "${target.title}"`,
      };
    }

    case "SET_LIST_SORT_MODE": {
      const target = lists.find((list) => list.id === action.listId);
      if (!target) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }
      if (target.sortMode === action.sortMode) {
        return { kind: "noop" };
      }

      const nextLists = lists.map((list) =>
        list.id === action.listId ? { ...list, sortMode: action.sortMode, updatedAt: now } : list,
      );

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, nextLists, tasks, now),
      };
    }

    case "ADD_TASK": {
      if (mode === "batch" && !action.id.trim()) {
        return { kind: "invalid", reason: "Task id cannot be empty" };
      }

      const title = normalizeTitle(action.title, MAX_TASK_TITLE_LENGTH);
      if (!title) {
        return { kind: "invalid", reason: "Task title cannot be empty" };
      }
      if (!lists.some((list) => list.id === action.listId)) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }
      if (tasks.some((task) => task.id === action.id)) {
        return { kind: "invalid", reason: `Task "${action.id}" already exists` };
      }

      const parentId = action.parentId ?? null;
      if (parentId !== null) {
        const parent = tasks.find((task) => task.id === parentId);
        if (!parent) {
          return { kind: "invalid", reason: `Parent task "${parentId}" does not exist` };
        }
        if (parent.listId !== action.listId) {
          return {
            kind: "invalid",
            reason: `Parent task "${parentId}" does not belong to list "${action.listId}"`,
          };
        }
        if (parent.parentId !== null) {
          return {
            kind: "invalid",
            reason: `Cannot add subtask under subtask "${parentId}" (max depth is 1)`,
          };
        }
        if (parent.isCompleted) {
          return {
            kind: "invalid",
            reason: `Cannot add subtask under completed task "${parentId}"`,
          };
        }
      }

      const newTask: TaskEntity = {
        id: action.id,
        listId: action.listId,
        parentId,
        title,
        notes: clampNotes(action.notes ?? ""),
        dueDate: action.dueDate ?? null,
        isCompleted: false,
        isStarred: action.isStarred ?? false,
        position: parentId === null ? -1 : Number.MAX_SAFE_INTEGER,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

      const nextTasks = normalizeSiblingGroups([...tasks, newTask], [newTask]);
      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
      };
    }

    case "UPDATE_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      let nextTitle = target.title;
      if (action.patch.title !== undefined) {
        const trimmedTitle = normalizeTitle(
          action.patch.title,
          editLimit(MAX_TASK_TITLE_LENGTH, target.title),
        );
        if (!trimmedTitle) {
          return { kind: "invalid", reason: "Task title cannot be empty" };
        }
        nextTitle = trimmedTitle;
      }

      const nextNotes =
        action.patch.notes !== undefined
          ? clampNotes(action.patch.notes, editLimit(MAX_TASK_NOTES_LENGTH, target.notes))
          : target.notes;
      const nextDueDate =
        action.patch.dueDate !== undefined ? action.patch.dueDate : target.dueDate;

      if (
        nextTitle === target.title &&
        nextNotes === target.notes &&
        nextDueDate === target.dueDate
      ) {
        return { kind: "noop" };
      }

      const nextTasks = tasks.map((task) =>
        task.id === action.taskId
          ? {
              ...task,
              title: nextTitle,
              notes: nextNotes,
              dueDate: nextDueDate,
              updatedAt: now,
            }
          : task,
      );

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
      };
    }

    case "TOGGLE_TASK_COMPLETED": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      if (!target.isCompleted) {
        // Completing a task also completes all of its active subtasks.
        const nextTasks = tasks.map((task) => {
          if (task.id === target.id) {
            return {
              ...task,
              isCompleted: true,
              completedAt: now,
              updatedAt: now,
            };
          }
          if (task.parentId === target.id && !task.isCompleted) {
            return {
              ...task,
              isCompleted: true,
              completedAt: now,
              updatedAt: now,
            };
          }
          return task;
        });

        return {
          kind: "applied",
          snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
          undoLabel: "Task completed",
        };
      }

      // Reopening a root task reopens only the subtasks closed by the completion
      // cascade, which stamps them with the parent's exact `completedAt`; subtasks
      // the user completed independently (earlier timestamp) keep their progress.
      // Reopening a subtask also reopens its completed parent so no active
      // subtask remains orphaned under a completed parent.
      const reopenParentId = target.parentId;
      const isReopeningRoot = reopenParentId === null;
      const nextTasks = tasks.map((task) => {
        if (task.id === target.id) {
          return {
            ...task,
            isCompleted: false,
            completedAt: null,
            updatedAt: now,
          };
        }
        if (
          isReopeningRoot &&
          task.parentId === target.id &&
          task.isCompleted &&
          task.completedAt !== null &&
          task.completedAt === target.completedAt
        ) {
          return {
            ...task,
            isCompleted: false,
            completedAt: null,
            updatedAt: now,
          };
        }
        if (reopenParentId !== null && task.id === reopenParentId && task.isCompleted) {
          return {
            ...task,
            isCompleted: false,
            completedAt: null,
            updatedAt: now,
          };
        }
        return task;
      });

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
      };
    }

    case "TOGGLE_TASK_STARRED": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      const nextTasks = tasks.map((task) =>
        task.id === action.taskId
          ? {
              ...task,
              isStarred: !task.isStarred,
              updatedAt: now,
            }
          : task,
      );

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
      };
    }

    case "DELETE_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      const remaining = tasks.filter(
        (task) => task.id !== action.taskId && task.parentId !== action.taskId,
      );
      const nextTasks = normalizeSiblingGroups(remaining, [target]);

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
        undoLabel: "Task deleted",
      };
    }

    case "CLEAR_COMPLETED_TASKS": {
      if (!lists.some((list) => list.id === action.listId)) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }

      const removedIds = new Set<string>();
      for (const task of tasks) {
        if (task.listId === action.listId && task.isCompleted) {
          removedIds.add(task.id);
        }
      }

      if (removedIds.size === 0) {
        return { kind: "noop" };
      }

      // Also drop any subtask whose parent is being removed to prevent dangling refs.
      const remaining = tasks.filter(
        (task) =>
          !removedIds.has(task.id) && (task.parentId === null || !removedIds.has(task.parentId)),
      );
      const removedCount = tasks.length - remaining.length;
      const keptIds = new Set(remaining.map((task) => task.id));
      const nextTasks = normalizeSiblingGroups(
        remaining,
        tasks.filter((task) => !keptIds.has(task.id)),
      );

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
        undoLabel: `Cleared ${removedCount} completed task${removedCount === 1 ? "" : "s"}`,
      };
    }

    case "MOVE_TASK_TO_LIST": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      const targetList = lists.find((list) => list.id === action.targetListId);
      if (!targetList) {
        return { kind: "invalid", reason: `Target list "${action.targetListId}" does not exist` };
      }

      if (target.listId === action.targetListId) {
        return { kind: "noop" };
      }

      const movedTasks = tasks.map((task) => {
        if (task.id === target.id) {
          return {
            ...task,
            listId: action.targetListId,
            parentId: null,
            position: -1,
            updatedAt: now,
          };
        }
        if (target.parentId === null && task.parentId === target.id) {
          return {
            ...task,
            listId: action.targetListId,
            updatedAt: now,
          };
        }
        return task;
      });

      const nextTasks = normalizeSiblingGroups(movedTasks, [
        target,
        { listId: action.targetListId, parentId: null },
        { listId: action.targetListId, parentId: target.id },
      ]);
      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
        undoLabel: `Moved to "${targetList.title}"`,
      };
    }

    case "INDENT_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }

      const targetParent = tasks.find((task) => task.id === action.targetParentId);
      if (!targetParent) {
        return {
          kind: "invalid",
          reason: `Target parent task "${action.targetParentId}" does not exist`,
        };
      }
      if (target.id === targetParent.id) {
        return { kind: "invalid", reason: `Cannot indent task "${action.taskId}" under itself` };
      }
      if (target.listId !== targetParent.listId) {
        return {
          kind: "invalid",
          reason: `Task "${action.taskId}" and target parent "${action.targetParentId}" are in different lists`,
        };
      }
      if (targetParent.parentId !== null) {
        return {
          kind: "invalid",
          reason: `Cannot indent under subtask "${action.targetParentId}" (max depth is 1)`,
        };
      }
      // Check idempotency after structural validation so re-applying an existing
      // parent-child link succeeds as a no-op even when both tasks are completed.
      if (target.parentId === targetParent.id) {
        return { kind: "noop" };
      }
      if (targetParent.isCompleted) {
        return {
          kind: "invalid",
          reason: `Cannot indent under completed task "${action.targetParentId}"`,
        };
      }
      if (target.parentId !== null) {
        return {
          kind: "invalid",
          reason: `Task "${action.taskId}" is already a subtask of "${target.parentId}"`,
        };
      }

      const hasSubtasks = tasks.some((task) => task.parentId === target.id);
      if (hasSubtasks) {
        return {
          kind: "invalid",
          reason: `Cannot indent task "${action.taskId}" because it has subtasks`,
        };
      }

      const indented = tasks.map((task) =>
        task.id === target.id
          ? {
              ...task,
              parentId: targetParent.id,
              position: Number.MAX_SAFE_INTEGER,
              updatedAt: now,
            }
          : task,
      );

      const nextTasks = normalizeSiblingGroups(indented, [
        target,
        { listId: target.listId, parentId: targetParent.id },
      ]);
      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
        undoLabel: `Made subtask of "${targetParent.title}"`,
      };
    }

    case "OUTDENT_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return { kind: "invalid", reason: `Task "${action.taskId}" does not exist` };
      }
      if (target.parentId === null) {
        return { kind: "noop" };
      }

      const parent = tasks.find((task) => task.id === target.parentId);
      const promotedPosition = parent ? parent.position + 0.5 : target.position;

      const outdented = tasks.map((task) =>
        task.id === target.id
          ? {
              ...task,
              parentId: null,
              position: promotedPosition,
              updatedAt: now,
            }
          : task,
      );

      const nextTasks = normalizeSiblingGroups(outdented, [
        target,
        { listId: target.listId, parentId: null },
      ]);
      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, now),
        undoLabel: "Moved to top level",
      };
    }

    case "REORDER_TASKS": {
      const list = lists.find((item) => item.id === action.listId);
      if (!list) {
        return { kind: "invalid", reason: `List "${action.listId}" does not exist` };
      }

      if (mode === "batch" && action.parentId !== null) {
        const parent = tasks.find((task) => task.id === action.parentId);
        if (!parent) {
          return { kind: "invalid", reason: `Parent task "${action.parentId}" does not exist` };
        }
        if (parent.listId !== action.listId) {
          return {
            kind: "invalid",
            reason: `Parent task "${action.parentId}" does not belong to list "${action.listId}"`,
          };
        }
        if (parent.parentId !== null) {
          return {
            kind: "invalid",
            reason: `Cannot reorder subtasks under subtask "${action.parentId}" (max depth is 1)`,
          };
        }
      }

      const previousById = new Map<string, TaskEntity>();
      for (const task of tasks) {
        if (task.listId === action.listId && task.parentId === action.parentId) {
          previousById.set(task.id, task);
        }
      }

      if (mode === "batch") {
        for (const id of action.orderedTaskIds) {
          if (!previousById.has(id)) {
            return {
              kind: "invalid",
              reason: `Task "${id}" does not belong to target sibling group`,
            };
          }
        }
      }

      const orderIndexById = new Map<string, number>();
      action.orderedTaskIds.forEach((id, index) => {
        if (!orderIndexById.has(id)) {
          orderIndexById.set(id, index);
        }
      });

      const baseUnmatchedOffset = action.orderedTaskIds.length;
      const reordered = tasks.map((task) => {
        if (task.listId !== action.listId || task.parentId !== action.parentId) {
          return task;
        }
        const explicitOrder = orderIndexById.get(task.id);
        const nextPosition =
          explicitOrder !== undefined ? explicitOrder : baseUnmatchedOffset + task.position;

        return nextPosition === task.position ? task : { ...task, position: nextPosition };
      });

      // Only siblings whose final position actually changed are touched: bumping
      // `updatedAt` on unmoved tasks would reshuffle Starred and search ordering,
      // which tie-break on it.
      let anyPositionChanged = false;
      const nextTasks = normalizeSiblingGroups(reordered, [
        { listId: action.listId, parentId: action.parentId },
      ]).map((task) => {
        const previous = previousById.get(task.id);
        if (previous && previous.position !== task.position) {
          anyPositionChanged = true;
          return { ...task, updatedAt: now };
        }
        return task;
      });
      const switchesToManual = action.parentId === null && list.sortMode !== "manual";

      // In batch mode, only skip when neither task positions nor sortMode changed.
      // Standalone mode still returns "applied" so a manual reorder clears any stale undoEntry.
      if (mode === "batch" && !switchesToManual && !anyPositionChanged) {
        return { kind: "noop" };
      }

      const nextLists = switchesToManual
        ? lists.map((item) =>
            item.id === action.listId
              ? { ...item, sortMode: "manual" as const, updatedAt: now }
              : item,
          )
        : lists;

      // A plain manual reorder is visible and trivially redone by dragging again;
      // only the implicit Date/Title -> "My order" switch is surprising enough to undo.
      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, nextLists, nextTasks, now),
        undoLabel: switchesToManual ? "Sorting changed to My order" : undefined,
      };
    }

    case "PRUNE_COMPLETED_TASKS": {
      if (action.taskIds.length === 0) {
        return { kind: "noop" };
      }

      const requestedIds = new Set(action.taskIds);
      const taskById = new Map<string, TaskEntity>();
      const rootsWithActiveChild = new Set<string>();

      for (const task of tasks) {
        taskById.set(task.id, task);
        if (task.parentId !== null && !task.isCompleted) {
          rootsWithActiveChild.add(task.parentId);
        }
      }

      // Never trust caller IDs: only accept completed root tasks with no active children.
      // Batch mode fails fast on any invalid ID; standalone mode silently filters them out.
      const acceptedRootIds = new Set<string>();
      for (const id of requestedIds) {
        const task = taskById.get(id);
        if (mode === "batch") {
          if (!task) {
            return { kind: "invalid", reason: `Task "${id}" does not exist` };
          }
          if (!task.isCompleted) {
            return { kind: "invalid", reason: `Task "${id}" is not completed` };
          }
          if (task.parentId !== null) {
            return {
              kind: "invalid",
              reason: `Task "${id}" is a subtask and cannot be pruned directly`,
            };
          }
          if (rootsWithActiveChild.has(task.id)) {
            return {
              kind: "invalid",
              reason: `Completed root task "${id}" has active subtasks`,
            };
          }
          acceptedRootIds.add(task.id);
        } else {
          if (!task || !task.isCompleted) {
            continue;
          }
          if (task.parentId === null && !rootsWithActiveChild.has(task.id)) {
            acceptedRootIds.add(task.id);
          }
        }
      }

      if (acceptedRootIds.size === 0) {
        return { kind: "noop" };
      }

      // Defensively cascade removal to all children of every accepted pruned root so zero
      // orphan subtasks can ever survive.
      const removedIds = new Set<string>(acceptedRootIds);
      for (const task of tasks) {
        if (task.parentId !== null && acceptedRootIds.has(task.parentId)) {
          removedIds.add(task.id);
        }
      }

      const remaining = tasks.filter((task) => !removedIds.has(task.id));
      const removedTasks = tasks.filter((task) => removedIds.has(task.id));
      const nextTasks = normalizeSiblingGroups(remaining, removedTasks);
      const removedCount = removedIds.size;
      // Batch mode reuses the batch-wide monotonic `now` to avoid mid-batch timestamp drift.
      const effectiveNow =
        mode === "batch"
          ? now
          : Math.max(Number.isFinite(now) ? now : 0, getMaxExistingUpdatedAt(snapshot) + 1);

      return {
        kind: "applied",
        snapshot: buildSnapshot(snapshot, lists, nextTasks, effectiveNow),
        undoLabel: `Pruned ${removedCount} completed task${removedCount === 1 ? "" : "s"}`,
      };
    }

    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

/**
 * Pure transactional dry-run executor for a sequence of domain mutations.
 *
 * Omitting `now` defaults to `0` (clamped monotonically to `getMaxExistingUpdatedAt(snapshot) + 1`)
 * so dry-run validation remains deterministic without calling `Date.now()`. Callers committing
 * changes via `APPLY_BATCH_ACTIONS` must supply wall-clock `now`.
 */
export function applyBatchActions(
  snapshot: WorkspaceSnapshotV2,
  actions: readonly BatchableWorkspaceAction[],
  now?: number,
): BatchExecutionResult {
  if (actions.length === 0) {
    return { ok: true, snapshot, appliedCount: 0, skippedCount: 0 };
  }

  const finiteNow = now !== undefined && Number.isFinite(now) ? now : 0;
  const effectiveNow = Math.max(finiteNow, getMaxExistingUpdatedAt(snapshot) + 1);

  let currentSnapshot = snapshot;
  let appliedCount = 0;
  let skippedCount = 0;

  for (let index = 0; index < actions.length; index += 1) {
    const outcome = executeBatchableAction(currentSnapshot, actions[index], effectiveNow, "batch");
    if (outcome.kind === "invalid") {
      return { ok: false, failedIndex: index, reason: outcome.reason };
    }
    if (outcome.kind === "noop") {
      skippedCount += 1;
      continue;
    }
    currentSnapshot = outcome.snapshot;
    appliedCount += 1;
  }

  return {
    ok: true,
    snapshot: currentSnapshot,
    appliedCount,
    skippedCount,
  };
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.type) {
    case "HYDRATE": {
      return {
        snapshot: action.snapshot,
        undoEntry: null,
      };
    }

    case "REPLACE_WORKSPACE": {
      const validated = parseWorkspaceSnapshotV2WithDiagnostics(action.snapshot, {
        enforceLengthLimits: true,
      }).snapshot;
      if (validated === null || validated.lists.length === 0) {
        return state;
      }

      // Compute monotonic timestamp across snapshot, lists, and tasks (never from imported
      // timestamps) so imported records beat older timestamps in cross-tab merges without letting
      // a clock-skewed backup poison the local clock.
      const finiteNow = Number.isFinite(action.now) ? action.now : 0;
      const effectiveNow = Math.max(finiteNow, getMaxExistingUpdatedAt(state.snapshot) + 1);
      const stampedLists = validated.lists.map((list) => ({
        ...list,
        updatedAt: effectiveNow,
      }));
      const stampedTasks = validated.tasks.map((task) => ({
        ...task,
        updatedAt: effectiveNow,
      }));

      return withUpdatedSnapshot(state, stampedLists, stampedTasks, effectiveNow, {
        id: action.undoId,
        label: action.undoLabel ?? "Restored workspace from backup",
      });
    }

    case "APPLY_BATCH_ACTIONS": {
      const result = applyBatchActions(state.snapshot, action.actions, action.now);
      if (!result.ok || result.appliedCount === 0) {
        return state;
      }

      const trimmedLabel = action.undoLabel?.trim();
      const label = trimmedLabel
        ? trimmedLabel
        : `Applied ${result.appliedCount} change${result.appliedCount === 1 ? "" : "s"}`;

      return {
        snapshot: result.snapshot,
        undoEntry: {
          id: action.undoId,
          label,
          previousSnapshot: state.snapshot,
        },
      };
    }

    case "UNDO": {
      if (!state.undoEntry) {
        return state;
      }
      return {
        snapshot: state.undoEntry.previousSnapshot,
        undoEntry: null,
      };
    }

    case "DISMISS_UNDO": {
      if (!state.undoEntry) {
        return state;
      }
      return {
        ...state,
        undoEntry: null,
      };
    }

    default: {
      const outcome = executeBatchableAction(state.snapshot, action, action.now, "standalone");
      if (outcome.kind !== "applied") {
        return state;
      }

      const undoId = "undoId" in action ? action.undoId : undefined;
      return {
        snapshot: outcome.snapshot,
        undoEntry:
          outcome.undoLabel !== undefined && undoId !== undefined
            ? {
                id: undoId,
                label: outcome.undoLabel,
                previousSnapshot: state.snapshot,
              }
            : null,
      };
    }
  }
}
