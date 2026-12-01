import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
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

  // Notices of merges with other tabs (e.g. tasks moved out of a list deleted elsewhere): a
  // third source for the banner, separate from the other two for the same reason.
  const [mergeNotices, setMergeNotices] = useState<readonly string[]>([]);

  const isHydrating = hydratedRepository !== activeRepository;
  // The snapshot this tab is showing, readable from callbacks that outlive a render.
  const localSnapshotRef = useRef<WorkspaceSnapshotV2>(state.snapshot);
  const persistenceRef = useRef<PersistenceStatus>(persistence);
  // The last snapshot known to be in the store (loaded, saved, or adopted from another tab):
  // nothing to write while the shown snapshot is that one, which also keeps a snapshot just
  // adopted from storage from being written straight back.
  const lastPersistedRef = useRef<WorkspaceSnapshotV2 | null>(null);
  // Saves run one at a time: a second save started while one is pending would not know what the
  // first one merged in and could write the other tab's changes away.
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Tasks (id -> title) that a remote change removed from this tab: the last HYDRATE's local
  // snapshot minus its result. Local deletions never enter it, so it does not depend on the
  // order React runs effects in.
  const remotelyDeletedTasksRef = useRef<ReadonlyMap<string, string>>(new Map());

  /**
   * Makes `next` the shown snapshot. `from` is what the tab showed until now: its tasks that are
   * missing from `next` were deleted by another tab. HYDRATE also clears undo, as intended: a
   * merge that changed the shown state invalidates the single undo step.
   */
  const adoptSnapshot = useCallback(
    (
      from: WorkspaceSnapshotV2,
      next: WorkspaceSnapshotV2,
      options: { readonly persisted: boolean; readonly notices: readonly MergeNotice[] },
    ) => {
      const nextIds = new Set(next.tasks.map((task) => task.id));
      remotelyDeletedTasksRef.current = new Map(
        from.tasks.filter((task) => !nextIds.has(task.id)).map((task) => [task.id, task.title]),
      );
      localSnapshotRef.current = next;
      if (options.persisted) {
        lastPersistedRef.current = next;
      }
      if (options.notices.length > 0) {
        setMergeNotices((previous) => [...previous, ...options.notices.map(formatMergeNotice)]);
      }
      dispatch({ type: "HYDRATE", snapshot: next });
    },
    [],
  );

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
          localSnapshotRef.current = result.snapshot;
          lastPersistedRef.current = result.snapshot;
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
    localSnapshotRef.current = state.snapshot;
  }, [state.snapshot]);

  useEffect(() => {
    persistenceRef.current = persistence;
  }, [persistence]);

  const persistLatest = useCallback(async () => {
    const sent = localSnapshotRef.current;
    if (sent === lastPersistedRef.current || persistenceRef.current === "disabled") {
      return;
    }

    try {
      const result = await activeRepository.save(sent);
      lastPersistedRef.current = result.snapshot;
      if (result.snapshot === sent) {
        return;
      }

      // Another tab's changes were merged in: show them. If this tab changed meanwhile (the
      // repository is asynchronous), replay those changes on top instead of dropping them.
      const current = localSnapshotRef.current;
      if (current === sent) {
        adoptSnapshot(sent, result.snapshot, { persisted: true, notices: result.notices });
        return;
      }
      const rebased = mergeWorkspaces(sent, current, result.snapshot);
      adoptSnapshot(current, rebased.snapshot, {
        persisted: rebased.snapshot === result.snapshot,
        notices: [...result.notices, ...rebased.notices],
      });
    } catch (error) {
      if (error instanceof StorageError && error.code === "UNSUPPORTED_SCHEMA") {
        setPersistence("disabled");
      }
      setSaveWarning(formatStorageSaveError(error));
    }
  }, [activeRepository, adoptSnapshot]);

  const schedulePersist = useCallback(() => {
    saveQueueRef.current = saveQueueRef.current.then(persistLatest);
  }, [persistLatest]);

  useEffect(() => {
    if (isHydrating || persistence === "disabled") {
      return;
    }
    schedulePersist();
  }, [isHydrating, persistence, schedulePersist, state.snapshot]);

  useEffect(() => {
    return activeRepository.subscribe((remote, base) => {
      const local = localSnapshotRef.current;

      if (persistenceRef.current === "disabled") {
        // A session that must not write does not merge either: it only mirrors the store.
        adoptSnapshot(local, remote, { persisted: true, notices: [] });
        return;
      }

      try {
        const merged = mergeWorkspaces(base, local, remote);
        if (merged.snapshot === local) {
          // The shown state already absorbs the remote change (e.g. a deletion wins over its
          // edit), so the screen does not change. The store and the undo step still do:
          // - the store now holds `remote`, which is what this tab last read, so the shown state
          //   is no longer the persisted one and must be written, or the tabs would stay apart;
          // - the single undo step restores a snapshot that does not descend from `remote`:
          //   saving it would take the repository's fast path (nothing changed in the store since
          //   it was read) and overwrite the remote change without merging. Clearing it is the
          //   same rule as for any remote change that alters the shown state.
          // `lastPersistedRef` is null before the first load, when there is nothing to do yet.
          if (lastPersistedRef.current !== null && !areWorkspacesEquivalent(remote, base)) {
            lastPersistedRef.current = remote;
            dispatch({ type: "HYDRATE", snapshot: local });
            schedulePersist();
          }
          return;
        }
        // `merged === remote` is the common case (nothing unsaved here): adopt it, write nothing.
        // Otherwise it holds changes the store lacks, and the save effect writes it.
        adoptSnapshot(local, merged.snapshot, {
          persisted: merged.snapshot === remote,
          notices: merged.notices,
        });
      } catch {
        setSaveWarning(MERGE_FALLBACK_WARNING);
        adoptSnapshot(local, remote, { persisted: true, notices: [] });
      }
    });
  }, [activeRepository, adoptSnapshot, schedulePersist]);

  const dismissStorageWarning = useCallback(() => {
    setSaveWarning(null);
    setDiscardedDrafts([]);
    setMergeNotices([]);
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
