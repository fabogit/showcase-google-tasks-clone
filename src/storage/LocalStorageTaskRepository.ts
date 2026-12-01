import {
  createEmptyWorkspace,
  isNewerSchemaVersion,
  recoverWorkspace,
  parseWorkspaceSnapshotV2,
  type WorkspaceFactoryOptions,
} from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import { isRecord } from "../utils/isRecord";
import { StorageError, type LoadWorkspaceResult, type TaskRepository } from "./TaskRepository";

export const WORKSPACE_V2_STORAGE_KEY = "googleTasksClone.workspace.v2";
export const LEGACY_V1_STORAGE_KEY = "gugleTascTasks";
export const WORKSPACE_V2_BACKUP_KEY_PREFIX = `${WORKSPACE_V2_STORAGE_KEY}.backup-`;

const CORRUPT_JSON_SENTINEL = Symbol("corrupt-json");

export interface LocalStorageTaskRepositoryOptions {
  readonly storage?: Storage | null;
  readonly eventTarget?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  readonly now?: () => number;
  readonly createId?: () => string;
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isQuotaExceededError(error: unknown): boolean {
  if (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    (error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED")
  ) {
    return true;
  }

  if (isRecord(error)) {
    return (
      error.name === "QuotaExceededError" ||
      error.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      error.code === 22 ||
      error.code === 1014
    );
  }

  return false;
}

function isSecurityError(error: unknown): boolean {
  if (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "SecurityError"
  ) {
    return true;
  }

  return isRecord(error) && error.name === "SecurityError";
}

function safeParseJson(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    return CORRUPT_JSON_SENTINEL;
  }
}

export class LocalStorageTaskRepository implements TaskRepository {
  private readonly storage: Storage | null;
  private readonly eventTarget: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  private readonly factoryOptions: WorkspaceFactoryOptions;

  constructor(options?: LocalStorageTaskRepositoryOptions) {
    this.storage = options && options.storage !== undefined ? options.storage : getDefaultStorage();
    this.eventTarget =
      options && options.eventTarget !== undefined
        ? options.eventTarget
        : typeof window !== "undefined"
          ? window
          : null;
    this.factoryOptions = {
      now: options?.now,
      createId: options?.createId,
    };
  }

  async load(): Promise<LoadWorkspaceResult> {
    if (!this.storage) {
      return {
        snapshot: createEmptyWorkspace(this.factoryOptions),
        source: "fresh",
        warning: "Local storage is unavailable. Running in memory-only mode.",
      };
    }

    let v2Text: string | null;
    try {
      v2Text = this.storage.getItem(WORKSPACE_V2_STORAGE_KEY);
    } catch {
      return {
        snapshot: createEmptyWorkspace(this.factoryOptions),
        source: "fresh",
        warning: "Local storage access was denied. Running in memory-only mode.",
      };
    }

    const v2Raw = v2Text !== null ? safeParseJson(v2Text) : undefined;
    if (v2Raw !== undefined && v2Raw !== CORRUPT_JSON_SENTINEL) {
      const parsedV2 = parseWorkspaceSnapshotV2(v2Raw);
      if (parsedV2) {
        return { snapshot: parsedV2, source: "v2" };
      }
    }

    if (v2Text !== null && isNewerSchemaVersion(v2Raw)) {
      // Written by a newer app version (e.g. after a deploy rollback): never overwrite it.
      return {
        snapshot: createEmptyWorkspace(this.factoryOptions),
        source: "fresh",
        persistence: "disabled",
        warning: `Saved data under "${WORKSPACE_V2_STORAGE_KEY}" was written by a newer version of the app. It is left untouched and changes in this session will not be saved.`,
      };
    }

    let legacyText: string | null = null;
    try {
      legacyText = this.storage.getItem(LEGACY_V1_STORAGE_KEY);
    } catch {
      legacyText = null;
    }

    const legacyV1Raw = legacyText !== null ? safeParseJson(legacyText) : undefined;

    // A readable v2 payload already returned above, so any v2 text left here is unusable and
    // there is no point parsing it a second time.
    const resolved = recoverWorkspace(
      { hasInvalidV2: v2Text !== null, legacyV1Raw },
      this.factoryOptions,
    );

    if (v2Text !== null) {
      // The v2 payload is unusable and the fallback below would overwrite it on
      // the next save: keep a raw copy first, or stop persisting if we cannot.
      const backupKey = this.backupRawPayload(v2Text);
      if (backupKey === null) {
        return {
          ...resolved,
          persistence: "disabled",
          warning: `Saved data under "${WORKSPACE_V2_STORAGE_KEY}" is unreadable and could not be backed up. It is left untouched and changes in this session will not be saved.`,
        };
      }
      const prefix = resolved.warning ? `${resolved.warning} ` : "";
      // Persist the fallback right away: otherwise the unreadable payload stays in
      // place and every reload before the first user edit would back it up again.
      return await this.finalizeResolved(
        { ...resolved, warning: `${prefix}The original data was copied to "${backupKey}".` },
        { persistFresh: true },
      );
    }

    return await this.finalizeResolved(resolved);
  }

  private backupRawPayload(rawText: string): string | null {
    if (!this.storage) {
      return null;
    }
    const now = this.factoryOptions.now ?? Date.now;
    const backupKey = `${WORKSPACE_V2_BACKUP_KEY_PREFIX}${now()}`;
    try {
      this.storage.setItem(backupKey, rawText);
      return backupKey;
    } catch {
      return null;
    }
  }

  private async finalizeResolved(
    resolved: LoadWorkspaceResult,
    options?: { readonly persistFresh: boolean },
  ): Promise<LoadWorkspaceResult> {
    const failureNote =
      resolved.source === "migrated-v1"
        ? "Migrated legacy tasks, but failed to persist v2 workspace to local storage."
        : resolved.source === "fresh" && options?.persistFresh
          ? "Started a fresh workspace, but failed to persist it to local storage."
          : null;

    if (failureNote !== null) {
      try {
        await this.save(resolved.snapshot);
      } catch {
        const prefix = resolved.warning ? `${resolved.warning} ` : "";
        return { ...resolved, warning: `${prefix}${failureNote}` };
      }
    }

    return resolved;
  }

  async save(snapshot: WorkspaceSnapshotV2): Promise<void> {
    if (!this.storage) {
      throw new StorageError("ACCESS_DENIED", "Local storage is unavailable in this environment.");
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(snapshot);
    } catch (error) {
      throw new StorageError(
        "SERIALIZATION_ERROR",
        "Failed to serialize workspace snapshot.",
        error,
      );
    }

    try {
      this.storage.setItem(WORKSPACE_V2_STORAGE_KEY, serialized);
    } catch (error) {
      if (isQuotaExceededError(error)) {
        throw new StorageError(
          "QUOTA_EXCEEDED",
          "Local storage quota exceeded while saving workspace.",
          error,
        );
      }
      if (isSecurityError(error)) {
        throw new StorageError(
          "ACCESS_DENIED",
          "Local storage access denied while saving workspace.",
          error,
        );
      }
      throw new StorageError(
        "UNKNOWN",
        "Unexpected error while saving workspace to local storage.",
        error,
      );
    }
  }

  subscribe(listener: (snapshot: WorkspaceSnapshotV2) => void): () => void {
    if (!this.eventTarget) {
      return () => {};
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== WORKSPACE_V2_STORAGE_KEY || event.newValue === null) {
        return;
      }

      const parsedJson = safeParseJson(event.newValue);
      if (parsedJson === CORRUPT_JSON_SENTINEL) {
        return;
      }

      const validSnapshot = parseWorkspaceSnapshotV2(parsedJson);
      if (validSnapshot) {
        listener(validSnapshot);
      }
    };

    this.eventTarget.addEventListener("storage", handleStorage);
    return () => {
      this.eventTarget?.removeEventListener("storage", handleStorage);
    };
  }
}
