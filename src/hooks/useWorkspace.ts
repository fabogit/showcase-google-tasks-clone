import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2, WorkspaceState } from "../domain/types";
import {
  areWorkspacesEquivalent,
  mergeWorkspaces,
  type MergeNotice,
} from "../domain/workspaceMerge";
import {
  createInitialWorkspaceState,
  workspaceReducer,
  type WorkspaceAction,
} from "../domain/workspaceReducer";
import { LocalStorageTaskRepository } from "../storage/LocalStorageTaskRepository";
import {
  StorageError,
  type PersistenceStatus,
  type TaskRepository,
} from "../storage/TaskRepository";

export interface UseWorkspaceResult {
  readonly state: WorkspaceState;
  readonly dispatch: React.Dispatch<WorkspaceAction>;
  readonly isHydrating: boolean;
  readonly storageWarning: string | null;
  /** `disabled`: changes live only in this session and `save()` is never called. */
  readonly persistence: PersistenceStatus;
  /** Monotonic counter incremented whenever a load, merge, save rebase, or reset settles. */
  readonly persistVersion: number;
  /** Text of the editor draft discarded by a remote deletion, offered for copying. */
  readonly recoverableDraft: string | null;
  readonly dismissStorageWarning: () => void;
  /**
   * Replaces the stored workspace with a fresh empty snapshot (serialized on the save queue).
   * Resolves to `true` only when the reset write succeeded; returns `false` on guard block,
   * cancellation, or storage error (leaving existing data untouched).
   */
  readonly resetWorkspace: () => Promise<boolean>;
  /**
   * Call before applying an update from the details editor. Returns `true` when the task
   * was deleted in another tab: the update must then be dropped, and a warning carrying
   * the discarded title/notes is shown instead of losing them silently.
   */
  readonly rejectEditOfRemotelyDeletedTask: (taskId: string, patch: DraftPatch) => boolean;
}

interface DiscardedDraft {
  readonly message: string;
  /** Copyable text (title, blank line, notes); empty when only notes were cleared. */
  readonly text: string;
}

/** The editor draft fields that can be lost (a subset of `TaskUpdatePatch`). */
export interface DraftPatch {
  readonly title?: string;
  readonly notes?: string;
}

/** Delays before each retry of a failed `load()` (3 attempts in total: 1 initial + 2 retries). */
const LOAD_RETRY_DELAYS_MS: readonly number[] = [250, 500];

const LOAD_FAILED_WARNING =
  "Failed to load saved tasks. Your stored data is left untouched, and changes in this session will not be saved.";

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

const MERGE_FALLBACK_WARNING =
  "Changes from another tab could not be merged with yours: the other tab's version was loaded and your most recent unsaved changes were dropped.";

function formatStorageSaveError(error: unknown): string {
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

interface FailedSaveKey {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly persistedSnapshot: WorkspaceSnapshotV2 | null;
}

interface WorkspaceSyncState {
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

type WorkspaceSyncAction =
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

interface DeferredRemoteEvent {
  readonly remote: WorkspaceSnapshotV2;
  readonly base: WorkspaceSnapshotV2;
}

interface PersistSession {
  cancelled: boolean;
  isSaving: boolean;
  saveStarted: boolean;
  preSaveRemoteCount: number;
  pendingResetCount: number;
  lastSavedUpdatedAt: number;
  deferredEvents: DeferredRemoteEvent[];
}

const EMPTY_DELETED_TASKS: ReadonlyMap<string, string> = new Map();
const EMPTY_DISCARDED_DRAFTS: readonly DiscardedDraft[] = [];

function createInitialWorkspaceSyncState(): WorkspaceSyncState {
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
function workspaceSyncReducer(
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

interface PersistTarget {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly persistedSnapshot: WorkspaceSnapshotV2 | null;
  readonly persistence: PersistenceStatus;
  readonly failedSave: FailedSaveKey | null;
  readonly remoteEpoch: number;
}

interface ExecutePersistLatestParams {
  readonly repository: TaskRepository;
  readonly session: PersistSession;
  readonly expectedPreSaveRemoteCount: number;
  readonly getTarget: () => PersistTarget;
  readonly getPersistence: () => PersistenceStatus;
  readonly disablePersistence: () => void;
  readonly dispatchSync: React.Dispatch<WorkspaceSyncAction>;
}

function drainDeferredEvents(
  session: PersistSession,
  dispatchSync: React.Dispatch<WorkspaceSyncAction>,
): void {
  if (session.cancelled) {
    session.deferredEvents.length = 0;
    return;
  }
  if (session.deferredEvents.length > 0) {
    const pending = session.deferredEvents.splice(0);
    for (const event of pending) {
      if (session.cancelled) {
        break;
      }
      dispatchSync({
        type: "SYNC_MERGE_REMOTE",
        remote: event.remote,
        base: event.base,
      });
    }
  }
}

/**
 * Runs a single queued save and drains any deferred remote events on exit.
 * Kept outside `useWorkspace` because React Compiler does not analyze `try`/`finally` without `catch`.
 */
async function executePersistLatest({
  repository,
  session,
  expectedPreSaveRemoteCount,
  getTarget,
  getPersistence,
  disablePersistence,
  dispatchSync,
}: ExecutePersistLatestParams): Promise<void> {
  try {
    const target = getTarget();
    const sent = target.snapshot;
    if (session.cancelled || session.pendingResetCount > 0) {
      return;
    }
    if (session.preSaveRemoteCount !== expectedPreSaveRemoteCount) {
      dispatchSync({ type: "SYNC_BUMP_SAVE_TICK" });
      return;
    }
    if (
      getPersistence() === "disabled" ||
      target.persistence === "disabled" ||
      sent === target.persistedSnapshot ||
      (target.failedSave !== null &&
        target.failedSave.snapshot === sent &&
        target.failedSave.persistedSnapshot === target.persistedSnapshot)
    ) {
      return;
    }

    const saveRemoteEpoch = target.remoteEpoch;
    session.saveStarted = true;
    try {
      const result = await repository.save(sent);
      if (session.cancelled) {
        return;
      }
      session.lastSavedUpdatedAt = Math.max(session.lastSavedUpdatedAt, result.snapshot.updatedAt);
      session.isSaving = false;
      session.saveStarted = false;
      dispatchSync({
        type: "SYNC_REBASE_SAVED",
        sent,
        saved: result.snapshot,
        notices: result.notices,
        merged: result.merged ?? false,
        saveRemoteEpoch,
      });
    } catch (error) {
      if (session.cancelled) {
        return;
      }
      session.isSaving = false;
      session.saveStarted = false;
      const shouldDisablePersistence =
        error instanceof StorageError && error.code === "UNSUPPORTED_SCHEMA";
      if (shouldDisablePersistence) {
        disablePersistence();
      }
      dispatchSync({
        type: "SYNC_SAVE_FAILED",
        sent,
        warning: formatStorageSaveError(error),
        disablePersistence: shouldDisablePersistence,
      });
    }
  } finally {
    session.isSaving = false;
    session.saveStarted = false;
    drainDeferredEvents(session, dispatchSync);
  }
}

interface ExecuteResetWorkspaceParams {
  readonly repository: TaskRepository;
  readonly session: PersistSession;
  readonly getIsHydrating: () => boolean;
  readonly getTarget: () => PersistTarget;
  readonly getPersistence: () => PersistenceStatus;
  readonly disablePersistence: () => void;
  readonly dispatchSync: React.Dispatch<WorkspaceSyncAction>;
}

/**
 * Runs a queued workspace reset and drains deferred remote events on exit.
 * Kept outside `useWorkspace` because React Compiler does not analyze `try`/`finally` without `catch`.
 */
async function executeResetWorkspace({
  repository,
  session,
  getIsHydrating,
  getTarget,
  getPersistence,
  disablePersistence,
  dispatchSync,
}: ExecuteResetWorkspaceParams): Promise<boolean> {
  try {
    const target = getTarget();
    if (
      session.cancelled ||
      getIsHydrating() ||
      getPersistence() === "disabled" ||
      target.persistence === "disabled"
    ) {
      return false;
    }

    const prevUpdatedAt = Math.max(
      target.snapshot.updatedAt,
      target.persistedSnapshot?.updatedAt ?? 0,
      session.lastSavedUpdatedAt,
    );
    const fresh = createEmptyWorkspace({
      now: () => Math.max(Date.now(), prevUpdatedAt + 1),
    });

    session.isSaving = true;
    session.saveStarted = true;
    try {
      const result = await repository.save(fresh);
      if (session.cancelled) {
        return false;
      }
      session.lastSavedUpdatedAt = Math.max(session.lastSavedUpdatedAt, result.snapshot.updatedAt);
      session.isSaving = false;
      session.saveStarted = false;
      dispatchSync({
        type: "SYNC_RESET_SUCCEEDED",
        snapshot: result.snapshot,
        notices: result.notices,
      });
      return true;
    } catch (error) {
      if (session.cancelled) {
        return false;
      }
      session.isSaving = false;
      session.saveStarted = false;
      const shouldDisablePersistence =
        error instanceof StorageError && error.code === "UNSUPPORTED_SCHEMA";
      if (shouldDisablePersistence) {
        disablePersistence();
      }
      dispatchSync({
        type: "SYNC_SAVE_FAILED",
        sent: target.snapshot,
        warning: formatStorageSaveError(error),
        disablePersistence: shouldDisablePersistence,
      });
      return false;
    }
  } finally {
    session.isSaving = false;
    session.saveStarted = false;
    session.pendingResetCount = Math.max(0, session.pendingResetCount - 1);
    drainDeferredEvents(session, dispatchSync);
  }
}

/**
 * Coordinates the pure workspace reducer with an asynchronous `TaskRepository`.
 * Hydrates initial data, subscribes to cross-tab updates, and persists local changes.
 */
export function useWorkspace(repository?: TaskRepository): UseWorkspaceResult {
  const activeRepository = useMemo(
    () => repository ?? new LocalStorageTaskRepository(),
    [repository],
  );

  const [syncState, dispatchSync] = useReducer(
    workspaceSyncReducer,
    undefined,
    createInitialWorkspaceSyncState,
  );
  const [hydratedRepository, setHydratedRepository] = useState<TaskRepository | null>(null);

  const isHydrating = hydratedRepository !== activeRepository;
  const isHydratingRef = useRef<boolean>(isHydrating);
  const persistenceRef = useRef<PersistenceStatus>(syncState.persistence);
  // Saves run one at a time: a second save started while one is pending would not know what the
  // first one merged in and could write the other tab's changes away.
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const activeSessionRef = useRef<PersistSession | null>(null);
  const remotelyDeletedTasksRef = useRef<ReadonlyMap<string, string>>(
    syncState.remotelyDeletedTasks,
  );
  // Latest committed snapshot/persistence read by `persistLatest` when its queued microtask begins,
  // so a synchronous follow-up (e.g. a remote event in the same turn) is coalesced into one save.
  // Never used for merging: all merges and rebases run inside `workspaceSyncReducer`.
  const latestPersistTargetRef = useRef({
    snapshot: syncState.workspace.snapshot,
    persistedSnapshot: syncState.persistedSnapshot,
    persistence: syncState.persistence,
    failedSave: syncState.failedSave,
    remoteEpoch: syncState.remoteEpoch,
  });

  useLayoutEffect(() => {
    isHydratingRef.current = isHydrating;
    persistenceRef.current = syncState.persistence;
    remotelyDeletedTasksRef.current = syncState.remotelyDeletedTasks;
    latestPersistTargetRef.current = {
      snapshot: syncState.workspace.snapshot,
      persistedSnapshot: syncState.persistedSnapshot,
      persistence: syncState.persistence,
      failedSave: syncState.failedSave,
      remoteEpoch: syncState.remoteEpoch,
    };
  }, [
    isHydrating,
    syncState.failedSave,
    syncState.persistedSnapshot,
    syncState.persistence,
    syncState.remoteEpoch,
    syncState.remotelyDeletedTasks,
    syncState.workspace.snapshot,
  ]);

  useEffect(() => {
    const session: PersistSession = {
      cancelled: false,
      isSaving: false,
      saveStarted: false,
      preSaveRemoteCount: 0,
      pendingResetCount: 0,
      lastSavedUpdatedAt: 0,
      deferredEvents: [],
    };
    activeSessionRef.current = session;
    saveQueueRef.current = Promise.resolve();
    return () => {
      session.cancelled = true;
      session.deferredEvents.length = 0;
    };
  }, [activeRepository]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const attemptLoad = (retryIndex: number) => {
      activeRepository
        .load()
        .then((result) => {
          if (cancelled) {
            return;
          }
          const nextPersistence = result.persistence ?? "enabled";
          persistenceRef.current = nextPersistence;
          dispatchSync({
            type: "SYNC_LOAD_SUCCEEDED",
            snapshot: result.snapshot,
            persistence: nextPersistence,
            warning: result.warning ?? null,
          });
          setHydratedRepository(activeRepository);
        })
        .catch(() => {
          if (cancelled) {
            return;
          }
          if (retryIndex < LOAD_RETRY_DELAYS_MS.length) {
            retryTimer = setTimeout(
              () => attemptLoad(retryIndex + 1),
              LOAD_RETRY_DELAYS_MS[retryIndex],
            );
            return;
          }
          // Saving the random initial workspace now would overwrite data we
          // merely failed to read: run session-only instead.
          persistenceRef.current = "disabled";
          dispatchSync({
            type: "SYNC_LOAD_FAILED",
            snapshot: createEmptyWorkspace(),
            warning: LOAD_FAILED_WARNING,
          });
          setHydratedRepository(activeRepository);
        });
    };

    attemptLoad(0);

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [activeRepository]);

  const persistLatest = useCallback(
    (session: PersistSession, expectedPreSaveRemoteCount: number) =>
      executePersistLatest({
        repository: activeRepository,
        session,
        expectedPreSaveRemoteCount,
        getTarget: () => latestPersistTargetRef.current,
        getPersistence: () => persistenceRef.current,
        disablePersistence: () => {
          persistenceRef.current = "disabled";
        },
        dispatchSync,
      }),
    [activeRepository],
  );

  const { snapshot } = syncState.workspace;
  const { persistedSnapshot, persistence, failedSave, saveTick } = syncState;

  useEffect(() => {
    if (isHydrating || persistence === "disabled") {
      return;
    }
    if (snapshot === persistedSnapshot) {
      return;
    }
    if (
      failedSave !== null &&
      failedSave.snapshot === snapshot &&
      failedSave.persistedSnapshot === persistedSnapshot
    ) {
      return;
    }
    const session = activeSessionRef.current;
    if (!session || session.cancelled || session.isSaving || session.pendingResetCount > 0) {
      return;
    }
    session.isSaving = true;
    session.saveStarted = false;
    const expectedPreSaveRemoteCount = session.preSaveRemoteCount;
    saveQueueRef.current = saveQueueRef.current.then(() =>
      persistLatest(session, expectedPreSaveRemoteCount),
    );
  }, [failedSave, isHydrating, persistedSnapshot, persistence, persistLatest, saveTick, snapshot]);

  useEffect(() => {
    return activeRepository.subscribe((remote, base) => {
      const session = activeSessionRef.current;
      if (session && !session.cancelled && (session.isSaving || session.pendingResetCount > 0)) {
        const persisted = latestPersistTargetRef.current.persistedSnapshot;
        const misalignedBase = persisted !== null && !areWorkspacesEquivalent(base, persisted);
        if (session.deferredEvents.length > 0 || misalignedBase) {
          session.deferredEvents.push({ remote, base });
          return;
        }
        if (!session.saveStarted) {
          session.preSaveRemoteCount += 1;
        }
      }
      dispatchSync({ type: "SYNC_MERGE_REMOTE", remote, base });
    });
  }, [activeRepository]);

  const dismissStorageWarning = useCallback(() => {
    dispatchSync({ type: "SYNC_DISMISS_WARNINGS" });
  }, []);

  const resetWorkspace = useCallback((): Promise<boolean> => {
    const session = activeSessionRef.current;
    if (
      isHydratingRef.current ||
      persistenceRef.current === "disabled" ||
      !session ||
      session.cancelled
    ) {
      return Promise.resolve(false);
    }

    session.pendingResetCount += 1;
    const resetPromise = saveQueueRef.current.then(() =>
      executeResetWorkspace({
        repository: activeRepository,
        session,
        getIsHydrating: () => isHydratingRef.current,
        getTarget: () => latestPersistTargetRef.current,
        getPersistence: () => persistenceRef.current,
        disablePersistence: () => {
          persistenceRef.current = "disabled";
        },
        dispatchSync,
      }),
    );
    saveQueueRef.current = resetPromise.then(() => undefined);
    return resetPromise;
  }, [activeRepository]);

  const rejectEditOfRemotelyDeletedTask = useCallback(
    (taskId: string, patch: DraftPatch): boolean => {
      const taskTitle = remotelyDeletedTasksRef.current.get(taskId);
      if (taskTitle === undefined) {
        return false;
      }
      if (patch.title !== undefined || patch.notes !== undefined) {
        dispatchSync({
          type: "SYNC_RECORD_DISCARDED_DRAFT",
          taskTitle,
          patch,
        });
      }
      return true;
    },
    [],
  );

  const { saveWarning, mergeNotices } = syncState;
  const discardedDrafts = isHydrating ? EMPTY_DISCARDED_DRAFTS : syncState.discardedDrafts;
  const storageWarning = useMemo(() => {
    const messages = [
      saveWarning,
      ...discardedDrafts.map((draft) => draft.message),
      ...mergeNotices,
    ].filter((message) => message !== null);
    return messages.length > 0 ? messages.join(" ") : null;
  }, [saveWarning, discardedDrafts, mergeNotices]);
  const recoverableDraft = useMemo(() => {
    const texts = discardedDrafts.map((draft) => draft.text).filter(Boolean);
    return texts.length > 0 ? texts.join("\n\n---\n\n") : null;
  }, [discardedDrafts]);

  const dispatch: React.Dispatch<WorkspaceAction> = dispatchSync;

  return {
    state: syncState.workspace,
    dispatch,
    isHydrating,
    storageWarning,
    persistence,
    persistVersion: syncState.persistVersion,
    recoverableDraft,
    dismissStorageWarning,
    resetWorkspace,
    rejectEditOfRemotelyDeletedTask,
  };
}
