import { useEffect, useState, useSyncExternalStore } from "react";
import { inspectStorageUsage, type StorageUsageSnapshot } from "../storage/storageMaintenance";

function areUsageSnapshotsEqual(a: StorageUsageSnapshot, b: StorageUsageSnapshot): boolean {
  if (
    a.available !== b.available ||
    a.workspaceBytes !== b.workspaceBytes ||
    a.themeBytes !== b.themeBytes ||
    a.pruningPolicyBytes !== b.pruningPolicyBytes ||
    a.totalBackupBytes !== b.totalBackupBytes ||
    a.totalBytes !== b.totalBytes ||
    a.backups.length !== b.backups.length
  ) {
    return false;
  }
  return a.backups.every((entry, index) => {
    const other = b.backups[index];
    return (
      entry.key === other.key &&
      entry.timestamp === other.timestamp &&
      entry.sequence === other.sequence &&
      entry.bytes === other.bytes
    );
  });
}

export interface StorageUsageStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => StorageUsageSnapshot;
  readonly refresh: () => void;
  readonly syncVersion: (version: number) => void;
}

/**
 * External store bridging `localStorage` usage inspection with React via `useSyncExternalStore`.
 * Seeds `lastVersion` on creation so initial mount never inspects storage twice synchronously.
 */
export function createStorageUsageStore(
  storage?: Storage | null,
  initialVersion: number | null = null,
): StorageUsageStore {
  let snapshot = inspectStorageUsage(storage);
  let lastVersion: number | null = initialVersion;
  const listeners = new Set<() => void>();

  const emitIfChanged = () => {
    const next = inspectStorageUsage(storage);
    if (!areUsageSnapshotsEqual(snapshot, next)) {
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    }
  };

  const handleStorageEvent = () => {
    emitIfChanged();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1 && typeof window !== "undefined") {
        window.addEventListener("storage", handleStorageEvent);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== "undefined") {
          window.removeEventListener("storage", handleStorageEvent);
        }
      };
    },
    getSnapshot: () => snapshot,
    refresh: () => {
      emitIfChanged();
    },
    syncVersion: (version) => {
      if (lastVersion === version) {
        return;
      }
      lastVersion = version;
      emitIfChanged();
    },
  };
}

export function useStorageUsage(
  storage?: Storage | null,
  persistVersion = 0,
): { readonly usage: StorageUsageSnapshot; readonly refreshUsage: () => void } {
  const [entry, setEntry] = useState<{
    readonly storage: Storage | null | undefined;
    readonly store: StorageUsageStore;
  }>(() => ({
    storage,
    store: createStorageUsageStore(storage, persistVersion),
  }));

  let usageStore = entry.store;
  if (entry.storage !== storage) {
    usageStore = createStorageUsageStore(storage, persistVersion);
    setEntry({ storage, store: usageStore });
  }

  const usage = useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot);

  useEffect(() => {
    usageStore.syncVersion(persistVersion);
  }, [usageStore, persistVersion]);

  return {
    usage,
    refreshUsage: usageStore.refresh,
  };
}
