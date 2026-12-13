import type { ResolvedWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { MergeNotice } from "../domain/workspaceMerge";

export type { MergeNotice } from "../domain/workspaceMerge";

export type StorageErrorCode =
  | "QUOTA_EXCEEDED"
  | "ACCESS_DENIED"
  | "SERIALIZATION_ERROR"
  /** Another tab stored a workspace written by a newer app version: never overwritten. */
  | "UNSUPPORTED_SCHEMA"
  /** The stored data changed and could not be merged with this tab's: nothing was written. */
  | "MERGE_FAILED"
  | "UNKNOWN";

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  override readonly cause?: unknown;

  constructor(code: StorageErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    this.cause = cause;
  }
}

/**
 * `disabled` means the session must not call `save()`: doing so could overwrite
 * data we could not read or back up (newer schema, failed backup, failed load).
 */
export type PersistenceStatus = "enabled" | "disabled";

export interface LoadWorkspaceResult extends ResolvedWorkspace {
  /** Defaults to `enabled` when omitted. */
  readonly persistence?: PersistenceStatus;
}

export interface SaveResult {
  /**
   * What the store holds after the save. It is the SAME reference as the argument when nothing
   * had to be merged; otherwise the caller must adopt it, because it already contains the
   * changes another tab made.
   */
  readonly snapshot: WorkspaceSnapshotV2;
  readonly notices: readonly MergeNotice[];
  /**
   * `true` when `save()` merged against a stored snapshot that differed from `base`, even if the
   * merged result kept the caller's snapshot reference (an absorbed remote change).
   */
  readonly merged?: boolean;
}

/**
 * Called when another tab changed the store. `snapshot` is what the store now holds and `base`
 * what this tab had last read or written before it: the common ancestor of this tab's state and
 * `snapshot`, which the caller needs to merge them.
 */
export type RemoteChangeListener = (
  snapshot: WorkspaceSnapshotV2,
  base: WorkspaceSnapshotV2,
) => void;

/**
 * Asynchronous persistence contract designed so v2 LocalStorage can be swapped
 * cleanly for IndexedDB + BroadcastChannel without rewriting UI/domain code.
 */
export interface TaskRepository {
  load(): Promise<LoadWorkspaceResult>;
  /**
   * Persists `snapshot`, first merging in whatever another tab stored since this tab last
   * read or wrote the store, so concurrent changes are not overwritten.
   */
  save(snapshot: WorkspaceSnapshotV2): Promise<SaveResult>;
  subscribe(listener: RemoteChangeListener): () => void;
}
