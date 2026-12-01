import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2, WorkspaceState } from "../domain/types";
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
  readonly dismissStorageWarning: () => void;
}

/** Delays before each retry of a failed `load()` (3 attempts in total: 1 initial + 2 retries). */
const LOAD_RETRY_DELAYS_MS: readonly number[] = [250, 500];

const LOAD_FAILED_WARNING =
  "Failed to load saved tasks. Your stored data is left untouched, and changes in this session will not be saved.";

function formatStorageSaveError(error: unknown): string {
  if (error instanceof StorageError) {
    switch (error.code) {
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

/**
 * Coordinates the pure workspace reducer with an asynchronous `TaskRepository`.
 * Hydrates initial data, subscribes to cross-tab updates, and persists local changes.
 */
export function useWorkspace(repository?: TaskRepository): UseWorkspaceResult {
  const activeRepository = useMemo(
    () => repository ?? new LocalStorageTaskRepository(),
    [repository],
  );

  const [state, dispatch] = useReducer(workspaceReducer, undefined, () =>
    createInitialWorkspaceState(createEmptyWorkspace()),
  );
  const [hydratedRepository, setHydratedRepository] = useState<TaskRepository | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [persistence, setPersistence] = useState<PersistenceStatus>("enabled");

  const isHydrating = hydratedRepository !== activeRepository;
  const skipNextSaveSnapshotRef = useRef<WorkspaceSnapshotV2 | null>(null);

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
          skipNextSaveSnapshotRef.current = result.snapshot;
          dispatch({ type: "HYDRATE", snapshot: result.snapshot });
          setStorageWarning(result.warning ?? null);
          setPersistence(result.persistence ?? "enabled");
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
          setStorageWarning(LOAD_FAILED_WARNING);
          setPersistence("disabled");
          setHydratedRepository(activeRepository);
        });
    };

    attemptLoad(0);

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [activeRepository]);

  useEffect(() => {
    return activeRepository.subscribe((remoteSnapshot) => {
      skipNextSaveSnapshotRef.current = remoteSnapshot;
      dispatch({ type: "HYDRATE", snapshot: remoteSnapshot });
    });
  }, [activeRepository]);

  useEffect(() => {
    if (isHydrating || persistence === "disabled") {
      return;
    }
    if (state.snapshot === skipNextSaveSnapshotRef.current) {
      skipNextSaveSnapshotRef.current = null;
      return;
    }

    void activeRepository.save(state.snapshot).catch((error: unknown) => {
      setStorageWarning(formatStorageSaveError(error));
    });
  }, [activeRepository, isHydrating, persistence, state.snapshot]);

  const dismissStorageWarning = useCallback(() => {
    setStorageWarning(null);
  }, []);

  return {
    state,
    dispatch,
    isHydrating,
    storageWarning,
    persistence,
    dismissStorageWarning,
  };
}
