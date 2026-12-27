import { createEmptyWorkspace } from "./schema";
import type { WorkspaceSnapshotV2, WorkspaceState } from "./types";
import { areWorkspacesEquivalent, mergeWorkspaces, type MergeNotice } from "./workspaceMerge";
import {
  createInitialWorkspaceState,
  workspaceReducer,
  type WorkspaceAction,
} from "./workspaceReducer";
import { StorageError, type PersistenceStatus } from "../storage/TaskRepository";

export interface DiscardedDraft {
  readonly message: string;
  /** Copyable text (title, blank line, notes); empty when only notes were cleared. */
  readonly text: string;
}

/** The editor draft fields that can be lost (a subset of `TaskUpdatePatch`). */
export interface DraftPatch {
  readonly title?: string;
  readonly notes?: string;
}

export const LOAD_FAILED_WARNING =
  "Failed to load saved tasks. Your stored data is left untouched, and changes in this session will not be saved.";

const MERGE_FALLBACK_WARNING =
  "Changes from another tab could not be merged with yours: the other tab's version was loaded and your most recent unsaved changes were dropped.";

function formatDiscardedDraftWarning(taskTitle: string, patch: DraftPatch): string {
  const lost: string[] = [];
  if (patch.title !== undefined) {
    lost.push("title");
  }
  if (patch.notes !== undefined) {
    lost.push(patch.notes ? `notes, ${patch.notes.length} characters` : "notes cleared");
  }
  return `"${taskTitle}" was deleted in another tab: your unsaved changes (${lost.join("; ")}) were discarded.`;
}

function formatMergeNotice(notice: MergeNotice): string {
  switch (notice.kind) {
    case "tasks-moved": {
      const noun = notice.count === 1 ? "task" : "tasks";
      const verb = notice.count === 1 ? "was" : "were";
      // Two tabs that both started from an empty store each created a default list with the same
      // title: naming it twice would read as a task moved onto itself.
      const destination =
        notice.toListTitle === notice.fromListTitle
          ? `another list also named "${notice.toListTitle}"`
          : `"${notice.toListTitle}"`;
      return `${notice.count} ${noun} in "${notice.fromListTitle}", a list deleted in another tab, ${verb} moved to ${destination}.`;
    }
    case "list-kept":
      return `Two tabs deleted different lists at the same time: "${notice.listTitle}" was kept so the workspace is never empty.`;
  }
}

export function formatStorageSaveError(error: unknown): string {
  if (error instanceof StorageError) {
    switch (error.code) {
      case "UNSUPPORTED_SCHEMA":
        return "Saved data was written by a newer version of the app. It is left untouched and changes in this session will not be saved.";
      case "MERGE_FAILED":
        return "Could not merge changes made in another tab. Recent changes were not saved yet and will be retried on the next change.";
      case "QUOTA_EXCEEDED":
        return "Storage quota exceeded. Recent changes may not be saved locally.";
      case "ACCESS_DENIED":
        return "Local storage access is blocked. Changes exist only for this session.";
      case "SERIALIZATION_ERROR":
        return "Unable to serialize workspace changes for local storage.";
      case "UNKNOWN":
        return "Failed to save workspace changes to local storage.";
    }
  }
  return "Failed to save workspace changes to local storage.";
}

export interface FailedSaveKey {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly persistedSnapshot: WorkspaceSnapshotV2 | null;
}

export interface WorkspaceSyncState {
  readonly workspace: WorkspaceState;
  /** Last snapshot known to be in the store (loaded, saved, or received remotely). `null` before first load. */
  readonly persistedSnapshot: WorkspaceSnapshotV2 | null;
  readonly persistence: PersistenceStatus;
  /** Tasks (id -> title) removed by remote merges/adoptions, retained until restored, dismissed, or evicted. */
  readonly remotelyDeletedTasks: ReadonlyMap<string, string>;
  readonly saveWarning: string | null;
  readonly mergeNotices: readonly string[];
  /**
   * Drafts discarded by remote deletions. Kept apart from `saveWarning` so that a save error or
   * a "persistence disabled" notice never replaces them (and vice versa). Memory only.
   */
  readonly discardedDrafts: readonly DiscardedDraft[];
  /** Prevents infinite retry of the same `(snapshot, persistedSnapshot)` pair after a save failure. */
  readonly failedSave: FailedSaveKey | null;
  /** Incremented whenever a save settles so the save effect re-evaluates pending local edits. */
  readonly saveTick: number;
  /** Monotonically incremented whenever external state advances `persistedSnapshot` or reloads. */
  readonly remoteEpoch: number;
  /** Monotonically incremented whenever load, merge, save rebase, or reset settles. */
  readonly persistVersion: number;
}

export type WorkspaceSyncAction =
  | WorkspaceAction
  | {
      readonly type: "SYNC_LOAD_SUCCEEDED";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly persistence: PersistenceStatus;
      readonly warning: string | null;
    }
  | {
      readonly type: "SYNC_LOAD_FAILED";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly warning: string;
    }
  | {
      readonly type: "SYNC_MERGE_REMOTE";
      readonly remote: WorkspaceSnapshotV2;
      readonly base: WorkspaceSnapshotV2;
    }
  | {
      readonly type: "SYNC_REBASE_SAVED";
      readonly sent: WorkspaceSnapshotV2;
      readonly saved: WorkspaceSnapshotV2;
      readonly notices: readonly MergeNotice[];
      readonly merged: boolean;
      readonly saveRemoteEpoch: number;
    }
  | {
      readonly type: "SYNC_RESET_SUCCEEDED";
      readonly snapshot: WorkspaceSnapshotV2;
      readonly notices: readonly MergeNotice[];
    }
  | { readonly type: "SYNC_BUMP_SAVE_TICK" }
  | {
      readonly type: "SYNC_SAVE_FAILED";
      readonly sent: WorkspaceSnapshotV2;
      readonly warning: string;
      readonly disablePersistence: boolean;
    }
  | {
      readonly type: "SYNC_RECORD_DISCARDED_DRAFT";
      readonly taskTitle: string;
      readonly patch: DraftPatch;
    }
  | { readonly type: "SYNC_DISMISS_WARNINGS" };

export const EMPTY_DELETED_TASKS: ReadonlyMap<string, string> = new Map();
export const EMPTY_DISCARDED_DRAFTS: readonly DiscardedDraft[] = [];

export function createInitialWorkspaceSyncState(): WorkspaceSyncState {
  return {
    workspace: createInitialWorkspaceState(createEmptyWorkspace()),
    persistedSnapshot: null,
    persistence: "enabled",
    remotelyDeletedTasks: EMPTY_DELETED_TASKS,
    saveWarning: null,
    mergeNotices: [],
    discardedDrafts: EMPTY_DISCARDED_DRAFTS,
    failedSave: null,
    saveTick: 0,
    remoteEpoch: 0,
    persistVersion: 0,
  };
}

function recordDiscardedDraft(
  state: WorkspaceSyncState,
  taskTitle: string,
  patch: DraftPatch,
): WorkspaceSyncState {
  if (patch.title === undefined && patch.notes === undefined) {
    return state;
  }
  const draft: DiscardedDraft = {
    message: formatDiscardedDraftWarning(taskTitle, patch),
    text: [patch.title, patch.notes].filter(Boolean).join("\n\n"),
  };
  return {
    ...state,
    discardedDrafts: [...state.discardedDrafts, draft],
  };
}

const MAX_REMOTELY_DELETED_TASKS = 200;

export function updateRemotelyDeletedTasks(
  previous: ReadonlyMap<string, string>,
  from: WorkspaceSnapshotV2,
  next: WorkspaceSnapshotV2,
  maxEntries = MAX_REMOTELY_DELETED_TASKS,
): ReadonlyMap<string, string> {
  const cap = Math.max(0, maxEntries);
  const nextIds = new Set(next.tasks.map((task) => task.id));

  let hasRestored = false;
  for (const id of previous.keys()) {
    if (nextIds.has(id)) {
      hasRestored = true;
      break;
    }
  }

  let hasAdded = false;
  for (const task of from.tasks) {
    if (!nextIds.has(task.id) && previous.get(task.id) !== task.title) {
      hasAdded = true;
      break;
    }
  }

  if (!hasRestored && !hasAdded && previous.size <= cap) {
    return previous;
  }

  const updated = new Map<string, string>();
  // Remove restored IDs before applying the cap so valid entries are not evicted needlessly.
  for (const [id, title] of previous) {
    if (!nextIds.has(id)) {
      updated.set(id, title);
    }
  }
  for (const task of from.tasks) {
    if (!nextIds.has(task.id) && updated.get(task.id) !== task.title) {
      updated.delete(task.id);
      updated.set(task.id, task.title);
    }
  }
  while (updated.size > cap) {
    const oldestKey = updated.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    updated.delete(oldestKey);
  }

  return updated.size > 0 ? updated : EMPTY_DELETED_TASKS;
}

function appendMergeNotices(
  existing: readonly string[],
  notices: readonly MergeNotice[],
): readonly string[] {
  return notices.length > 0 ? [...existing, ...notices.map(formatMergeNotice)] : existing;
}

/**
 * Pure reducer coordinating local workspace actions with cross-tab merges and
 * asynchronous save rebases so merges always run against the latest queued state.
 */
export function workspaceSyncReducer(
  state: WorkspaceSyncState,
  action: WorkspaceSyncAction,
): WorkspaceSyncState {
  switch (action.type) {
    case "SYNC_LOAD_SUCCEEDED":
      return {
        ...state,
        workspace: createInitialWorkspaceState(action.snapshot),
        persistedSnapshot: action.snapshot,
        persistence: action.persistence,
        remotelyDeletedTasks: EMPTY_DELETED_TASKS,
        saveWarning: action.warning,
        mergeNotices: [],
        discardedDrafts: EMPTY_DISCARDED_DRAFTS,
        failedSave: null,
        remoteEpoch: state.remoteEpoch + 1,
        persistVersion: state.persistVersion + 1,
      };

    case "SYNC_LOAD_FAILED":
      return {
        ...state,
        workspace: createInitialWorkspaceState(action.snapshot),
        persistedSnapshot: null,
        persistence: "disabled",
        remotelyDeletedTasks: EMPTY_DELETED_TASKS,
        saveWarning: action.warning,
        mergeNotices: [],
        discardedDrafts: EMPTY_DISCARDED_DRAFTS,
        failedSave: null,
        remoteEpoch: state.remoteEpoch + 1,
        persistVersion: state.persistVersion + 1,
      };

    case "SYNC_MERGE_REMOTE": {
      const local = state.workspace.snapshot;
      if (state.persistence === "disabled") {
        // A session that must not write does not merge either: it only mirrors the store.
        return {
          ...state,
          workspace: createInitialWorkspaceState(action.remote),
          persistedSnapshot: action.remote,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            local,
            action.remote,
          ),
          failedSave: null,
          remoteEpoch: state.remoteEpoch + 1,
          persistVersion: state.persistVersion + 1,
        };
      }

      try {
        const merged = mergeWorkspaces(action.base, local, action.remote);
        if (merged.snapshot === local) {
          // The shown state already absorbs the remote change (e.g. a deletion wins over its
          // edit), so the screen does not change. The store and the undo step still do:
          // - the store now holds `remote`, which is what this tab last read, so the shown state
          //   is no longer the persisted one and must be written, or the tabs would stay apart;
          // - the single undo step restores a snapshot that does not descend from `remote`:
          //   saving it would take the repository's fast path (nothing changed in the store since
          //   it was read) and overwrite the remote change without merging. Clearing it is the
          //   same rule as for any remote change that alters the shown state.
          // `persistedSnapshot` is null before the first load, when there is nothing to do yet.
          if (
            state.persistedSnapshot !== null &&
            !areWorkspacesEquivalent(action.remote, action.base)
          ) {
            return {
              ...state,
              workspace:
                state.workspace.undoEntry === null
                  ? state.workspace
                  : createInitialWorkspaceState(local),
              persistedSnapshot: action.remote,
              remotelyDeletedTasks: updateRemotelyDeletedTasks(
                state.remotelyDeletedTasks,
                local,
                local,
              ),
              mergeNotices: appendMergeNotices(state.mergeNotices, merged.notices),
              failedSave: null,
              saveTick: state.saveTick + 1,
              remoteEpoch: state.remoteEpoch + 1,
              persistVersion: state.persistVersion + 1,
            };
          }
          return state;
        }

        // `merged.snapshot === action.remote` is the common case (nothing unsaved here): adopt it,
        // write nothing (`snapshot === persistedSnapshot`). Otherwise it holds changes the store
        // lacks, and the save effect writes it.
        return {
          ...state,
          workspace: createInitialWorkspaceState(merged.snapshot),
          persistedSnapshot: action.remote,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            local,
            merged.snapshot,
          ),
          mergeNotices: appendMergeNotices(state.mergeNotices, merged.notices),
          failedSave: null,
          remoteEpoch: state.remoteEpoch + 1,
          persistVersion: state.persistVersion + 1,
        };
      } catch {
        return {
          ...state,
          workspace: createInitialWorkspaceState(action.remote),
          persistedSnapshot: action.remote,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            local,
            action.remote,
          ),
          saveWarning: MERGE_FALLBACK_WARNING,
          failedSave: null,
          remoteEpoch: state.remoteEpoch + 1,
          persistVersion: state.persistVersion + 1,
        };
      }
    }

    case "SYNC_REBASE_SAVED": {
      if (action.saveRemoteEpoch !== state.remoteEpoch) {
        return {
          ...state,
          saveTick: state.saveTick + 1,
        };
      }

      if (action.saved === action.sent) {
        const shouldClearUndo =
          (action.merged || action.notices.length > 0) && state.workspace.undoEntry !== null;
        return {
          ...state,
          workspace: shouldClearUndo
            ? createInitialWorkspaceState(state.workspace.snapshot)
            : state.workspace,
          persistedSnapshot: action.saved,
          mergeNotices: appendMergeNotices(state.mergeNotices, action.notices),
          failedSave: null,
          saveTick: state.saveTick + 1,
          persistVersion: state.persistVersion + 1,
        };
      }

      const current = state.workspace.snapshot;
      if (current === action.sent) {
        return {
          ...state,
          workspace: createInitialWorkspaceState(action.saved),
          persistedSnapshot: action.saved,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            action.sent,
            action.saved,
          ),
          mergeNotices: appendMergeNotices(state.mergeNotices, action.notices),
          failedSave: null,
          saveTick: state.saveTick + 1,
          persistVersion: state.persistVersion + 1,
        };
      }

      // Another tab's changes were merged in while this tab changed concurrently: replay the
      // later local edits on top of the saved snapshot inside the reducer.
      try {
        const rebased = mergeWorkspaces(action.sent, current, action.saved);
        return {
          ...state,
          workspace: createInitialWorkspaceState(rebased.snapshot),
          persistedSnapshot: action.saved,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            current,
            rebased.snapshot,
          ),
          mergeNotices: appendMergeNotices(state.mergeNotices, [
            ...action.notices,
            ...rebased.notices,
          ]),
          failedSave: null,
          saveTick: state.saveTick + 1,
          persistVersion: state.persistVersion + 1,
        };
      } catch {
        return {
          ...state,
          workspace: createInitialWorkspaceState(action.saved),
          persistedSnapshot: action.saved,
          remotelyDeletedTasks: updateRemotelyDeletedTasks(
            state.remotelyDeletedTasks,
            current,
            action.saved,
          ),
          mergeNotices: appendMergeNotices(state.mergeNotices, action.notices),
          saveWarning: MERGE_FALLBACK_WARNING,
          failedSave: null,
          saveTick: state.saveTick + 1,
          persistVersion: state.persistVersion + 1,
        };
      }
    }

    case "SYNC_RESET_SUCCEEDED":
      return {
        ...state,
        workspace: createInitialWorkspaceState(action.snapshot),
        persistedSnapshot: action.snapshot,
        remotelyDeletedTasks: EMPTY_DELETED_TASKS,
        saveWarning: null,
        mergeNotices: appendMergeNotices([], action.notices),
        discardedDrafts: EMPTY_DISCARDED_DRAFTS,
        failedSave: null,
        saveTick: state.saveTick + 1,
        remoteEpoch: state.remoteEpoch + 1,
        persistVersion: state.persistVersion + 1,
      };

    case "SYNC_BUMP_SAVE_TICK":
      return {
        ...state,
        saveTick: state.saveTick + 1,
      };

    case "SYNC_SAVE_FAILED":
      return {
        ...state,
        persistence: action.disablePersistence ? "disabled" : state.persistence,
        saveWarning: action.warning,
        failedSave: {
          snapshot: action.sent,
          persistedSnapshot: state.persistedSnapshot,
        },
        saveTick: state.saveTick + 1,
      };

    case "SYNC_RECORD_DISCARDED_DRAFT":
      return recordDiscardedDraft(state, action.taskTitle, action.patch);

    case "SYNC_DISMISS_WARNINGS":
      return {
        ...state,
        remotelyDeletedTasks: EMPTY_DELETED_TASKS,
        saveWarning: null,
        mergeNotices: [],
        discardedDrafts: EMPTY_DISCARDED_DRAFTS,
      };

    case "REPLACE_WORKSPACE": {
      const nextWorkspace = workspaceReducer(state.workspace, action);
      if (nextWorkspace === state.workspace) {
        return state;
      }
      // Clear remotelyDeletedTasks so tasks restored by an imported backup are editable
      // instead of being falsely rejected as deleted in another tab.
      return {
        ...state,
        workspace: nextWorkspace,
        remotelyDeletedTasks: EMPTY_DELETED_TASKS,
      };
    }

    case "UPDATE_TASK": {
      const deletedTitle = state.remotelyDeletedTasks.get(action.taskId);
      if (deletedTitle !== undefined) {
        return recordDiscardedDraft(state, deletedTitle, action.patch);
      }
      const nextWorkspace = workspaceReducer(state.workspace, action);
      return nextWorkspace === state.workspace ? state : { ...state, workspace: nextWorkspace };
    }

    default: {
      const nextWorkspace = workspaceReducer(state.workspace, action);
      return nextWorkspace === state.workspace ? state : { ...state, workspace: nextWorkspace };
    }
  }
}
