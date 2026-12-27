import type { Dispatch } from "react";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import { type FailedSaveKey, type WorkspaceSyncAction } from "../domain/workspaceSyncReducer";
import { StorageError, type PersistenceStatus, type TaskRepository } from "./TaskRepository";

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

export interface DeferredRemoteEvent {
  readonly remote: WorkspaceSnapshotV2;
  readonly base: WorkspaceSnapshotV2;
}

export interface PersistSession {
  cancelled: boolean;
  isSaving: boolean;
  saveStarted: boolean;
  preSaveRemoteCount: number;
  pendingResetCount: number;
  lastSavedUpdatedAt: number;
  deferredEvents: DeferredRemoteEvent[];
}

export interface PersistTarget {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly persistedSnapshot: WorkspaceSnapshotV2 | null;
  readonly persistence: PersistenceStatus;
  readonly failedSave: FailedSaveKey | null;
  readonly remoteEpoch: number;
}

export interface ExecutePersistLatestParams {
  readonly repository: TaskRepository;
  readonly session: PersistSession;
  readonly expectedPreSaveRemoteCount: number;
  readonly getTarget: () => PersistTarget;
  readonly getPersistence: () => PersistenceStatus;
  readonly disablePersistence: () => void;
  readonly dispatchSync: Dispatch<WorkspaceSyncAction>;
}

export interface ExecuteResetWorkspaceParams {
  readonly repository: TaskRepository;
  readonly session: PersistSession;
  readonly getIsHydrating: () => boolean;
  readonly getTarget: () => PersistTarget;
  readonly getPersistence: () => PersistenceStatus;
  readonly disablePersistence: () => void;
  readonly dispatchSync: Dispatch<WorkspaceSyncAction>;
}

export function createPersistSession(): PersistSession {
  return {
    cancelled: false,
    isSaving: false,
    saveStarted: false,
    preSaveRemoteCount: 0,
    pendingResetCount: 0,
    lastSavedUpdatedAt: 0,
    deferredEvents: [],
  };
}

function drainDeferredEvents(
  session: PersistSession,
  dispatchSync: Dispatch<WorkspaceSyncAction>,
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
export async function executePersistLatest({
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

/**
 * Runs a queued workspace reset and drains deferred remote events on exit.
 * Kept outside `useWorkspace` because React Compiler does not analyze `try`/`finally` without `catch`.
 */
export async function executeResetWorkspace({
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
