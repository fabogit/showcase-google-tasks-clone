import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import {
  StorageError,
  type LoadWorkspaceResult,
  type SaveResult,
  type StorageErrorCode,
  type TaskRepository,
} from "../storage/TaskRepository";
import { updateRemotelyDeletedTasks, useWorkspace } from "./useWorkspace";

/** A save that found nothing to merge: the store now holds exactly what was sent. */
function saved(snapshot: WorkspaceSnapshotV2): Promise<SaveResult> {
  return Promise.resolve({ snapshot, notices: [] });
}

function createMockRepository(load: () => Promise<LoadWorkspaceResult>) {
  const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(saved);
  const loadMock = vi.fn<() => Promise<LoadWorkspaceResult>>(load);
  const repository: TaskRepository = {
    load: loadMock,
    save,
    subscribe: () => () => {},
  };
  return { repository, save, load: loadMock };
}

function freshSnapshot() {
  return createEmptyWorkspace({ now: () => 1, createId: () => "list-1" });
}

describe("useWorkspace persistence", () => {
  it("saves user changes when persistence is enabled", async () => {
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({ snapshot: freshSnapshot(), source: "v2" }),
    );
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));
    expect(result.current.persistence).toBe("enabled");
    expect(save).not.toHaveBeenCalled();

    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "t1",
        listId: "list-1",
        title: "Milk",
        now: 2,
      });
    });

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  });

  it("never calls save() when the repository reports persistence disabled", async () => {
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({
        snapshot: freshSnapshot(),
        source: "fresh",
        persistence: "disabled",
        warning: "Saved data is left untouched.",
      }),
    );
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    expect(result.current.persistence).toBe("disabled");
    expect(result.current.storageWarning).toBe("Saved data is left untouched.");

    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "t1",
        listId: "list-1",
        title: "Milk",
        now: 2,
      });
    });

    expect(result.current.state.snapshot.tasks).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("useWorkspace load retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("recovers when load() rejects once and then succeeds", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { repository, save, load } = createMockRepository(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error("IndexedDB unavailable"))
        : Promise.resolve({ snapshot: freshSnapshot(), source: "v2" });
    });

    const { result } = renderHook(() => useWorkspace(repository));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.isHydrating).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.isHydrating).toBe(false);
    expect(result.current.persistence).toBe("enabled");
    expect(result.current.storageWarning).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("makes 3 attempts with 250/500 ms backoff, then disables persistence with zero saves", async () => {
    vi.useFakeTimers();
    const { repository, save, load } = createMockRepository(() =>
      Promise.reject(new Error("IndexedDB unavailable")),
    );

    const { result } = renderHook(() => useWorkspace(repository));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.isHydrating).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(load).toHaveBeenCalledTimes(3);
    expect(result.current.isHydrating).toBe(false);
    expect(result.current.persistence).toBe("disabled");
    expect(result.current.storageWarning).toContain("will not be saved");

    // The random initial workspace must never reach storage, even after edits.
    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "t1",
        listId: result.current.state.snapshot.lists[0].id,
        title: "Milk",
        now: 2,
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.state.snapshot.tasks).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("stops retrying after unmount", async () => {
    vi.useFakeTimers();
    const { repository, load } = createMockRepository(() => Promise.reject(new Error("fail")));

    const { unmount } = renderHook(() => useWorkspace(repository));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    unmount();
    await vi.advanceTimersByTimeAsync(5000);

    expect(load).toHaveBeenCalledTimes(1);
  });

  it("resets workspace to a fresh empty snapshot and disables persistence when load() fails after swapping activeRepository", async () => {
    const repoASnapshot: WorkspaceSnapshotV2 = {
      ...freshSnapshot(),
      tasks: [
        {
          id: "a-1",
          listId: "list-1",
          parentId: null,
          title: "Repo A task",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 1,
          updatedAt: 1,
          completedAt: null,
        },
      ],
    };
    const repoA = createMockRepository(() =>
      Promise.resolve({ snapshot: repoASnapshot, source: "v2" }),
    );
    const repoB = createMockRepository(() => Promise.reject(new Error("repo B unavailable")));

    const { result, rerender } = renderHook(({ repo }) => useWorkspace(repo), {
      initialProps: { repo: repoA.repository },
    });
    await waitFor(() => expect(result.current.isHydrating).toBe(false));
    expect(result.current.state.snapshot.tasks).toHaveLength(1);

    vi.useFakeTimers();
    rerender({ repo: repoB.repository });
    expect(result.current.isHydrating).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(repoB.load).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(repoB.load).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(repoB.load).toHaveBeenCalledTimes(3);
    expect(result.current.isHydrating).toBe(false);
    expect(result.current.persistence).toBe("disabled");
    expect(result.current.state.snapshot.tasks).toEqual([]);
    expect(result.current.storageWarning).toContain("will not be saved");

    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "b-local",
        listId: result.current.state.snapshot.lists[0].id,
        title: "Session-only task",
        now: 10,
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(repoB.save).not.toHaveBeenCalled();
  });
});

describe("useWorkspace cross-tab sync", () => {
  function createSubscribableRepository() {
    let emit: ((snapshot: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2) => void) | undefined;
    const unsubscribe = vi.fn<() => void>();
    const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(saved);
    const repository: TaskRepository = {
      load: () => Promise.resolve({ snapshot: freshSnapshot(), source: "v2" }),
      save,
      subscribe: (listener) => {
        emit = listener;
        return unsubscribe;
      },
    };
    return {
      repository,
      save,
      unsubscribe,
      emit: (snapshot: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2 = freshSnapshot()) =>
        emit?.(snapshot, base),
    };
  }

  const remoteSnapshot: WorkspaceSnapshotV2 = {
    ...freshSnapshot(),
    updatedAt: 50,
    tasks: [
      {
        id: "remote-1",
        listId: "list-1",
        parentId: null,
        title: "From another tab",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 50,
        updatedAt: 50,
        completedAt: null,
      },
    ],
  };

  it("applies a remote snapshot without echoing it back to storage", async () => {
    const { repository, save, emit } = createSubscribableRepository();
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    act(() => {
      emit(remoteSnapshot);
    });

    expect(result.current.state.snapshot.tasks.map((task) => task.title)).toEqual([
      "From another tab",
    ]);
    // Saving here would ping-pong the write between tabs forever.
    expect(save).not.toHaveBeenCalled();
  });

  it("still saves local edits made after a remote snapshot was applied", async () => {
    const { repository, save, emit } = createSubscribableRepository();
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    act(() => {
      emit(remoteSnapshot);
    });
    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "local-1",
        listId: "list-1",
        title: "Local edit",
        now: 60,
      });
    });

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0].tasks.map((task) => task.id)).toEqual(["remote-1", "local-1"]);
  });

  it("unsubscribes from the repository on unmount", async () => {
    const { repository, unsubscribe } = createSubscribableRepository();
    const { result, unmount } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    unmount();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("useWorkspace save failures", () => {
  async function renderWithFailingSave(error: unknown) {
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({ snapshot: freshSnapshot(), source: "v2" }),
    );
    save.mockRejectedValue(error);
    const hook = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(hook.result.current.isHydrating).toBe(false));

    act(() => {
      hook.result.current.dispatch({
        type: "ADD_TASK",
        id: "t1",
        listId: "list-1",
        title: "Milk",
        now: 2,
      });
    });
    return hook;
  }

  it.each<[StorageErrorCode, string]>([
    ["QUOTA_EXCEEDED", "Storage quota exceeded"],
    ["ACCESS_DENIED", "Local storage access is blocked"],
    ["SERIALIZATION_ERROR", "Unable to serialize"],
    ["UNKNOWN", "Failed to save workspace changes"],
  ])("shows a specific warning for %s", async (code, expected) => {
    const { result } = await renderWithFailingSave(new StorageError(code, "boom"));

    await waitFor(() => expect(result.current.storageWarning).toContain(expected));
    // A failed save must not discard the in-memory edit.
    expect(result.current.state.snapshot.tasks).toHaveLength(1);
  });

  it("falls back to a generic warning for a non-StorageError rejection", async () => {
    const { result } = await renderWithFailingSave(new Error("network"));

    await waitFor(() =>
      expect(result.current.storageWarning).toBe(
        "Failed to save workspace changes to local storage.",
      ),
    );
  });

  it("lets the user dismiss the warning", async () => {
    const { result } = await renderWithFailingSave(new StorageError("QUOTA_EXCEEDED", "full"));
    await waitFor(() => expect(result.current.storageWarning).not.toBeNull());

    act(() => {
      result.current.dismissStorageWarning();
    });

    expect(result.current.storageWarning).toBeNull();
  });
});

describe("useWorkspace unmount during load", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a load() that resolves after unmount", async () => {
    let resolveLoad: ((result: LoadWorkspaceResult) => void) | undefined;
    const { repository, save } = createMockRepository(
      () =>
        new Promise<LoadWorkspaceResult>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const { result, unmount } = renderHook(() => useWorkspace(repository));
    const initialSnapshot = result.current.state.snapshot;

    unmount();
    await act(async () => {
      resolveLoad?.({
        snapshot: freshSnapshot(),
        source: "v2",
        warning: "must not surface",
      });
      await Promise.resolve();
    });

    expect(result.current.state.snapshot).toBe(initialSnapshot);
    expect(result.current.isHydrating).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it("ignores a load() that rejects after unmount without scheduling a retry", async () => {
    vi.useFakeTimers();
    let rejectLoad: ((reason: unknown) => void) | undefined;
    const { repository, load } = createMockRepository(
      () =>
        new Promise<LoadWorkspaceResult>((_resolve, reject) => {
          rejectLoad = reject;
        }),
    );
    const { unmount } = renderHook(() => useWorkspace(repository));

    unmount();
    await act(async () => {
      rejectLoad?.(new Error("late failure"));
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("useWorkspace remote deletion of a task being edited", () => {
  const task = {
    id: "t1",
    listId: "list-1",
    parentId: null,
    title: "Buy milk",
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: false,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  const withTask: WorkspaceSnapshotV2 = { ...freshSnapshot(), tasks: [task] };
  const withoutTask: WorkspaceSnapshotV2 = { ...freshSnapshot(), updatedAt: 9, tasks: [] };

  async function setup(
    initial: LoadWorkspaceResult = { snapshot: withTask, source: "v2" },
    save: TaskRepository["save"] = saved,
  ) {
    let emit: ((snapshot: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2) => void) | undefined;
    const repository: TaskRepository = {
      load: () => Promise.resolve(initial),
      save,
      subscribe: (listener) => {
        emit = listener;
        return () => {};
      },
    };
    const hook = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(hook.result.current.isHydrating).toBe(false));
    return {
      ...hook,
      emit: (snapshot: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2 = initial.snapshot) =>
        act(() => emit?.(snapshot, base)),
    };
  }

  it("drops the draft and warns with the lost fields when the task was deleted remotely", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);

    let rejected = false;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", {
        title: "Buy oat milk",
        notes: "Unsweetened",
      });
    });

    expect(rejected).toBe(true);
    expect(result.current.storageWarning).toBe(
      '"Buy milk" was deleted in another tab: your unsaved changes (title; notes, 11 characters) were discarded.',
    );
    expect(result.current.recoverableDraft).toBe("Buy oat milk\n\nUnsweetened");
  });

  it("lists only the fields that were touched", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);

    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { notes: "Only notes" });
    });

    expect(result.current.storageWarning).toContain("(notes, 10 characters)");
    expect(result.current.storageWarning).not.toContain("title");
    expect(result.current.recoverableDraft).toBe("Only notes");
  });

  it("reports cleared notes without offering an empty copy", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);

    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { notes: "" });
    });

    expect(result.current.storageWarning).toContain("(notes cleared)");
    expect(result.current.recoverableDraft).toBeNull();
  });

  it("ignores a patch without draft fields (nothing to lose) but still drops it", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);

    let rejected = false;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", {});
    });

    expect(rejected).toBe(true);
    expect(result.current.storageWarning).toBeNull();
  });

  it("does not interfere when the task still exists remotely (moved, completed, edited)", async () => {
    const { result, emit } = await setup();
    emit({ ...withTask, updatedAt: 9, tasks: [{ ...task, isCompleted: true, listId: "other" }] });

    let rejected = true;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });

    expect(rejected).toBe(false);
    expect(result.current.storageWarning).toBeNull();
  });

  it("does not warn for a task deleted locally", async () => {
    const { result } = await setup();

    act(() => {
      result.current.dispatch({ type: "DELETE_TASK", taskId: "t1", now: 5, undoId: "u" });
    });
    let rejected = true;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });

    expect(rejected).toBe(false);
    expect(result.current.storageWarning).toBeNull();
  });

  it("retains earlier deletions across subsequent remote snapshots until restored or dismissed", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);
    emit({ ...withoutTask, updatedAt: 10 });

    let rejected = false;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });
    expect(rejected).toBe(true);
    expect(result.current.storageWarning).toContain('"Buy milk" was deleted in another tab');

    act(() => {
      result.current.dismissStorageWarning();
    });
    let rejectedAfterDismiss = true;
    act(() => {
      rejectedAfterDismiss = result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });
    expect(rejectedAfterDismiss).toBe(false);
  });

  it("removes a task from remotelyDeletedTasks when restored remotely with the same id", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);
    emit({ ...withTask, updatedAt: 10 }, withoutTask);

    let rejected = true;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "Restored edit" });
    });
    expect(rejected).toBe(false);

    act(() => {
      result.current.dispatch({
        type: "UPDATE_TASK",
        taskId: "t1",
        patch: { title: "Restored edit" },
        now: 11,
      });
    });
    expect(result.current.state.snapshot.tasks[0]?.title).toBe("Restored edit");
    expect(result.current.storageWarning).toBeNull();
  });

  it("caps remotelyDeletedTasks at 200 entries, evicting oldest first, and removes restored ids before capping", () => {
    const makeTask = (index: number) => ({
      ...task,
      id: `t-${index}`,
      title: `Task ${index}`,
      position: index,
    });
    const all205 = Array.from({ length: 205 }, (_, index) => makeTask(index));
    const from205: WorkspaceSnapshotV2 = { ...freshSnapshot(), tasks: all205 };
    const empty: WorkspaceSnapshotV2 = { ...freshSnapshot(), tasks: [] };

    const capped = updateRemotelyDeletedTasks(new Map(), from205, empty);
    expect(capped.size).toBe(200);
    expect(capped.has("t-0")).toBe(false);
    expect(capped.has("t-4")).toBe(false);
    expect(capped.has("t-5")).toBe(true);
    expect(capped.has("t-204")).toBe(true);

    // Unchanged snapshot preserves map reference identity.
    expect(updateRemotelyDeletedTasks(capped, empty, empty)).toBe(capped);

    // Restore t-5 while deleting t-205: t-5 is dropped before capping so t-6 is NOT evicted.
    const fromWithNew = { ...freshSnapshot(), tasks: [makeTask(205)] };
    const nextWithRestored = { ...freshSnapshot(), tasks: [makeTask(5)] };
    const afterRestoreAndDelete = updateRemotelyDeletedTasks(capped, fromWithNew, nextWithRestored);
    expect(afterRestoreAndDelete.size).toBe(200);
    expect(afterRestoreAndDelete.has("t-5")).toBe(false);
    expect(afterRestoreAndDelete.has("t-6")).toBe(true);
    expect(afterRestoreAndDelete.has("t-205")).toBe(true);
  });

  it("appends to a standing warning when persistence is disabled", async () => {
    const { result, emit } = await setup({
      snapshot: withTask,
      source: "fresh",
      persistence: "disabled",
      warning: "Saved data is left untouched.",
    });
    emit(withoutTask);

    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });

    expect(result.current.storageWarning).toMatch(
      /^Saved data is left untouched\. "Buy milk" was deleted/,
    );
  });

  it("keeps the discard warning and the draft when a save error is reported afterwards", async () => {
    const { result, emit } = await setup({ snapshot: withTask, source: "v2" }, () =>
      Promise.reject(new StorageError("QUOTA_EXCEEDED", "quota")),
    );
    emit(withoutTask);
    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });
    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "t2",
        listId: "list-1",
        title: "X",
        now: 11,
      });
    });

    await waitFor(() => expect(result.current.storageWarning).toContain("Storage quota exceeded"));
    expect(result.current.storageWarning).toContain("was deleted in another tab");
    expect(result.current.recoverableDraft).toBe("New");
  });

  it("frees the draft when the banner is dismissed", async () => {
    const { result, emit } = await setup();
    emit(withoutTask);
    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "New" });
    });

    act(() => {
      result.current.dismissStorageWarning();
    });

    expect(result.current.recoverableDraft).toBeNull();
    expect(result.current.storageWarning).toBeNull();
  });

  it("accumulates the drafts of several deleted tasks", async () => {
    const second = { ...task, id: "t2", title: "Call mom", position: 1 };
    const { result, emit } = await setup({
      snapshot: { ...withTask, tasks: [task, second] },
      source: "v2",
    });
    emit(withoutTask);
    act(() => {
      result.current.rejectEditOfRemotelyDeletedTask("t1", { title: "A" });
      result.current.rejectEditOfRemotelyDeletedTask("t2", { notes: "B" });
    });

    expect(result.current.recoverableDraft).toBe("A\n\n---\n\nB");
  });
});

describe("useWorkspace resetWorkspace", () => {
  it("returns false and never calls save() while hydrating or when persistence is disabled", async () => {
    let resolveLoad: ((value: LoadWorkspaceResult) => void) | undefined;
    const { repository, save } = createMockRepository(
      () =>
        new Promise<LoadWorkspaceResult>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const { result } = renderHook(() => useWorkspace(repository));
    expect(result.current.isHydrating).toBe(true);

    let resetWhileHydrating = true;
    await act(async () => {
      resetWhileHydrating = await result.current.resetWorkspace();
    });
    expect(resetWhileHydrating).toBe(false);
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      resolveLoad?.({
        snapshot: freshSnapshot(),
        source: "fresh",
        persistence: "disabled",
        warning: "Read only",
      });
    });
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    let resetWhileDisabled = true;
    await act(async () => {
      resetWhileDisabled = await result.current.resetWorkspace();
    });
    expect(resetWhileDisabled).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("writes a fresh workspace with strictly newer updatedAt and clears local state on success", async () => {
    const futureSnapshot = createEmptyWorkspace({
      now: () => Date.now() + 60_000,
      createId: () => "list-future",
    });
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({ snapshot: futureSnapshot, source: "v2" }),
    );
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    act(() => {
      result.current.dispatch({
        type: "ADD_TASK",
        id: "t1",
        listId: "list-future",
        title: "Keep or reset",
        now: futureSnapshot.updatedAt + 5,
      });
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.dispatch({
        type: "DELETE_TASK",
        taskId: "t1",
        now: futureSnapshot.updatedAt + 10,
        undoId: "u1",
      });
    });
    expect(result.current.state.undoEntry).not.toBeNull();

    let didReset = false;
    await act(async () => {
      didReset = await result.current.resetWorkspace();
    });

    expect(didReset).toBe(true);
    const resetArg = save.mock.lastCall?.[0];
    expect(resetArg).toBeDefined();
    expect(resetArg?.tasks).toEqual([]);
    expect(resetArg?.lists).toHaveLength(1);
    expect(resetArg?.updatedAt).toBeGreaterThan(futureSnapshot.updatedAt + 10);
    expect(result.current.state.undoEntry).toBeNull();
    expect(result.current.storageWarning).toBeNull();
    expect(result.current.recoverableDraft).toBeNull();
  });

  it("preserves existing state and disables persistence on UNSUPPORTED_SCHEMA reset failure", async () => {
    const initial = createEmptyWorkspace({ now: () => 10, createId: () => "list-1" });
    const withTask: WorkspaceSnapshotV2 = {
      ...initial,
      tasks: [
        {
          id: "t1",
          listId: "list-1",
          parentId: null,
          title: "Existing task",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 10,
          updatedAt: 10,
          completedAt: null,
        },
      ],
    };
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({ snapshot: withTask, source: "v2" }),
    );
    save.mockRejectedValueOnce(new StorageError("UNSUPPORTED_SCHEMA", "Newer schema"));

    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    let didReset = true;
    await act(async () => {
      didReset = await result.current.resetWorkspace();
    });

    expect(didReset).toBe(false);
    expect(result.current.persistence).toBe("disabled");
    expect(result.current.state.snapshot.tasks.map((t) => t.title)).toEqual(["Existing task"]);
    expect(result.current.storageWarning).toMatch(/newer version/i);
  });

  it("returns false and keeps workspace intact on QUOTA_EXCEEDED reset failure", async () => {
    const initial = createEmptyWorkspace({ now: () => 10, createId: () => "list-1" });
    const { repository, save } = createMockRepository(() =>
      Promise.resolve({ snapshot: initial, source: "v2" }),
    );
    save.mockRejectedValueOnce(new StorageError("QUOTA_EXCEEDED", "Quota full"));

    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    let didReset = true;
    await act(async () => {
      didReset = await result.current.resetWorkspace();
    });

    expect(didReset).toBe(false);
    expect(result.current.persistence).toBe("enabled");
    expect(result.current.state.snapshot.lists[0].id).toBe("list-1");
    expect(result.current.storageWarning).toMatch(/quota/i);
  });
});
