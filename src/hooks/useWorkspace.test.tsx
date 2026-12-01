import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { LoadWorkspaceResult, TaskRepository } from "../storage/TaskRepository";
import { useWorkspace } from "./useWorkspace";

function createMockRepository(load: () => Promise<LoadWorkspaceResult>) {
  const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<void>>(() => Promise.resolve());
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

  it("retries with 250/500/1000 ms backoff, then disables persistence with zero saves", async () => {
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
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(load).toHaveBeenCalledTimes(3);
    expect(result.current.isHydrating).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(load).toHaveBeenCalledTimes(4);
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
    expect(load).toHaveBeenCalledTimes(4);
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
});
