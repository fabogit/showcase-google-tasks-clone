import {
  createEmptyWorkspace,
  isNewerSchemaVersion,
  recoverWorkspace,
  parseWorkspaceSnapshotV2,
  type WorkspaceFactoryOptions,
} from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import { areWorkspacesEquivalent, mergeWorkspaces } from "../domain/workspaceMerge";
import { isRecord } from "../utils/isRecord";
import { WORKSPACE_V2_BACKUP_KEY_PREFIX, WORKSPACE_V2_STORAGE_KEY } from "./storageKeys";
import { MAX_BACKUP_COUNT, pruneBackupKeys } from "./storageMaintenance";
import {
  StorageError,
  type LoadWorkspaceResult,
  type RemoteChangeListener,
  type SaveResult,
  type TaskRepository,
} from "./TaskRepository";

export { WORKSPACE_V2_BACKUP_KEY_PREFIX, WORKSPACE_V2_STORAGE_KEY } from "./storageKeys";

const CORRUPT_JSON_SENTINEL = Symbol("corrupt-json");
const MAX_BACKUP_COLLISION_ATTEMPTS = 1000;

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
  // What this tab last read from or wrote to the store: the raw text (to skip all parsing when
  // the store did not change) and its parsed form (the base of the next three-way merge).
  // `base` is null until `load()` ran: with no common ancestor there is nothing to merge.
  private lastText: string | null = null;
  private base: WorkspaceSnapshotV2 | null = null;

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
        // "Memory-only" has to be enforced: were saving left enabled, a later save would run with
        // no base and could overwrite the real data this session never managed to read.
        persistence: "disabled",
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
        persistence: "disabled",
        warning: "Local storage access was denied. Running in memory-only mode.",
      };
    }

    const v2Raw = v2Text !== null ? safeParseJson(v2Text) : undefined;
    if (v2Raw !== undefined && v2Raw !== CORRUPT_JSON_SENTINEL) {
      const parsedV2 = parseWorkspaceSnapshotV2(v2Raw);
      if (parsedV2) {
        this.base = parsedV2;
        this.lastText = v2Text;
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

    // A readable v2 payload already returned above, so any v2 text left here is unusable and
    // there is no point parsing it a second time.
    const resolved = recoverWorkspace({ hasInvalidV2: v2Text !== null }, this.factoryOptions);
    // The recovered workspace is this tab's starting point even if it is never persisted: a tab
    // that starts empty must adopt another tab's data on its first event, not union with it.
    this.base = resolved.snapshot;
    this.lastText = v2Text;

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
    const rawNow = (this.factoryOptions.now ?? Date.now)();
    const timestamp = Number.isFinite(rawNow) && rawNow >= 0 ? Math.floor(rawNow) : 0;

    let backupKey: string | null = null;
    try {
      for (let counter = 0; counter <= MAX_BACKUP_COLLISION_ATTEMPTS; counter += 1) {
        const candidate =
          counter === 0
            ? `${WORKSPACE_V2_BACKUP_KEY_PREFIX}${timestamp}`
            : `${WORKSPACE_V2_BACKUP_KEY_PREFIX}${timestamp}-${counter}`;
        if (this.storage.getItem(candidate) === null) {
          backupKey = candidate;
          break;
        }
      }

      if (backupKey === null) {
        return null;
      }

      this.storage.setItem(backupKey, rawText);
    } catch {
      return null;
    }

    // Prune only after the new backup is safely written; pruning failures must not invalidate it.
    try {
      pruneBackupKeys(this.storage, { maxCount: MAX_BACKUP_COUNT, preserveKey: backupKey });
    } catch {
      // Ignore best-effort pruning errors.
    }

    return backupKey;
  }

  private async finalizeResolved(
    resolved: LoadWorkspaceResult,
    options?: { readonly persistFresh: boolean },
  ): Promise<LoadWorkspaceResult> {
    const failureNote =
      resolved.source === "fresh" && options?.persistFresh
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

  async save(snapshot: WorkspaceSnapshotV2): Promise<SaveResult> {
    if (!this.storage) {
      throw new StorageError("ACCESS_DENIED", "Local storage is unavailable in this environment.");
    }

    let currentText: string | null;
    try {
      currentText = this.storage.getItem(WORKSPACE_V2_STORAGE_KEY);
    } catch (error) {
      throw this.toStorageError(error);
    }

    // Without a base (`load()` never completed) there is no way to tell what the store's content
    // means relative to this snapshot: overwriting it could destroy data this tab never read.
    // `load()` reports persistence "disabled" in every case where it leaves no base, so this is
    // only reachable by calling `save()` before `load()`; an empty store has nothing to protect.
    const baseSnapshot = this.base;
    if (baseSnapshot === null && currentText !== null) {
      throw new StorageError(
        "UNKNOWN",
        "save() was called before load() and the store already holds data: refusing to overwrite it.",
      );
    }

    // Fast path: the store still holds exactly what this tab last read or wrote, so there is
    // nothing to merge and nothing to parse.
    let result: SaveResult = { snapshot, notices: [] };
    if (currentText !== null && currentText !== this.lastText && baseSnapshot !== null) {
      result = this.mergeWithStored(baseSnapshot, snapshot, currentText);
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(result.snapshot);
    } catch (error) {
      throw new StorageError(
        "SERIALIZATION_ERROR",
        "Failed to serialize workspace snapshot.",
        error,
      );
    }

    // The merge can end up equal to what is stored (the other tab already had every change):
    // writing it again would only wake the other tabs for nothing.
    if (serialized !== currentText) {
      try {
        this.storage.setItem(WORKSPACE_V2_STORAGE_KEY, serialized);
      } catch (error) {
        throw this.toStorageError(error);
      }
    }

    this.lastText = serialized;
    this.base = result.snapshot;
    return result;
  }

  /**
   * Merges `local` with what another tab stored. Throws instead of writing whenever overwriting
   * could destroy data: a newer schema is never touched, unreadable data is backed up first.
   */
  private mergeWithStored(
    base: WorkspaceSnapshotV2,
    local: WorkspaceSnapshotV2,
    storedText: string,
  ): SaveResult {
    const storedJson = safeParseJson(storedText);
    if (isNewerSchemaVersion(storedJson)) {
      throw new StorageError(
        "UNSUPPORTED_SCHEMA",
        `Saved data under "${WORKSPACE_V2_STORAGE_KEY}" was written by a newer version of the app.`,
      );
    }

    const stored =
      storedJson === CORRUPT_JSON_SENTINEL ? null : parseWorkspaceSnapshotV2(storedJson);
    if (stored === null) {
      if (this.backupRawPayload(storedText) === null) {
        throw new StorageError(
          "UNKNOWN",
          `Saved data under "${WORKSPACE_V2_STORAGE_KEY}" is unreadable and could not be backed up.`,
        );
      }
      return { snapshot: local, notices: [] };
    }

    try {
      if (areWorkspacesEquivalent(stored, base)) {
        return { snapshot: local, notices: [] };
      }
      const merged = mergeWorkspaces(base, local, stored);
      return { ...merged, merged: true };
    } catch (error) {
      throw new StorageError("MERGE_FAILED", "Failed to merge concurrent changes.", error);
    }
  }

  private toStorageError(error: unknown): StorageError {
    if (isQuotaExceededError(error)) {
      return new StorageError(
        "QUOTA_EXCEEDED",
        "Local storage quota exceeded while saving workspace.",
        error,
      );
    }
    if (isSecurityError(error)) {
      return new StorageError(
        "ACCESS_DENIED",
        "Local storage access denied while saving workspace.",
        error,
      );
    }
    return new StorageError(
      "UNKNOWN",
      "Unexpected error while saving workspace to local storage.",
      error,
    );
  }

  subscribe(listener: RemoteChangeListener): () => void {
    if (!this.eventTarget) {
      return () => {};
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== WORKSPACE_V2_STORAGE_KEY || event.newValue === null) {
        return;
      }

      // An event can arrive late: this tab may have merged and written since. Trust the store
      // over the event, or a stale event would roll the merge back and the tabs would diverge.
      let text = event.newValue;
      try {
        text = this.storage?.getItem(WORKSPACE_V2_STORAGE_KEY) ?? text;
      } catch {
        // Keep the event's own value.
      }
      if (text === this.lastText) {
        return;
      }

      const parsedJson = safeParseJson(text);
      if (parsedJson === CORRUPT_JSON_SENTINEL) {
        return;
      }

      const validSnapshot = parseWorkspaceSnapshotV2(parsedJson);
      if (validSnapshot) {
        // Before `load()` there is no ancestor: the snapshot stands in for it, which tells the
        // listener "nothing known to merge" and leaves the (not yet loaded) state alone.
        const previousBase = this.base ?? validSnapshot;
        this.lastText = text;
        this.base = validSnapshot;
        listener(validSnapshot, previousBase);
      }
    };

    this.eventTarget.addEventListener("storage", handleStorage);
    return () => {
      this.eventTarget?.removeEventListener("storage", handleStorage);
    };
  }
}
