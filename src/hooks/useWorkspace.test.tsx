import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { LoadWorkspaceResult, TaskRepository } from "../storage/TaskRepository";
import { useWorkspace } from "./useWorkspace";

function createMockRepository(load: () => Promise<LoadWorkspaceResult>) {
  const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<void>>(() => Promise.resolve());
  const repository: TaskRepository = {
    load: vi.fn<() => Promise<LoadWorkspaceResult>>(load),
    save,
    subscribe: () => () => {},
  };
  return { repository, save };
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
