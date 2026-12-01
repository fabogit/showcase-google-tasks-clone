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
  /** Text of the editor draft discarded by a remote deletion, offered for copying. */
  readonly recoverableDraft: string | null;
  readonly dismissStorageWarning: () => void;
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
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [persistence, setPersistence] = useState<PersistenceStatus>("enabled");
  // Drafts discarded by remote deletions. Kept apart from `saveWarning` so that a save
  // error or a "persistence disabled" notice never replaces them (and vice versa): the
  // banner shows both until dismissed. Memory only, never persisted.
  const [discardedDrafts, setDiscardedDrafts] = useState<readonly DiscardedDraft[]>([]);

  const isHydrating = hydratedRepository !== activeRepository;
  const skipNextSaveSnapshotRef = useRef<WorkspaceSnapshotV2 | null>(null);
  // Last snapshot known to this tab and, per HYDRATE, the tasks (id -> title) it dropped.
  // Only remote events fill the map, so a local delete never looks like a remote one and
  // the result does not depend on React's effect ordering.
  const knownSnapshotRef = useRef<WorkspaceSnapshotV2>(state.snapshot);
  const remotelyDeletedTasksRef = useRef<ReadonlyMap<string, string>>(new Map());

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
          setSaveWarning(result.warning ?? null);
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
          setSaveWarning(LOAD_FAILED_WARNING);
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
    knownSnapshotRef.current = state.snapshot;
  }, [state.snapshot]);

  useEffect(() => {
    return activeRepository.subscribe((remoteSnapshot) => {
      const remoteIds = new Set(remoteSnapshot.tasks.map((task) => task.id));
      remotelyDeletedTasksRef.current = new Map(
        knownSnapshotRef.current.tasks
          .filter((task) => !remoteIds.has(task.id))
          .map((task) => [task.id, task.title]),
      );
      knownSnapshotRef.current = remoteSnapshot;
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
      setSaveWarning(formatStorageSaveError(error));
    });
  }, [activeRepository, isHydrating, persistence, state.snapshot]);

  const dismissStorageWarning = useCallback(() => {
    setSaveWarning(null);
    setDiscardedDrafts([]);
  }, []);

  const rejectEditOfRemotelyDeletedTask = useCallback(
    (taskId: string, patch: DraftPatch): boolean => {
      const taskTitle = remotelyDeletedTasksRef.current.get(taskId);
      if (taskTitle === undefined) {
        return false;
      }
      if (patch.title !== undefined || patch.notes !== undefined) {
        const draft: DiscardedDraft = {
          message: formatDiscardedDraftWarning(taskTitle, patch),
          text: [patch.title, patch.notes].filter(Boolean).join("\n\n"),
        };
        setDiscardedDrafts((previous) => [...previous, draft]);
      }
      return true;
    },
    [],
  );

  const storageWarning = useMemo(() => {
    const messages = [saveWarning, ...discardedDrafts.map((draft) => draft.message)].filter(
      (message) => message !== null,
    );
    return messages.length > 0 ? messages.join(" ") : null;
  }, [saveWarning, discardedDrafts]);
  const recoverableDraft = useMemo(() => {
    const texts = discardedDrafts.map((draft) => draft.text).filter(Boolean);
    return texts.length > 0 ? texts.join("\n\n---\n\n") : null;
  }, [discardedDrafts]);

  return {
    state,
    dispatch,
    isHydrating,
    storageWarning,
    persistence,
    recoverableDraft,
    dismissStorageWarning,
    rejectEditOfRemotelyDeletedTask,
  };
}
