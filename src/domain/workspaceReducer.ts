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

export type WorkspaceAction =
  | { readonly type: "HYDRATE"; readonly snapshot: WorkspaceSnapshotV2 }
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
      readonly type: "REPLACE_WORKSPACE";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly now: number;
      readonly undoId: string;
      readonly undoLabel?: string;
    }
  | {
      readonly type: "PRUNE_COMPLETED_TASKS";
      readonly taskIds: readonly string[];
      readonly now: number;
      readonly undoId: string;
    }
  | { readonly type: "UNDO" }
  | { readonly type: "DISMISS_UNDO" };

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

function withUpdatedSnapshot(
  state: WorkspaceState,
  nextLists: readonly TaskListEntity[],
  nextTasks: readonly TaskEntity[],
  now: number,
  undo?: { readonly id: string; readonly label: string },
): WorkspaceState {
  const nextSnapshot: WorkspaceSnapshotV2 = {
    schemaVersion: state.snapshot.schemaVersion,
    lists: nextLists,
    tasks: nextTasks,
    updatedAt: now,
  };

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

const siblingGroupKey = ({ listId, parentId }: SiblingGroup): string =>
  `${listId}::${parentId ?? "__root__"}`;

/**
 * Renumbers `position` only inside the given sibling groups. Tasks of every other group are
 * returned untouched (same object identity), so a structural action costs a sort of the
 * affected siblings instead of a regroup and sort of the whole workspace.
 */
function normalizeSiblingGroups(
  tasks: readonly TaskEntity[],
  groups: readonly SiblingGroup[],
): TaskEntity[] {
  const keys = new Set(groups.map(siblingGroupKey));
  const normalizedById = new Map<string, TaskEntity>();

  for (const task of normalizeTaskPositions(
    tasks.filter((task) => keys.has(siblingGroupKey(task))),
  )) {
    normalizedById.set(task.id, task);
  }

  return tasks.map((task) => normalizedById.get(task.id) ?? task);
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  const { lists, tasks } = state.snapshot;

  switch (action.type) {
    case "HYDRATE": {
      return {
        snapshot: action.snapshot,
        undoEntry: null,
      };
    }

    case "ADD_LIST": {
      const title = normalizeTitle(action.title, MAX_LIST_TITLE_LENGTH);
      if (!title || lists.some((list) => list.id === action.id)) {
        return state;
      }

      const newList: TaskListEntity = {
        id: action.id,
        title,
        sortMode: "manual",
        createdAt: action.now,
        updatedAt: action.now,
      };

      return withUpdatedSnapshot(state, [...lists, newList], tasks, action.now);
    }

    case "RENAME_LIST": {
      const target = lists.find((list) => list.id === action.listId);
      if (!target) {
        return state;
      }

      const title = normalizeTitle(action.title, editLimit(MAX_LIST_TITLE_LENGTH, target.title));
      if (!title || target.title === title) {
        return state;
      }

      const nextLists = lists.map((list) =>
        list.id === action.listId ? { ...list, title, updatedAt: action.now } : list,
      );

      return withUpdatedSnapshot(state, nextLists, tasks, action.now);
    }

    case "DELETE_LIST": {
      if (lists.length <= 1) {
        return state;
      }

      const target = lists.find((list) => list.id === action.listId);
      if (!target) {
        return state;
      }

      const nextLists = lists.filter((list) => list.id !== action.listId);
      const nextTasks = tasks.filter((task) => task.listId !== action.listId);

      return withUpdatedSnapshot(state, nextLists, nextTasks, action.now, {
        id: action.undoId,
        label: `Deleted list "${target.title}"`,
      });
    }

    case "SET_LIST_SORT_MODE": {
      const target = lists.find((list) => list.id === action.listId);
      if (!target || target.sortMode === action.sortMode) {
        return state;
      }

      const nextLists = lists.map((list) =>
        list.id === action.listId
          ? { ...list, sortMode: action.sortMode, updatedAt: action.now }
          : list,
      );

      return withUpdatedSnapshot(state, nextLists, tasks, action.now);
    }

    case "ADD_TASK": {
      const title = normalizeTitle(action.title, MAX_TASK_TITLE_LENGTH);
      if (!title) {
        return state;
      }
      if (!lists.some((list) => list.id === action.listId)) {
        return state;
      }
      if (tasks.some((task) => task.id === action.id)) {
        return state;
      }

      const parentId = action.parentId ?? null;
      if (parentId !== null) {
        const parent = tasks.find((task) => task.id === parentId);
        if (
          !parent ||
          parent.listId !== action.listId ||
          parent.parentId !== null ||
          parent.isCompleted
        ) {
          return state;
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
        createdAt: action.now,
        updatedAt: action.now,
        completedAt: null,
      };

      const nextTasks = normalizeSiblingGroups([...tasks, newTask], [newTask]);
      return withUpdatedSnapshot(state, lists, nextTasks, action.now);
    }

    case "UPDATE_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return state;
      }

      let nextTitle = target.title;
      if (action.patch.title !== undefined) {
        const trimmedTitle = normalizeTitle(
          action.patch.title,
          editLimit(MAX_TASK_TITLE_LENGTH, target.title),
        );
        if (!trimmedTitle) {
          return state;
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
        return state;
      }

      const nextTasks = tasks.map((task) =>
        task.id === action.taskId
          ? {
              ...task,
              title: nextTitle,
              notes: nextNotes,
              dueDate: nextDueDate,
              updatedAt: action.now,
            }
          : task,
      );

      return withUpdatedSnapshot(state, lists, nextTasks, action.now);
    }

    case "TOGGLE_TASK_COMPLETED": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return state;
      }

      if (!target.isCompleted) {
        // Completing a task also completes all of its active subtasks.
        const nextTasks = tasks.map((task) => {
          if (task.id === target.id) {
            return {
              ...task,
              isCompleted: true,
              completedAt: action.now,
              updatedAt: action.now,
            };
          }
          if (task.parentId === target.id && !task.isCompleted) {
            return {
              ...task,
              isCompleted: true,
              completedAt: action.now,
              updatedAt: action.now,
            };
          }
          return task;
        });

        return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
          id: action.undoId,
          label: "Task completed",
        });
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
            updatedAt: action.now,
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
            updatedAt: action.now,
          };
        }
        if (reopenParentId !== null && task.id === reopenParentId && task.isCompleted) {
          return {
            ...task,
            isCompleted: false,
            completedAt: null,
            updatedAt: action.now,
          };
        }
        return task;
      });

      return withUpdatedSnapshot(state, lists, nextTasks, action.now);
    }

    case "TOGGLE_TASK_STARRED": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return state;
      }

      const nextTasks = tasks.map((task) =>
        task.id === action.taskId
          ? {
              ...task,
              isStarred: !task.isStarred,
              updatedAt: action.now,
            }
          : task,
      );

      return withUpdatedSnapshot(state, lists, nextTasks, action.now);
    }

    case "DELETE_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target) {
        return state;
      }

      const remaining = tasks.filter(
        (task) => task.id !== action.taskId && task.parentId !== action.taskId,
      );
      const nextTasks = normalizeSiblingGroups(remaining, [target]);

      return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
        id: action.undoId,
        label: "Task deleted",
      });
    }

    case "CLEAR_COMPLETED_TASKS": {
      if (!lists.some((list) => list.id === action.listId)) {
        return state;
      }

      const removedIds = new Set<string>();
      for (const task of tasks) {
        if (task.listId === action.listId && task.isCompleted) {
          removedIds.add(task.id);
        }
      }

      if (removedIds.size === 0) {
        return state;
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

      return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
        id: action.undoId,
        label: `Cleared ${removedCount} completed task${removedCount === 1 ? "" : "s"}`,
      });
    }

    case "MOVE_TASK_TO_LIST": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (
        !target ||
        target.listId === action.targetListId ||
        !lists.some((list) => list.id === action.targetListId)
      ) {
        return state;
      }

      const movedTasks = tasks.map((task) => {
        if (task.id === target.id) {
          return {
            ...task,
            listId: action.targetListId,
            parentId: null,
            position: -1,
            updatedAt: action.now,
          };
        }
        if (target.parentId === null && task.parentId === target.id) {
          return {
            ...task,
            listId: action.targetListId,
            updatedAt: action.now,
          };
        }
        return task;
      });

      const nextTasks = normalizeSiblingGroups(movedTasks, [
        target,
        { listId: action.targetListId, parentId: null },
        { listId: action.targetListId, parentId: target.id },
      ]);
      const targetList = lists.find((list) => list.id === action.targetListId);
      return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
        id: action.undoId,
        label: `Moved to "${targetList?.title ?? ""}"`,
      });
    }

    case "INDENT_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      const targetParent = tasks.find((task) => task.id === action.targetParentId);

      if (
        !target ||
        !targetParent ||
        target.id === targetParent.id ||
        target.listId !== targetParent.listId ||
        target.parentId !== null ||
        targetParent.parentId !== null ||
        targetParent.isCompleted
      ) {
        return state;
      }

      const hasSubtasks = tasks.some((task) => task.parentId === target.id);
      if (hasSubtasks) {
        return state;
      }

      const indented = tasks.map((task) =>
        task.id === target.id
          ? {
              ...task,
              parentId: targetParent.id,
              position: Number.MAX_SAFE_INTEGER,
              updatedAt: action.now,
            }
          : task,
      );

      const nextTasks = normalizeSiblingGroups(indented, [
        target,
        { listId: target.listId, parentId: targetParent.id },
      ]);
      return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
        id: action.undoId,
        label: `Made subtask of "${targetParent.title}"`,
      });
    }

    case "OUTDENT_TASK": {
      const target = tasks.find((task) => task.id === action.taskId);
      if (!target || target.parentId === null) {
        return state;
      }

      const parent = tasks.find((task) => task.id === target.parentId);
      const promotedPosition = parent ? parent.position + 0.5 : target.position;

      const outdented = tasks.map((task) =>
        task.id === target.id
          ? {
              ...task,
              parentId: null,
              position: promotedPosition,
              updatedAt: action.now,
            }
          : task,
      );

      const nextTasks = normalizeSiblingGroups(outdented, [
        target,
        { listId: target.listId, parentId: null },
      ]);
      return withUpdatedSnapshot(state, lists, nextTasks, action.now, {
        id: action.undoId,
        label: "Moved to top level",
      });
    }

    case "REORDER_TASKS": {
      const list = lists.find((item) => item.id === action.listId);
      if (!list) {
        return state;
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
      const previousById = new Map<string, TaskEntity>();
      for (const task of tasks) {
        if (task.listId === action.listId && task.parentId === action.parentId) {
          previousById.set(task.id, task);
        }
      }
      const nextTasks = normalizeSiblingGroups(reordered, [
        { listId: action.listId, parentId: action.parentId },
      ]).map((task) => {
        const previous = previousById.get(task.id);
        return previous && previous.position !== task.position
          ? { ...task, updatedAt: action.now }
          : task;
      });
      const switchesToManual = action.parentId === null && list.sortMode !== "manual";
      const nextLists = switchesToManual
        ? lists.map((item) =>
            item.id === action.listId
              ? { ...item, sortMode: "manual" as const, updatedAt: action.now }
              : item,
          )
        : lists;

      // A plain manual reorder is visible and trivially redone by dragging again;
      // only the implicit Date/Title -> "My order" switch is surprising enough to undo.
      return withUpdatedSnapshot(
        state,
        nextLists,
        nextTasks,
        action.now,
        switchesToManual ? { id: action.undoId, label: "Sorting changed to My order" } : undefined,
      );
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

    case "PRUNE_COMPLETED_TASKS": {
      if (action.taskIds.length === 0) {
        return state;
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
      // Completed subtasks under active, missing, or non-excluded completed parents are rejected.
      const acceptedRootIds = new Set<string>();
      for (const id of requestedIds) {
        const task = taskById.get(id);
        if (!task || !task.isCompleted) {
          continue;
        }
        if (task.parentId === null && !rootsWithActiveChild.has(task.id)) {
          acceptedRootIds.add(task.id);
        }
      }

      if (acceptedRootIds.size === 0) {
        return state;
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
      const finiteNow = Number.isFinite(action.now) ? action.now : 0;
      const effectiveNow = Math.max(finiteNow, getMaxExistingUpdatedAt(state.snapshot) + 1);

      return withUpdatedSnapshot(state, lists, nextTasks, effectiveNow, {
        id: action.undoId,
        label: `Pruned ${removedCount} completed task${removedCount === 1 ? "" : "s"}`,
      });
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
  }
}
