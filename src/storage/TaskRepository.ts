import type { WorkspaceLoadSource } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";

export type StorageErrorCode =
  | "QUOTA_EXCEEDED"
  | "ACCESS_DENIED"
  | "SERIALIZATION_ERROR"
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

export interface LoadWorkspaceResult {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly source: WorkspaceLoadSource;
  readonly warning?: string;
  /** Defaults to `enabled` when omitted. */
  readonly persistence?: PersistenceStatus;
}

/**
 * Asynchronous persistence contract designed so v2 LocalStorage can be swapped
 * cleanly for IndexedDB + BroadcastChannel without rewriting UI/domain code.
 */
export interface TaskRepository {
  load(): Promise<LoadWorkspaceResult>;
  save(snapshot: WorkspaceSnapshotV2): Promise<void>;
  subscribe(listener: (snapshot: WorkspaceSnapshotV2) => void): () => void;
}
