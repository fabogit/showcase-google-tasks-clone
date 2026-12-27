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
import type { WorkspaceState } from "../domain/types";
import { areWorkspacesEquivalent } from "../domain/workspaceMerge";
import type { WorkspaceAction } from "../domain/workspaceReducer";
import {
  EMPTY_DISCARDED_DRAFTS,
  LOAD_FAILED_WARNING,
  createInitialWorkspaceSyncState,
  updateRemotelyDeletedTasks,
  workspaceSyncReducer,
  type DraftPatch,
} from "../domain/workspaceSyncReducer";
import { LocalStorageTaskRepository } from "../storage/LocalStorageTaskRepository";
import type { PersistenceStatus, TaskRepository } from "../storage/TaskRepository";
import {
  createPersistSession,
  executePersistLatest,
  executeResetWorkspace,
  type PersistSession,
} from "../storage/workspacePersistSession";

export { updateRemotelyDeletedTasks, type DraftPatch };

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

/** Delays before each retry of a failed `load()` (3 attempts in total: 1 initial + 2 retries). */
const LOAD_RETRY_DELAYS_MS: readonly number[] = [250, 500];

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
    const session = createPersistSession();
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
