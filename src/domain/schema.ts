import { createId as defaultCreateId } from "../utils/id";
import { isRecord } from "../utils/isRecord";
import { isCalendarDate } from "./calendarDate";
import {
  DEFAULT_LIST_TITLE,
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  WORKSPACE_SCHEMA_VERSION,
  type SortMode,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
} from "./types";

export interface WorkspaceFactoryOptions {
  readonly now?: () => number;
  readonly createId?: () => string;
}

export type WorkspaceLoadSource = "v2" | "fresh";

export interface ResolvedWorkspace {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly source: WorkspaceLoadSource;
  readonly warning?: string;
}

export const MAX_ENTITY_ID_LENGTH = 128;
export const MAX_VALID_TIMESTAMP = Number.MAX_SAFE_INTEGER - 1_000_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_VALID_TIMESTAMP
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isValidEntityId(value: unknown, enforceLengthLimits: boolean): value is string {
  if (!isNonEmptyString(value)) {
    return false;
  }
  if (enforceLengthLimits) {
    return value.length <= MAX_ENTITY_ID_LENGTH && !/\s/.test(value) && !hasControlChar(value);
  }
  return true;
}

export function isSortMode(value: unknown): value is SortMode {
  return value === "manual" || value === "dueDate" || value === "title";
}

/**
 * Creates a fresh v2 workspace containing a single default task list.
 */
export function createEmptyWorkspace(options?: WorkspaceFactoryOptions): WorkspaceSnapshotV2 {
  const now = options?.now ?? Date.now;
  const generateId = options?.createId ?? defaultCreateId;
  const timestamp = now();

  const defaultList: TaskListEntity = {
    id: generateId(),
    title: DEFAULT_LIST_TITLE,
    sortMode: "manual",
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    lists: [defaultList],
    tasks: [],
    updatedAt: timestamp,
  };
}

/**
 * Normalizes sibling task `position` values into dense `0, 1, 2, ...` integers
 * within each `(listId, parentId)` group, preserving relative order. Order: `position`, then
 * `createdAt`, then `id`.
 */
export function normalizeTaskPositions(tasks: readonly TaskEntity[]): TaskEntity[] {
  const groupsByList = new Map<string, Map<string | null, TaskEntity[]>>();

  for (const task of tasks) {
    let byParent = groupsByList.get(task.listId);
    if (!byParent) {
      byParent = new Map<string | null, TaskEntity[]>();
      groupsByList.set(task.listId, byParent);
    }
    const group = byParent.get(task.parentId);
    if (group) {
      group.push(task);
    } else {
      byParent.set(task.parentId, [task]);
    }
  }

  const normalizedPositionById = new Map<string, number>();

  for (const byParent of groupsByList.values()) {
    for (const group of byParent.values()) {
      group.sort((a, b) => {
        if (a.position !== b.position) {
          return a.position - b.position;
        }
        if (a.createdAt !== b.createdAt) {
          return a.createdAt - b.createdAt;
        }
        // Exact ties end on the id so the order never depends on the array order the caller
        // happened to hold (two tabs merging the same data must agree).
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      for (let index = 0; index < group.length; index += 1) {
        normalizedPositionById.set(group[index].id, index);
      }
    }
  }

  return tasks.map((task) => {
    const nextPosition = normalizedPositionById.get(task.id) ?? 0;
    return task.position === nextPosition ? task : { ...task, position: nextPosition };
  });
}

export interface ParseWorkspaceDiagnosticsOptions {
  /** When `true`, clamps titles (after trim) and notes to `MAX_*_LENGTH` and reports warnings. */
  readonly enforceLengthLimits?: boolean;
}

export interface ParsedWorkspaceDiagnostics {
  readonly snapshot: WorkspaceSnapshotV2 | null;
  readonly warnings: readonly string[];
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}

interface ParsedListOutcome {
  readonly list: TaskListEntity | null;
  readonly titleClamped: boolean;
  readonly invalidId: boolean;
}

function parseTaskListEntity(raw: unknown, enforceLengthLimits: boolean): ParsedListOutcome {
  if (!isRecord(raw)) {
    return { list: null, titleClamped: false, invalidId: false };
  }

  if (isNonEmptyString(raw.id) && !isValidEntityId(raw.id, enforceLengthLimits)) {
    return { list: null, titleClamped: false, invalidId: true };
  }

  if (
    !isValidEntityId(raw.id, enforceLengthLimits) ||
    !isNonEmptyString(raw.title) ||
    !isSortMode(raw.sortMode) ||
    !isSafeNonNegativeInteger(raw.createdAt) ||
    !isSafeNonNegativeInteger(raw.updatedAt)
  ) {
    return { list: null, titleClamped: false, invalidId: false };
  }

  const trimmedTitle = raw.title.trim();
  const titleClamped = enforceLengthLimits && trimmedTitle.length > MAX_LIST_TITLE_LENGTH;
  const title = titleClamped
    ? trimmedTitle.slice(0, MAX_LIST_TITLE_LENGTH).trimEnd()
    : trimmedTitle;

  return {
    list: {
      id: raw.id,
      title,
      sortMode: raw.sortMode,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    },
    titleClamped,
    invalidId: false,
  };
}

interface ParsedTaskOutcome {
  readonly task: TaskEntity | null;
  readonly missingList: boolean;
  readonly invalidId: boolean;
  readonly titleClamped: boolean;
  readonly notesClamped: boolean;
}

function parseTaskEntity(
  raw: unknown,
  validListIds: ReadonlySet<string>,
  enforceLengthLimits: boolean,
): ParsedTaskOutcome {
  if (!isRecord(raw)) {
    return {
      task: null,
      missingList: false,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  if (
    (isNonEmptyString(raw.id) && !isValidEntityId(raw.id, enforceLengthLimits)) ||
    (isNonEmptyString(raw.listId) && !isValidEntityId(raw.listId, enforceLengthLimits)) ||
    (raw.parentId !== null &&
      isNonEmptyString(raw.parentId) &&
      !isValidEntityId(raw.parentId, enforceLengthLimits))
  ) {
    return {
      task: null,
      missingList: false,
      invalidId: true,
      titleClamped: false,
      notesClamped: false,
    };
  }

  if (
    !isValidEntityId(raw.id, enforceLengthLimits) ||
    !isValidEntityId(raw.listId, enforceLengthLimits) ||
    !isNonEmptyString(raw.title) ||
    typeof raw.notes !== "string" ||
    typeof raw.isCompleted !== "boolean" ||
    typeof raw.isStarred !== "boolean" ||
    !isFiniteNumber(raw.position) ||
    !isSafeNonNegativeInteger(raw.createdAt) ||
    !isSafeNonNegativeInteger(raw.updatedAt)
  ) {
    return {
      task: null,
      missingList: false,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  if (!validListIds.has(raw.listId)) {
    return {
      task: null,
      missingList: true,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  let parentId: string | null;
  if (raw.parentId === null) {
    parentId = null;
  } else if (isValidEntityId(raw.parentId, enforceLengthLimits)) {
    parentId = raw.parentId;
  } else {
    return {
      task: null,
      missingList: false,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  let dueDate: TaskEntity["dueDate"];
  if (raw.dueDate === null) {
    dueDate = null;
  } else if (isCalendarDate(raw.dueDate)) {
    dueDate = raw.dueDate;
  } else {
    return {
      task: null,
      missingList: false,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  let completedAt: number | null;
  if (raw.completedAt === null) {
    completedAt = null;
  } else if (isSafeNonNegativeInteger(raw.completedAt)) {
    completedAt = raw.completedAt;
  } else {
    return {
      task: null,
      missingList: false,
      invalidId: false,
      titleClamped: false,
      notesClamped: false,
    };
  }

  const trimmedTitle = raw.title.trim();
  const titleClamped = enforceLengthLimits && trimmedTitle.length > MAX_TASK_TITLE_LENGTH;
  const title = titleClamped
    ? trimmedTitle.slice(0, MAX_TASK_TITLE_LENGTH).trimEnd()
    : trimmedTitle;

  const notesClamped = enforceLengthLimits && raw.notes.length > MAX_TASK_NOTES_LENGTH;
  const notes = notesClamped ? raw.notes.slice(0, MAX_TASK_NOTES_LENGTH) : raw.notes;

  return {
    task: {
      id: raw.id,
      listId: raw.listId,
      parentId,
      title,
      notes,
      dueDate,
      isCompleted: raw.isCompleted,
      isStarred: raw.isStarred,
      position: raw.position,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      completedAt: raw.isCompleted ? (completedAt ?? raw.updatedAt) : null,
    },
    missingList: false,
    invalidId: false,
    titleClamped,
    notesClamped,
  };
}

/**
 * True when `raw` looks like a workspace written by a newer app version
 * (numeric `schemaVersion` greater than the one this build supports).
 * Such payloads must never be overwritten by this build.
 */
export function isNewerSchemaVersion(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    typeof raw.schemaVersion === "number" &&
    raw.schemaVersion > WORKSPACE_SCHEMA_VERSION
  );
}

/**
 * Validates an untrusted value as a `WorkspaceSnapshotV2` and collects explicit warnings
 * for every dropped, duplicated, promoted, reopened, or length-clamped entry.
 */
export function parseWorkspaceSnapshotV2WithDiagnostics(
  raw: unknown,
  options?: ParseWorkspaceDiagnosticsOptions,
): ParsedWorkspaceDiagnostics {
  const enforceLengthLimits = options?.enforceLengthLimits ?? false;

  if (!isRecord(raw)) {
    return { snapshot: null, warnings: [] };
  }

  if (
    raw.schemaVersion !== WORKSPACE_SCHEMA_VERSION ||
    !Array.isArray(raw.lists) ||
    !Array.isArray(raw.tasks)
  ) {
    return { snapshot: null, warnings: [] };
  }

  const warnings: string[] = [];
  const lists: TaskListEntity[] = [];
  const validListIds = new Set<string>();
  let droppedInvalidLists = 0;
  let droppedInvalidListIds = 0;
  let droppedDuplicateLists = 0;
  let clampedListTitles = 0;

  for (const item of raw.lists) {
    const parsed = parseTaskListEntity(item, enforceLengthLimits);
    if (!parsed.list) {
      if (parsed.invalidId) {
        droppedInvalidListIds += 1;
      } else {
        droppedInvalidLists += 1;
      }
      continue;
    }
    if (validListIds.has(parsed.list.id)) {
      droppedDuplicateLists += 1;
      continue;
    }
    validListIds.add(parsed.list.id);
    lists.push(parsed.list);
    if (parsed.titleClamped) {
      clampedListTitles += 1;
    }
  }

  if (droppedInvalidListIds > 0) {
    warnings.push(
      `Dropped ${droppedInvalidListIds} ${pluralize(droppedInvalidListIds, "list")} with invalid ID (whitespace, control characters, or exceeds ${MAX_ENTITY_ID_LENGTH} characters).`,
    );
  }
  if (droppedInvalidLists > 0) {
    warnings.push(
      `Dropped ${droppedInvalidLists} invalid ${pluralize(droppedInvalidLists, "list")}.`,
    );
  }
  if (droppedDuplicateLists > 0) {
    warnings.push(
      `Dropped ${droppedDuplicateLists} duplicate ${pluralize(droppedDuplicateLists, "list")}.`,
    );
  }
  if (clampedListTitles > 0) {
    warnings.push(
      `Truncated ${clampedListTitles} list ${pluralize(clampedListTitles, "title")} to ${MAX_LIST_TITLE_LENGTH} characters.`,
    );
  }

  if (lists.length === 0) {
    return { snapshot: null, warnings };
  }

  const parsedTasks: TaskEntity[] = [];
  const taskById = new Map<string, TaskEntity>();
  let droppedInvalidTasks = 0;
  let droppedInvalidTaskIds = 0;
  let droppedMissingListTasks = 0;
  let droppedDuplicateTasks = 0;
  let clampedTaskTitles = 0;
  let clampedTaskNotes = 0;

  for (const item of raw.tasks) {
    const parsed = parseTaskEntity(item, validListIds, enforceLengthLimits);
    if (!parsed.task) {
      if (parsed.invalidId) {
        droppedInvalidTaskIds += 1;
      } else if (parsed.missingList) {
        droppedMissingListTasks += 1;
      } else {
        droppedInvalidTasks += 1;
      }
      continue;
    }
    if (taskById.has(parsed.task.id)) {
      droppedDuplicateTasks += 1;
      continue;
    }
    taskById.set(parsed.task.id, parsed.task);
    parsedTasks.push(parsed.task);
    if (parsed.titleClamped) {
      clampedTaskTitles += 1;
    }
    if (parsed.notesClamped) {
      clampedTaskNotes += 1;
    }
  }

  if (droppedInvalidTaskIds > 0) {
    warnings.push(
      `Dropped ${droppedInvalidTaskIds} ${pluralize(droppedInvalidTaskIds, "task")} with invalid ID (whitespace, control characters, or exceeds ${MAX_ENTITY_ID_LENGTH} characters).`,
    );
  }
  if (droppedInvalidTasks > 0) {
    warnings.push(
      `Dropped ${droppedInvalidTasks} invalid ${pluralize(droppedInvalidTasks, "task")}.`,
    );
  }
  if (droppedMissingListTasks > 0) {
    warnings.push(
      `Dropped ${droppedMissingListTasks} ${pluralize(droppedMissingListTasks, "task")} referencing a missing or invalid list.`,
    );
  }
  if (droppedDuplicateTasks > 0) {
    warnings.push(
      `Dropped ${droppedDuplicateTasks} duplicate ${pluralize(droppedDuplicateTasks, "task")}.`,
    );
  }
  if (clampedTaskTitles > 0) {
    warnings.push(
      `Truncated ${clampedTaskTitles} task ${pluralize(clampedTaskTitles, "title")} to ${MAX_TASK_TITLE_LENGTH} characters.`,
    );
  }
  if (clampedTaskNotes > 0) {
    warnings.push(
      `Truncated ${clampedTaskNotes} task ${pluralize(clampedTaskNotes, "note")} to ${MAX_TASK_NOTES_LENGTH} characters.`,
    );
  }

  // Enforce 1-level subtask invariant: parent must exist, be in the same list,
  // not be the task itself, and itself be a root task.
  const validParentIds = new Set<string>();
  for (const task of parsedTasks) {
    if (task.parentId === null) {
      validParentIds.add(task.id);
    }
  }

  let promotedSubtasks = 0;
  const enforcedTasks = parsedTasks.map((task) => {
    if (task.parentId === null) {
      return task;
    }

    const parent = taskById.get(task.parentId);
    const isValidParent =
      parent !== undefined &&
      parent.id !== task.id &&
      parent.listId === task.listId &&
      validParentIds.has(parent.id);

    if (isValidParent) {
      return task;
    }
    promotedSubtasks += 1;
    return { ...task, parentId: null };
  });

  if (promotedSubtasks > 0) {
    warnings.push(
      `Promoted ${promotedSubtasks} ${pluralize(promotedSubtasks, "subtask")} to top-level tasks due to missing or invalid parents.`,
    );
  }

  // An active subtask under a completed parent would be invisible in the UI yet
  // still counted by badges: reopen the parent rather than hide open work.
  const parentIdsToReopen = new Set<string>();
  for (const task of enforcedTasks) {
    if (task.parentId !== null && !task.isCompleted) {
      parentIdsToReopen.add(task.parentId);
    }
  }
  let reopenedParents = 0;
  const consistentTasks =
    parentIdsToReopen.size === 0
      ? enforcedTasks
      : enforcedTasks.map((task) => {
          if (parentIdsToReopen.has(task.id) && task.isCompleted) {
            reopenedParents += 1;
            return { ...task, isCompleted: false, completedAt: null };
          }
          return task;
        });

  if (reopenedParents > 0) {
    warnings.push(
      `Reopened ${reopenedParents} completed parent ${pluralize(reopenedParents, "task")} that had active subtasks.`,
    );
  }

  const normalizedTasks = normalizeTaskPositions(consistentTasks);

  let updatedAt: number;
  if (isSafeNonNegativeInteger(raw.updatedAt)) {
    updatedAt = raw.updatedAt;
  } else {
    updatedAt = lists.reduce((max, list) => Math.max(max, list.updatedAt), 0);
  }

  return {
    snapshot: {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      lists,
      tasks: normalizedTasks,
      updatedAt,
    },
    warnings,
  };
}

/**
 * Strictly validates an untrusted value as a `WorkspaceSnapshotV2`.
 * Enforces 1-level subtask invariants, deduplicates IDs, and normalizes positions.
 * Preserves grandfathered strings stored before length limits existed.
 */
export function parseWorkspaceSnapshotV2(raw: unknown): WorkspaceSnapshotV2 | null {
  return parseWorkspaceSnapshotV2WithDiagnostics(raw, { enforceLengthLimits: false }).snapshot;
}

/**
 * Fallback half of the load flow, for callers that already tried (and failed) to parse the v2
 * payload: initializes a fresh workspace, emitting a warning when an invalid v2 payload existed.
 */
export function recoverWorkspace(
  input: { readonly hasInvalidV2: boolean },
  options?: WorkspaceFactoryOptions,
): ResolvedWorkspace {
  if (input.hasInvalidV2) {
    return {
      snapshot: createEmptyWorkspace(options),
      source: "fresh",
      warning:
        "Stored workspace data was corrupted and could not be recovered. Initialized a fresh workspace.",
    };
  }

  return {
    snapshot: createEmptyWorkspace(options),
    source: "fresh",
  };
}

/**
 * Resolves a workspace snapshot from a raw v2 payload, falling back to a fresh workspace.
 */
export function parseOrRecoverWorkspace(
  input: { readonly v2Raw?: unknown },
  options?: WorkspaceFactoryOptions,
): ResolvedWorkspace {
  const hasV2 = input.v2Raw !== undefined;

  if (hasV2) {
    const parsedV2 = parseWorkspaceSnapshotV2(input.v2Raw);
    if (parsedV2) {
      return { snapshot: parsedV2, source: "v2" };
    }
  }

  return recoverWorkspace({ hasInvalidV2: hasV2 }, options);
}
