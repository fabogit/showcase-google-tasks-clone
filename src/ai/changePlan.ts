import { isCalendarDate, type CalendarDate } from "../domain/calendarDate";
import { isSortMode } from "../domain/schema";
import {
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  type WorkspaceSnapshotV2,
} from "../domain/types";
import { applyBatchActions, type BatchableWorkspaceAction } from "../domain/workspaceReducer";
import { createId as defaultCreateId } from "../utils/id";
import { isRecord } from "../utils/isRecord";

export const MAX_PROPOSED_OPERATIONS = 50;
export const MAX_PLAN_SUMMARY_LENGTH = 200;
export const MAX_OPERATION_ID_ARRAY_LENGTH = 500;

export type RiskTier = "SAFE" | "MUTATIVE" | "DESTRUCTIVE";

const RISK_SEVERITY: Readonly<Record<RiskTier, number>> = {
  SAFE: 0,
  MUTATIVE: 1,
  DESTRUCTIVE: 2,
};

export interface SubtaskStateSnapshot {
  readonly taskId: string;
  readonly isCompleted: boolean;
}

export interface ChangePlanItem {
  readonly id: string;
  readonly description: string;
  readonly riskTier: RiskTier;
  readonly action: BatchableWorkspaceAction;
  readonly selectedByDefault: true;
  readonly expectedCompleted?: boolean;
  readonly expectedSubtaskStates?: readonly SubtaskStateSnapshot[];
  readonly expectedStarred?: boolean;
}

export interface ChangePlan {
  readonly id: string;
  readonly summary: string;
  readonly baseUpdatedAt: number;
  readonly riskTier: RiskTier;
  readonly items: readonly ChangePlanItem[];
  readonly createdAt: number;
}

export type ChangePlanValidationResult =
  | {
      readonly ok: true;
      readonly isStale: boolean;
      readonly selectedItems: readonly ChangePlanItem[];
      readonly resultingSnapshot: WorkspaceSnapshotV2;
      readonly appliedCount: number;
      readonly skippedCount: number;
    }
  | {
      readonly ok: false;
      readonly isStale: boolean;
      readonly failedItemId: string;
      readonly failedIndex: number;
      readonly reason: string;
    };

export interface CompileChangePlanOptions {
  readonly createId?: () => string;
  readonly now?: () => number;
}

export type CompileChangePlanResult =
  | {
      readonly ok: true;
      readonly plan: ChangePlan;
      readonly appliedCount: number;
      readonly skippedCount: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly failedIndex?: number;
    };

/**
 * Classifies a domain mutation action into its operational risk tier.
 */
export function classifyActionRiskTier(action: BatchableWorkspaceAction): RiskTier {
  switch (action.type) {
    case "ADD_LIST":
    case "ADD_TASK":
    case "TOGGLE_TASK_STARRED":
    case "SET_LIST_SORT_MODE":
    case "REORDER_TASKS":
      return "SAFE";

    case "RENAME_LIST":
    case "UPDATE_TASK":
    case "TOGGLE_TASK_COMPLETED":
    case "MOVE_TASK_TO_LIST":
    case "INDENT_TASK":
    case "OUTDENT_TASK":
      return "MUTATIVE";

    case "DELETE_LIST":
    case "DELETE_TASK":
    case "CLEAR_COMPLETED_TASKS":
    case "PRUNE_COMPLETED_TASKS":
      return "DESTRUCTIVE";

    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

/**
 * Returns the highest risk tier across all items in a plan (defaults to `"SAFE"` when empty).
 */
export function computePlanRiskTier(items: readonly Pick<ChangePlanItem, "riskTier">[]): RiskTier {
  let highest: RiskTier = "SAFE";
  for (const item of items) {
    if (RISK_SEVERITY[item.riskTier] > RISK_SEVERITY[highest]) {
      highest = item.riskTier;
    }
  }
  return highest;
}

/**
 * Validates a `ChangePlan` against a live workspace snapshot using `applyBatchActions` dry-run.
 * Checks staleness (`liveSnapshot.updatedAt !== plan.baseUpdatedAt`) and optionally restricts
 * validation to the subset of user-selected item IDs.
 */
export function validateChangePlan(
  plan: ChangePlan,
  liveSnapshot: WorkspaceSnapshotV2,
  selectedItemIds?: ReadonlySet<string> | readonly string[],
): ChangePlanValidationResult {
  const isStale = liveSnapshot.updatedAt !== plan.baseUpdatedAt;
  const selectionSet =
    selectedItemIds === undefined
      ? null
      : selectedItemIds instanceof Set
        ? selectedItemIds
        : new Set(selectedItemIds);

  const selectedItems =
    selectionSet === null ? plan.items : plan.items.filter((item) => selectionSet.has(item.id));

  if (isStale) {
    let currentSnapshot = liveSnapshot;
    let appliedCount = 0;
    let skippedCount = 0;

    for (let index = 0; index < selectedItems.length; index += 1) {
      const item = selectedItems[index];

      if (item.action.type === "TOGGLE_TASK_COMPLETED") {
        const { taskId } = item.action;
        const liveTask = currentSnapshot.tasks.find((task) => task.id === taskId);
        if (
          item.expectedCompleted !== undefined &&
          liveTask &&
          liveTask.isCompleted !== item.expectedCompleted
        ) {
          return {
            ok: false,
            isStale: true,
            failedItemId: item.id,
            failedIndex: index,
            reason: `Task "${liveTask.title}" completion state changed since this plan was drafted. Refresh and review before applying.`,
          };
        }
        if (item.expectedSubtaskStates !== undefined && liveTask) {
          const liveSubtasks = currentSnapshot.tasks
            .filter((task) => task.parentId === taskId)
            .map((task) => ({ taskId: task.id, isCompleted: task.isCompleted }))
            .sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
          const expected = item.expectedSubtaskStates;
          const subtasksChanged =
            liveSubtasks.length !== expected.length ||
            liveSubtasks.some(
              (sub, subIndex) =>
                sub.taskId !== expected[subIndex].taskId ||
                sub.isCompleted !== expected[subIndex].isCompleted,
            );
          if (subtasksChanged) {
            return {
              ok: false,
              isStale: true,
              failedItemId: item.id,
              failedIndex: index,
              reason: `Subtasks of "${liveTask.title}" changed since this plan was drafted. Refresh and review before applying.`,
            };
          }
        }
      }

      if (item.action.type === "TOGGLE_TASK_STARRED" && item.expectedStarred !== undefined) {
        const { taskId } = item.action;
        const liveTask = currentSnapshot.tasks.find((task) => task.id === taskId);
        if (liveTask && liveTask.isStarred !== item.expectedStarred) {
          return {
            ok: false,
            isStale: true,
            failedItemId: item.id,
            failedIndex: index,
            reason: `Task "${liveTask.title}" star state changed since this plan was drafted. Refresh and review before applying.`,
          };
        }
      }

      const stepResult = applyBatchActions(currentSnapshot, [item.action]);
      if (!stepResult.ok) {
        return {
          ok: false,
          isStale: true,
          failedItemId: item.id,
          failedIndex: index,
          reason: stepResult.reason,
        };
      }

      currentSnapshot = stepResult.snapshot;
      appliedCount += stepResult.appliedCount;
      skippedCount += stepResult.skippedCount;
    }

    return {
      ok: true,
      isStale: true,
      selectedItems,
      resultingSnapshot: currentSnapshot,
      appliedCount,
      skippedCount,
    };
  }

  const selectedActions = selectedItems.map((item) => item.action);

  const result = applyBatchActions(liveSnapshot, selectedActions);
  if (!result.ok) {
    const failedItem = selectedItems[result.failedIndex];
    return {
      ok: false,
      isStale,
      failedItemId: failedItem?.id ?? "",
      failedIndex: result.failedIndex,
      reason: result.reason,
    };
  }

  return {
    ok: true,
    isStale,
    selectedItems,
    resultingSnapshot: result.snapshot,
    appliedCount: result.appliedCount,
    skippedCount: result.skippedCount,
  };
}

type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function readNonEmptyTrimmedString(raw: unknown, fieldName: string): ParseResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, reason: `${fieldName} must be a string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: `${fieldName} cannot be empty.` };
  }
  return { ok: true, value: trimmed };
}

function readTitle(raw: unknown, fieldName: string, maxLength: number): ParseResult<string> {
  const text = readNonEmptyTrimmedString(raw, fieldName);
  if (!text.ok) {
    return text;
  }
  if (text.value.length > maxLength) {
    return {
      ok: false,
      reason: `${fieldName} exceeds maximum length of ${maxLength} characters.`,
    };
  }
  return text;
}

function readNotes(raw: unknown, fieldName: string): ParseResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, reason: `${fieldName} must be a string.` };
  }
  if (raw.length > MAX_TASK_NOTES_LENGTH) {
    return {
      ok: false,
      reason: `${fieldName} exceeds maximum length of ${MAX_TASK_NOTES_LENGTH} characters.`,
    };
  }
  return { ok: true, value: raw };
}

function readNullableCalendarDate(
  raw: unknown,
  fieldName: string,
): ParseResult<CalendarDate | null> {
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string" || !isCalendarDate(raw)) {
    return {
      ok: false,
      reason: `${fieldName} must be a valid YYYY-MM-DD calendar date or null.`,
    };
  }
  return { ok: true, value: raw };
}

function readStringArray(raw: unknown, fieldName: string): ParseResult<readonly string[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `${fieldName} must be an array of strings.` };
  }
  if (raw.length > MAX_OPERATION_ID_ARRAY_LENGTH) {
    return {
      ok: false,
      reason: `${fieldName} exceeds maximum length of ${MAX_OPERATION_ID_ARRAY_LENGTH} items.`,
    };
  }
  const values: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = readNonEmptyTrimmedString(raw[i], `${fieldName}[${i}]`);
    if (!entry.ok) {
      return entry;
    }
    values.push(entry.value);
  }
  return { ok: true, value: values };
}

interface TempIdRegistry {
  readonly listTempIds: Map<string, string>;
  readonly taskTempIds: Map<string, string>;
  readonly usedTempIds: Set<string>;
  readonly existingIds: Set<string>;
  readonly createId: () => string;
}

function createTempIdRegistry(
  snapshot: WorkspaceSnapshotV2,
  createId: () => string,
): TempIdRegistry {
  const existingIds = new Set<string>();
  for (const list of snapshot.lists) {
    existingIds.add(list.id);
  }
  for (const task of snapshot.tasks) {
    existingIds.add(task.id);
  }
  return {
    listTempIds: new Map(),
    taskTempIds: new Map(),
    usedTempIds: new Set(),
    existingIds,
    createId,
  };
}

function registerTempId(
  registry: TempIdRegistry,
  kind: "list" | "task",
  rawTempId: unknown,
): ParseResult<string> {
  if (rawTempId === undefined) {
    return { ok: true, value: registry.createId() };
  }
  const parsed = readNonEmptyTrimmedString(rawTempId, "tempId");
  if (!parsed.ok) {
    return parsed;
  }
  if (registry.usedTempIds.has(parsed.value)) {
    return { ok: false, reason: `Duplicate tempId "${parsed.value}" in proposed operations.` };
  }
  if (registry.existingIds.has(parsed.value)) {
    return {
      ok: false,
      reason: `tempId "${parsed.value}" collides with an existing workspace ID.`,
    };
  }
  const generated = registry.createId();
  registry.usedTempIds.add(parsed.value);
  if (kind === "list") {
    registry.listTempIds.set(parsed.value, generated);
  } else {
    registry.taskTempIds.set(parsed.value, generated);
  }
  return { ok: true, value: generated };
}

function resolveListRef(registry: TempIdRegistry, rawId: string): ParseResult<string> {
  const fromTemp = registry.listTempIds.get(rawId);
  if (fromTemp !== undefined) {
    return { ok: true, value: fromTemp };
  }
  if (registry.taskTempIds.has(rawId)) {
    return { ok: false, reason: `tempId "${rawId}" refers to a task, not a list.` };
  }
  return { ok: true, value: rawId };
}

function resolveTaskRef(registry: TempIdRegistry, rawId: string): ParseResult<string> {
  const fromTemp = registry.taskTempIds.get(rawId);
  if (fromTemp !== undefined) {
    return { ok: true, value: fromTemp };
  }
  if (registry.listTempIds.has(rawId)) {
    return { ok: false, reason: `tempId "${rawId}" refers to a list, not a task.` };
  }
  return { ok: true, value: rawId };
}

interface TitleLookup {
  readonly listTitles: Map<string, string>;
  readonly taskTitles: Map<string, string>;
}

function createTitleLookup(snapshot: WorkspaceSnapshotV2): TitleLookup {
  const listTitles = new Map<string, string>();
  const taskTitles = new Map<string, string>();
  for (const list of snapshot.lists) {
    listTitles.set(list.id, list.title);
  }
  for (const task of snapshot.tasks) {
    taskTitles.set(task.id, task.title);
  }
  return { listTitles, taskTitles };
}

function countTasksInList(snapshot: WorkspaceSnapshotV2, listId: string): number {
  let count = 0;
  for (const task of snapshot.tasks) {
    if (task.listId === listId) {
      count += 1;
    }
  }
  return count;
}

function countCompletedTargetsInList(snapshot: WorkspaceSnapshotV2, listId: string): number {
  const removedIds = new Set<string>();
  for (const task of snapshot.tasks) {
    if (task.listId === listId && task.isCompleted) {
      removedIds.add(task.id);
    }
  }
  if (removedIds.size === 0) {
    return 0;
  }
  let count = 0;
  for (const task of snapshot.tasks) {
    if (removedIds.has(task.id) || (task.parentId !== null && removedIds.has(task.parentId))) {
      count += 1;
    }
  }
  return count;
}

function describeAction(
  action: BatchableWorkspaceAction,
  titles: TitleLookup,
  snapshot: WorkspaceSnapshotV2,
): string {
  const listLabel = (id: string): string => titles.listTitles.get(id) ?? id;
  const taskLabel = (id: string): string => titles.taskTitles.get(id) ?? id;

  switch (action.type) {
    case "ADD_LIST":
      return `Create list "${action.title}"`;
    case "RENAME_LIST":
      return `Rename list "${listLabel(action.listId)}" to "${action.title}"`;
    case "DELETE_LIST": {
      const taskCount = countTasksInList(snapshot, action.listId);
      if (taskCount > 0) {
        return `Delete list "${listLabel(action.listId)}" (${taskCount} task${taskCount === 1 ? "" : "s"})`;
      }
      return `Delete list "${listLabel(action.listId)}"`;
    }
    case "SET_LIST_SORT_MODE":
      return `Set sort mode of list "${listLabel(action.listId)}" to "${action.sortMode}"`;
    case "ADD_TASK":
      return action.parentId
        ? `Create subtask "${action.title}" under "${taskLabel(action.parentId)}"`
        : `Create task "${action.title}" in "${listLabel(action.listId)}"`;
    case "UPDATE_TASK": {
      const changes: string[] = [];
      if (action.patch.title !== undefined) {
        changes.push(`title -> "${action.patch.title}"`);
      }
      if (action.patch.dueDate !== undefined) {
        changes.push(`due date -> ${action.patch.dueDate ?? "cleared"}`);
      }
      if (action.patch.notes !== undefined) {
        if (action.patch.notes.length === 0) {
          changes.push("notes -> cleared");
        } else {
          const collapsed = action.patch.notes.replace(/\s+/g, " ").trim();
          const preview = collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
          changes.push(`notes -> updated (${action.patch.notes.length} chars: "${preview}")`);
        }
      }
      return changes.length > 0
        ? `Update task "${taskLabel(action.taskId)}" (${changes.join(", ")})`
        : `Update task "${taskLabel(action.taskId)}"`;
    }
    case "TOGGLE_TASK_COMPLETED":
      return `Toggle completion on task "${taskLabel(action.taskId)}"`;
    case "TOGGLE_TASK_STARRED":
      return `Toggle star on task "${taskLabel(action.taskId)}"`;
    case "DELETE_TASK": {
      let subtaskCount = 0;
      for (const task of snapshot.tasks) {
        if (task.parentId === action.taskId) {
          subtaskCount += 1;
        }
      }
      if (subtaskCount > 0) {
        return `Delete task "${taskLabel(action.taskId)}" (+ ${subtaskCount} subtask${subtaskCount === 1 ? "" : "s"})`;
      }
      return `Delete task "${taskLabel(action.taskId)}"`;
    }
    case "CLEAR_COMPLETED_TASKS": {
      const completedCount = countCompletedTargetsInList(snapshot, action.listId);
      return `Clear ${completedCount} completed task${completedCount === 1 ? "" : "s"} in list "${listLabel(action.listId)}"`;
    }
    case "MOVE_TASK_TO_LIST":
      return `Move task "${taskLabel(action.taskId)}" to list "${listLabel(action.targetListId)}"`;
    case "INDENT_TASK":
      return `Indent task "${taskLabel(action.taskId)}" under "${taskLabel(action.targetParentId)}"`;
    case "OUTDENT_TASK":
      return `Outdent task "${taskLabel(action.taskId)}" to top level`;
    case "REORDER_TASKS":
      return `Reorder tasks in list "${listLabel(action.listId)}"`;
    case "PRUNE_COMPLETED_TASKS":
      return `Prune ${action.taskIds.length} completed task${action.taskIds.length === 1 ? "" : "s"}`;
  }
}

function parseOperation(
  rawOp: unknown,
  registry: TempIdRegistry,
  titles: TitleLookup,
  snapshot: WorkspaceSnapshotV2,
): ParseResult<{ readonly action: BatchableWorkspaceAction; readonly description: string }> {
  if (!isRecord(rawOp)) {
    return { ok: false, reason: "Each operation must be a JSON object." };
  }

  const typeResult = readNonEmptyTrimmedString(rawOp.type, "type");
  if (!typeResult.ok) {
    return typeResult;
  }

  // Always derive confirmation UI copy deterministically from the validated action and
  // workspace snapshot; never trust LLM-supplied description strings.
  const finish = (
    action: BatchableWorkspaceAction,
  ): ParseResult<{ readonly action: BatchableWorkspaceAction; readonly description: string }> => ({
    ok: true,
    value: {
      action,
      description: describeAction(action, titles, snapshot),
    },
  });

  switch (typeResult.value) {
    case "add_list": {
      const title = readTitle(rawOp.title, "title", MAX_LIST_TITLE_LENGTH);
      if (!title.ok) return title;
      const id = registerTempId(registry, "list", rawOp.tempId);
      if (!id.ok) return id;
      const outcome = finish({ type: "ADD_LIST", id: id.value, title: title.value });
      titles.listTitles.set(id.value, title.value);
      return outcome;
    }

    case "rename_list": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;
      const title = readTitle(rawOp.title, "title", MAX_LIST_TITLE_LENGTH);
      if (!title.ok) return title;
      const outcome = finish({ type: "RENAME_LIST", listId: listId.value, title: title.value });
      titles.listTitles.set(listId.value, title.value);
      return outcome;
    }

    case "delete_list": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;
      return finish({ type: "DELETE_LIST", listId: listId.value });
    }

    case "set_list_sort_mode": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;
      if (!isSortMode(rawOp.sortMode)) {
        return {
          ok: false,
          reason: 'sortMode must be one of "manual", "dueDate", or "title".',
        };
      }
      return finish({ type: "SET_LIST_SORT_MODE", listId: listId.value, sortMode: rawOp.sortMode });
    }

    case "add_task": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;

      const title = readTitle(rawOp.title, "title", MAX_TASK_TITLE_LENGTH);
      if (!title.ok) return title;

      let parentId: string | null | undefined;
      if (rawOp.parentId === null) {
        parentId = null;
      } else if (rawOp.parentId !== undefined) {
        const rawParentId = readNonEmptyTrimmedString(rawOp.parentId, "parentId");
        if (!rawParentId.ok) return rawParentId;
        const resolvedParent = resolveTaskRef(registry, rawParentId.value);
        if (!resolvedParent.ok) return resolvedParent;
        parentId = resolvedParent.value;
      }

      let notes: string | undefined;
      if (rawOp.notes !== undefined) {
        const parsedNotes = readNotes(rawOp.notes, "notes");
        if (!parsedNotes.ok) return parsedNotes;
        notes = parsedNotes.value;
      }

      let dueDate: CalendarDate | null | undefined;
      if (rawOp.dueDate !== undefined) {
        const parsedDate = readNullableCalendarDate(rawOp.dueDate, "dueDate");
        if (!parsedDate.ok) return parsedDate;
        dueDate = parsedDate.value;
      }

      let isStarred: boolean | undefined;
      if (rawOp.isStarred !== undefined) {
        if (typeof rawOp.isStarred !== "boolean") {
          return { ok: false, reason: "isStarred must be a boolean." };
        }
        isStarred = rawOp.isStarred;
      }

      const id = registerTempId(registry, "task", rawOp.tempId);
      if (!id.ok) return id;

      const outcome = finish({
        type: "ADD_TASK",
        id: id.value,
        listId: listId.value,
        ...(parentId !== undefined ? { parentId } : {}),
        title: title.value,
        ...(notes !== undefined ? { notes } : {}),
        ...(dueDate !== undefined ? { dueDate } : {}),
        ...(isStarred !== undefined ? { isStarred } : {}),
      });
      titles.taskTitles.set(id.value, title.value);
      return outcome;
    }

    case "update_task": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;

      const patch: {
        title?: string;
        notes?: string;
        dueDate?: CalendarDate | null;
      } = {};

      if (rawOp.title !== undefined) {
        const title = readTitle(rawOp.title, "title", MAX_TASK_TITLE_LENGTH);
        if (!title.ok) return title;
        patch.title = title.value;
      }

      if (rawOp.notes !== undefined) {
        const notes = readNotes(rawOp.notes, "notes");
        if (!notes.ok) return notes;
        patch.notes = notes.value;
      }

      if (rawOp.dueDate !== undefined) {
        const dueDate = readNullableCalendarDate(rawOp.dueDate, "dueDate");
        if (!dueDate.ok) return dueDate;
        patch.dueDate = dueDate.value;
      }

      if (patch.title === undefined && patch.notes === undefined && patch.dueDate === undefined) {
        return {
          ok: false,
          reason: "update_task requires at least one of title, notes, or dueDate.",
        };
      }

      const outcome = finish({ type: "UPDATE_TASK", taskId: taskId.value, patch });
      if (patch.title !== undefined) {
        titles.taskTitles.set(taskId.value, patch.title);
      }
      return outcome;
    }

    case "toggle_task_completed": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      return finish({ type: "TOGGLE_TASK_COMPLETED", taskId: taskId.value });
    }

    case "toggle_task_starred": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      return finish({ type: "TOGGLE_TASK_STARRED", taskId: taskId.value });
    }

    case "delete_task": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      return finish({ type: "DELETE_TASK", taskId: taskId.value });
    }

    case "clear_completed_tasks": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;
      return finish({ type: "CLEAR_COMPLETED_TASKS", listId: listId.value });
    }

    case "move_task_to_list": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      const rawListId = readNonEmptyTrimmedString(rawOp.targetListId, "targetListId");
      if (!rawListId.ok) return rawListId;
      const targetListId = resolveListRef(registry, rawListId.value);
      if (!targetListId.ok) return targetListId;
      return finish({
        type: "MOVE_TASK_TO_LIST",
        taskId: taskId.value,
        targetListId: targetListId.value,
      });
    }

    case "indent_task": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      const rawParentId = readNonEmptyTrimmedString(rawOp.targetParentId, "targetParentId");
      if (!rawParentId.ok) return rawParentId;
      const targetParentId = resolveTaskRef(registry, rawParentId.value);
      if (!targetParentId.ok) return targetParentId;
      return finish({
        type: "INDENT_TASK",
        taskId: taskId.value,
        targetParentId: targetParentId.value,
      });
    }

    case "outdent_task": {
      const rawTaskId = readNonEmptyTrimmedString(rawOp.taskId, "taskId");
      if (!rawTaskId.ok) return rawTaskId;
      const taskId = resolveTaskRef(registry, rawTaskId.value);
      if (!taskId.ok) return taskId;
      return finish({ type: "OUTDENT_TASK", taskId: taskId.value });
    }

    case "reorder_tasks": {
      const rawListId = readNonEmptyTrimmedString(rawOp.listId, "listId");
      if (!rawListId.ok) return rawListId;
      const listId = resolveListRef(registry, rawListId.value);
      if (!listId.ok) return listId;

      let parentId: string | null = null;
      if (rawOp.parentId !== undefined && rawOp.parentId !== null) {
        const rawParentId = readNonEmptyTrimmedString(rawOp.parentId, "parentId");
        if (!rawParentId.ok) return rawParentId;
        const resolvedParent = resolveTaskRef(registry, rawParentId.value);
        if (!resolvedParent.ok) return resolvedParent;
        parentId = resolvedParent.value;
      }

      const rawOrdered = readStringArray(rawOp.orderedTaskIds, "orderedTaskIds");
      if (!rawOrdered.ok) return rawOrdered;
      const orderedTaskIds: string[] = [];
      const seenOrdered = new Set<string>();
      for (const rawId of rawOrdered.value) {
        const resolved = resolveTaskRef(registry, rawId);
        if (!resolved.ok) return resolved;
        if (seenOrdered.has(resolved.value)) {
          return {
            ok: false,
            reason: `orderedTaskIds contains duplicate taskId "${resolved.value}".`,
          };
        }
        seenOrdered.add(resolved.value);
        orderedTaskIds.push(resolved.value);
      }

      return finish({
        type: "REORDER_TASKS",
        listId: listId.value,
        parentId,
        orderedTaskIds,
      });
    }

    case "prune_completed_tasks": {
      const rawTaskIds = readStringArray(rawOp.taskIds, "taskIds");
      if (!rawTaskIds.ok) return rawTaskIds;
      if (rawTaskIds.value.length === 0) {
        return {
          ok: false,
          reason: "prune_completed_tasks requires at least one taskId.",
        };
      }
      const taskIds: string[] = [];
      const seenTaskIds = new Set<string>();
      for (const rawId of rawTaskIds.value) {
        const resolved = resolveTaskRef(registry, rawId);
        if (!resolved.ok) return resolved;
        if (seenTaskIds.has(resolved.value)) {
          return {
            ok: false,
            reason: `taskIds contains duplicate taskId "${resolved.value}".`,
          };
        }
        seenTaskIds.add(resolved.value);
        taskIds.push(resolved.value);
      }
      return finish({ type: "PRUNE_COMPLETED_TASKS", taskIds });
    }

    default:
      return { ok: false, reason: `Unsupported operation type "${typeResult.value}".` };
  }
}

/**
 * Strictly validates `propose_workspace_changes` arguments, resolves intra-batch `tempId`
 * references deterministically, compiles a `ChangePlan`, and dry-runs it against `snapshot`.
 * Never returns an unvalidated plan.
 */
export function compileProposedChangePlan(
  rawArgs: Record<string, unknown>,
  snapshot: WorkspaceSnapshotV2,
  options: CompileChangePlanOptions = {},
): CompileChangePlanResult {
  const createId = options.createId ?? defaultCreateId;
  const now = options.now ?? Date.now;

  const summary = readTitle(rawArgs.summary, "summary", MAX_PLAN_SUMMARY_LENGTH);
  if (!summary.ok) {
    return { ok: false, error: summary.reason };
  }

  if (!Array.isArray(rawArgs.operations)) {
    return { ok: false, error: "operations must be an array." };
  }

  if (rawArgs.operations.length === 0) {
    return { ok: false, error: "operations must contain at least 1 item." };
  }

  if (rawArgs.operations.length > MAX_PROPOSED_OPERATIONS) {
    return {
      ok: false,
      error: `operations cannot exceed ${MAX_PROPOSED_OPERATIONS} items (received ${rawArgs.operations.length}).`,
    };
  }

  const registry = createTempIdRegistry(snapshot, createId);
  const titles = createTitleLookup(snapshot);
  const items: ChangePlanItem[] = [];
  let draftSnapshot = snapshot;
  let appliedCount = 0;
  let skippedCount = 0;

  for (let index = 0; index < rawArgs.operations.length; index += 1) {
    const parsed = parseOperation(rawArgs.operations[index], registry, titles, draftSnapshot);
    if (!parsed.ok) {
      return {
        ok: false,
        error: `Operation at index ${index} is invalid: ${parsed.reason}`,
        failedIndex: index,
      };
    }

    const action = parsed.value.action;
    let expectedCompleted: boolean | undefined;
    let expectedSubtaskStates: readonly SubtaskStateSnapshot[] | undefined;
    let expectedStarred: boolean | undefined;

    if (action.type === "TOGGLE_TASK_COMPLETED") {
      const target = draftSnapshot.tasks.find((task) => task.id === action.taskId);
      if (target) {
        expectedCompleted = target.isCompleted;
        expectedSubtaskStates = draftSnapshot.tasks
          .filter((task) => task.parentId === action.taskId)
          .map((task) => ({ taskId: task.id, isCompleted: task.isCompleted }))
          .sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
      }
    } else if (action.type === "TOGGLE_TASK_STARRED") {
      const target = draftSnapshot.tasks.find((task) => task.id === action.taskId);
      if (target) {
        expectedStarred = target.isStarred;
      }
    }

    const stepValidation = applyBatchActions(draftSnapshot, [action]);
    if (!stepValidation.ok) {
      return {
        ok: false,
        error: `Dry-run validation failed at operation index ${index}: ${stepValidation.reason}`,
        failedIndex: index,
      };
    }

    draftSnapshot = stepValidation.snapshot;
    appliedCount += stepValidation.appliedCount;
    skippedCount += stepValidation.skippedCount;

    items.push({
      id: createId(),
      description: parsed.value.description,
      riskTier: classifyActionRiskTier(action),
      action,
      selectedByDefault: true,
      ...(expectedCompleted !== undefined ? { expectedCompleted } : {}),
      ...(expectedSubtaskStates !== undefined ? { expectedSubtaskStates } : {}),
      ...(expectedStarred !== undefined ? { expectedStarred } : {}),
    });
  }

  if (appliedCount === 0) {
    return {
      ok: false,
      error: "Proposed plan results in no effective workspace changes.",
    };
  }

  const plan: ChangePlan = {
    id: createId(),
    summary: summary.value,
    baseUpdatedAt: snapshot.updatedAt,
    riskTier: computePlanRiskTier(items),
    items,
    createdAt: now(),
  };

  return {
    ok: true,
    plan,
    appliedCount,
    skippedCount,
  };
}
