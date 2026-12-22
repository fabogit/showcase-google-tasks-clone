import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import App from "../App";
import { createEmptyWorkspace } from "../domain/schema";
import type { TaskEntity, WorkspaceSnapshotV2 } from "../domain/types";
import type { WorkspaceAction } from "../domain/workspaceReducer";
import {
  LocalStorageTaskRepository,
  WORKSPACE_V2_STORAGE_KEY,
} from "../storage/LocalStorageTaskRepository";
import {
  StorageError,
  type RemoteChangeListener,
  type SaveResult,
  type TaskRepository,
} from "../storage/TaskRepository";
import { createSharedStore, type SharedStore, type SimulatedTab } from "../test/sharedStorage";
import { useWorkspace } from "./useWorkspace";

const LIST = "list-1";

function task(id: string, overrides: Partial<TaskEntity> = {}): TaskEntity {
  return {
    id,
    listId: LIST,
    parentId: null,
    title: id,
    notes: "",
    dueDate: null,
    isCompleted: false,
    isStarred: false,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

function workspace(tasks: readonly TaskEntity[], updatedAt = 1): WorkspaceSnapshotV2 {
  return {
    ...createEmptyWorkspace({ now: () => 1, createId: () => LIST }),
    updatedAt,
    tasks,
  };
}

const start = workspace([task("a", { position: 0 }), task("b", { position: 1 })]);

/** A repository whose `save` and remote events the test drives by hand. */
async function setup(save: (snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>) {
  let emit: RemoteChangeListener | undefined;
  const saveMock = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(save);
  const repository: TaskRepository = {
    load: () => Promise.resolve({ snapshot: start, source: "v2" }),
    save: saveMock,
    subscribe: (listener) => {
      emit = listener;
      return () => {};
    },
  };
  const hook = renderHook(() => useWorkspace(repository));
  await waitFor(() => expect(hook.result.current.isHydrating).toBe(false));
  return {
    ...hook,
    save: saveMock,
    emit: (remote: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2 = start) =>
      act(() => emit?.(remote, base)),
    rawEmit: (remote: WorkspaceSnapshotV2, base: WorkspaceSnapshotV2 = start) =>
      emit?.(remote, base),
    dispatch: (action: WorkspaceAction) => act(() => hook.result.current.dispatch(action)),
  };
}

const kept = (snapshot: WorkspaceSnapshotV2): Promise<SaveResult> =>
  Promise.resolve({ snapshot, notices: [] });

const rename = (taskId: string, title: string, now: number): WorkspaceAction => ({
  type: "UPDATE_TASK",
  taskId,
  patch: { title },
  now,
});

describe("useWorkspace merging remote changes", () => {
  it("merges an event into unsaved local changes and writes the result", async () => {
    const { result, emit, dispatch, save } = await setup(kept);
    dispatch(rename("a", "A local", 5));
    save.mockClear();
    // The remote tab renamed b and (like the local one) started from `start`.
    const remote = workspace(
      [task("a", { position: 0 }), task("b", { position: 1, title: "B remote", updatedAt: 6 })],
      6,
    );

    emit(remote, start);

    const titles = result.current.state.snapshot.tasks.map((item) => item.title);
    expect(titles).toEqual(["A local", "B remote"]);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0]).toBe(result.current.state.snapshot);
  });

  it("adopts the remote snapshot as is, without writing it back, when nothing is unsaved", async () => {
    const { result, emit, save } = await setup(kept);
    const remote = workspace([task("a", { position: 0 }), task("n", { position: 1 })], 7);

    emit(remote, start);

    expect(result.current.state.snapshot).toBe(remote);
    await act(async () => {
      await Promise.resolve();
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("clears undo when a merge changes the shown state", async () => {
    const { result, emit, dispatch } = await setup(kept);
    dispatch({ type: "DELETE_TASK", taskId: "a", now: 5, undoId: "u1" });
    expect(result.current.state.undoEntry).not.toBeNull();

    emit(
      workspace(
        [task("a", { position: 0 }), task("b", { position: 1, title: "B2", updatedAt: 6 })],
        6,
      ),
    );

    expect(result.current.state.undoEntry).toBeNull();
  });

  describe("a remote change that the shown state already absorbs (merge result is the local snapshot)", () => {
    // Local deleted "a" (clock 7); the other tab starred it (clock 6). Deletion wins, so the screen
    // is unchanged.
    const starredElsewhere = workspace(
      [task("a", { position: 0, isStarred: true, updatedAt: 6 }), task("b", { position: 1 })],
      6,
    );

    it("clears undo anyway: it would restore a snapshot that does not descend from the store", async () => {
      const { result, emit, dispatch } = await setup(kept);
      dispatch({ type: "DELETE_TASK", taskId: "a", now: 7, undoId: "u1" });
      const shown = result.current.state.snapshot;

      emit(starredElsewhere);

      expect(result.current.state.snapshot).toBe(shown);
      expect(result.current.state.undoEntry).toBeNull();
    });

    it("writes the shown state, which is no longer the stored one", async () => {
      const { emit, dispatch, save } = await setup(kept);
      dispatch({ type: "DELETE_TASK", taskId: "a", now: 7, undoId: "u1" });
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

      emit(starredElsewhere);

      await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      expect(save.mock.calls[1]?.[0].tasks.map((item) => item.id)).toEqual(["b"]);
    });

    it("leaves undo alone when the remote text changed but its content did not", async () => {
      const { result, emit, dispatch, save } = await setup(kept);
      dispatch({ type: "DELETE_TASK", taskId: "a", now: 7, undoId: "u1" });
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

      emit(structuredClone(start));

      expect(result.current.state.undoEntry).not.toBeNull();
      await act(async () => {
        await Promise.resolve();
      });
      expect(save).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps undo when the save finds nothing to merge (same reference back)", async () => {
    const { result, dispatch, save } = await setup(kept);

    dispatch({ type: "DELETE_TASK", taskId: "a", now: 5, undoId: "u1" });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    expect(result.current.state.undoEntry).not.toBeNull();
    act(() => result.current.dispatch({ type: "UNDO" }));
    expect(result.current.state.snapshot.tasks.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("clears undo when a save merged another tab's changes in", async () => {
    const merged = workspace([task("b", { position: 0, title: "B remote", updatedAt: 6 })], 6);
    const { result, dispatch } = await setup(() =>
      Promise.resolve({ snapshot: merged, notices: [] }),
    );

    dispatch({ type: "DELETE_TASK", taskId: "a", now: 5, undoId: "u1" });

    await waitFor(() => expect(result.current.state.snapshot).toBe(merged));
    expect(result.current.state.undoEntry).toBeNull();
  });

  it("adopts what a save returns and does not write it again", async () => {
    const merged = workspace(
      [task("a", { position: 0, title: "A local" }), task("b", { position: 1, title: "B remote" })],
      9,
    );
    const { result, dispatch, save } = await setup(() =>
      Promise.resolve({ snapshot: merged, notices: [] }),
    );

    dispatch(rename("a", "A local", 5));

    await waitFor(() => expect(result.current.state.snapshot).toBe(merged));
    await act(async () => {
      await Promise.resolve();
    });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("shows the merge notices next to other warnings and clears them on dismiss", async () => {
    const merged = workspace([task("a")], 9);
    const notices = [
      { kind: "tasks-moved", fromListTitle: "Work", toListTitle: "My Tasks", count: 2 },
      { kind: "list-kept", listTitle: "Home" },
    ] as const;
    const { result, dispatch } = await setup(() => Promise.resolve({ snapshot: merged, notices }));

    dispatch(rename("a", "A2", 5));

    await waitFor(() => expect(result.current.storageWarning).not.toBeNull());
    expect(result.current.storageWarning).toBe(
      '2 tasks in "Work", a list deleted in another tab, were moved to "My Tasks". Two tabs deleted different lists at the same time: "Home" was kept so the workspace is never empty.',
    );

    act(() => result.current.dismissStorageWarning());
    expect(result.current.storageWarning).toBeNull();
  });

  it("uses the singular form for a single moved task", async () => {
    const notices = [
      { kind: "tasks-moved", fromListTitle: "Work", toListTitle: "My Tasks", count: 1 },
    ] as const;
    const { result, dispatch } = await setup(() =>
      Promise.resolve({ snapshot: workspace([task("a")], 9), notices }),
    );

    dispatch(rename("a", "A2", 5));

    await waitFor(() =>
      expect(result.current.storageWarning).toBe(
        '1 task in "Work", a list deleted in another tab, was moved to "My Tasks".',
      ),
    );
  });

  it("does not say a task moved onto a list of the same name", async () => {
    // Two tabs that both started from an empty store each have their own "My Tasks".
    const notices = [
      { kind: "tasks-moved", fromListTitle: "My Tasks", toListTitle: "My Tasks", count: 3 },
    ] as const;
    const { result, dispatch } = await setup(() =>
      Promise.resolve({ snapshot: workspace([task("a")], 9), notices }),
    );

    dispatch(rename("a", "A2", 5));

    await waitFor(() =>
      expect(result.current.storageWarning).toBe(
        '3 tasks in "My Tasks", a list deleted in another tab, were moved to another list also named "My Tasks".',
      ),
    );
  });

  it("derives the remotely deleted tasks from the merge result of a save too", async () => {
    const merged = workspace([task("b", { position: 0 })], 9);
    const { result, dispatch } = await setup(() =>
      Promise.resolve({ snapshot: merged, notices: [] }),
    );
    dispatch(rename("b", "B2", 5));
    await waitFor(() => expect(result.current.state.snapshot).toBe(merged));

    let rejected = false;
    act(() => {
      rejected = result.current.rejectEditOfRemotelyDeletedTask("a", { notes: "typed" });
    });

    expect(rejected).toBe(true);
    expect(result.current.storageWarning).toContain('"a" was deleted in another tab');
  });

  describe("a persistence-disabled session", () => {
    it("mirrors the store without merging or writing", async () => {
      let emit: RemoteChangeListener | undefined;
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(kept);
      const repository: TaskRepository = {
        load: () => Promise.resolve({ snapshot: start, source: "v2", persistence: "disabled" }),
        save,
        subscribe: (listener) => {
          emit = listener;
          return () => {};
        },
      };
      const { result } = renderHook(() => useWorkspace(repository));
      await waitFor(() => expect(result.current.isHydrating).toBe(false));
      act(() => result.current.dispatch(rename("a", "A local", 5)));
      const remote = workspace([task("n")], 9);

      act(() => emit?.(remote, start));

      expect(result.current.state.snapshot).toBe(remote);
      await act(async () => {
        await Promise.resolve();
      });
      expect(save).not.toHaveBeenCalled();
    });
  });

  describe("save failures that need a decision", () => {
    it("stops saving and says why when the store holds a newer schema", async () => {
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(
        (): Promise<SaveResult> => {
          throw new StorageError("UNSUPPORTED_SCHEMA", "newer");
        },
      );
      const { result, dispatch } = await setup(save);

      dispatch(rename("a", "A2", 5));
      await waitFor(() => expect(result.current.persistence).toBe("disabled"));
      expect(result.current.storageWarning).toContain("newer version of the app");

      dispatch(rename("a", "A3", 6));
      await act(async () => {
        await Promise.resolve();
      });
      expect(save).toHaveBeenCalledTimes(1);
    });

    it("keeps persistence enabled and explains a failed merge", async () => {
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(
        (): Promise<SaveResult> => {
          throw new StorageError("MERGE_FAILED", "boom");
        },
      );
      const { result, dispatch } = await setup(save);

      dispatch(rename("a", "A2", 5));

      await waitFor(() => expect(result.current.storageWarning).toContain("Could not merge"));
      expect(result.current.persistence).toBe("enabled");
    });

    it("falls back to the remote version, with a warning, when merging an event throws", async () => {
      const { result, emit, dispatch } = await setup(kept);
      dispatch(rename("a", "A local", 5)); // local differs from the base, so a real merge runs
      let reads = 0;
      const remote: WorkspaceSnapshotV2 = {
        ...workspace([task("n")], 9),
        get tasks() {
          reads += 1;
          if (reads === 1) {
            throw new Error("unreadable");
          }
          return [task("n")];
        },
      };

      emit(remote, start);

      expect(result.current.state.snapshot).toBe(remote);
      expect(result.current.storageWarning).toContain("could not be merged");
    });
  });

  describe("a save that is still pending while the tab changes", () => {
    it("replays the later edit on top of what the pending save merged in", async () => {
      const resolvers: ((result: SaveResult) => void)[] = [];
      const { result, dispatch, save } = await setup(
        () => new Promise<SaveResult>((resolve) => resolvers.push(resolve)),
      );

      dispatch(rename("a", "A local", 5));
      await waitFor(() => expect(resolvers).toHaveLength(1));
      const sent = save.mock.calls[0]?.[0];
      // While the first save is pending the user edits again.
      dispatch(rename("b", "B later", 6));
      expect(save).toHaveBeenCalledTimes(1); // saves never overlap: the second one waits

      // The first save comes back having merged a change made in another tab.
      const merged = workspace(
        [
          task("a", { position: 0, title: "A local", updatedAt: 5 }),
          task("b", { position: 1 }),
          task("remote", { position: 2, title: "Added elsewhere", createdAt: 4 }),
        ],
        8,
      );
      expect(sent).toBeDefined();
      await act(async () => {
        resolvers[0]?.({ snapshot: merged, notices: [] });
        await Promise.resolve();
      });

      const titles = result.current.state.snapshot.tasks.map((item) => item.title);
      expect(titles).toEqual(["A local", "B later", "Added elsewhere"]);
      // The rebased state differs from what the store holds, so it is written next.
      await waitFor(() => expect(resolvers.length).toBeGreaterThanOrEqual(2));
      const lastSent = save.mock.calls.at(-1)?.[0];
      expect(lastSent?.tasks.map((item) => item.title)).toEqual([
        "A local",
        "B later",
        "Added elsewhere",
      ]);
    });

    it("preserves a local action dispatched in the same tick as an in-flight save resolution", async () => {
      const resolvers: ((result: SaveResult) => void)[] = [];
      const { result, dispatch, save } = await setup(
        () => new Promise<SaveResult>((resolve) => resolvers.push(resolve)),
      );

      dispatch(rename("a", "A local", 5));
      await waitFor(() => expect(resolvers).toHaveLength(1));

      const merged = workspace(
        [
          task("a", { position: 0, title: "A local", updatedAt: 5 }),
          task("b", { position: 1 }),
          task("remote", { position: 2, title: "Added elsewhere", createdAt: 4 }),
        ],
        8,
      );

      // Dispatch and resolve in the same act() before passive effects flush.
      await act(async () => {
        result.current.dispatch(rename("b", "B same-tick", 6));
        resolvers[0]?.({ snapshot: merged, notices: [] });
        await Promise.resolve();
      });

      const titles = result.current.state.snapshot.tasks.map((item) => item.title);
      expect(titles).toEqual(["A local", "B same-tick", "Added elsewhere"]);
      await waitFor(() => expect(save.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(save.mock.calls.at(-1)?.[0].tasks.map((item) => item.title)).toEqual([
        "A local",
        "B same-tick",
        "Added elsewhere",
      ]);
    });
  });

  describe("reducer-queued merge invariants (#15) and persistLatest hardening", () => {
    it("preserves and merges a local action dispatched in the same tick before passive effects flush", async () => {
      const { result, rawEmit, save } = await setup(kept);
      const remote = workspace(
        [task("a", { position: 0 }), task("b", { position: 1, title: "B remote", updatedAt: 6 })],
        6,
      );

      // Both happen synchronously in one act() tick: no passive effect runs between them.
      act(() => {
        result.current.dispatch(rename("a", "A same-tick", 5));
        rawEmit(remote, start);
      });

      expect(result.current.state.snapshot.tasks.map((item) => item.title)).toEqual([
        "A same-tick",
        "B remote",
      ]);
      expect(result.current.state.undoEntry).toBeNull();
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save.mock.calls[0]?.[0].tasks.map((item) => item.title)).toEqual([
        "A same-tick",
        "B remote",
      ]);
    });

    it("clears undo and surfaces notices when save() returns the same snapshot with a merge notice (e.g. list-kept)", async () => {
      const twoLists: WorkspaceSnapshotV2 = {
        schemaVersion: 2,
        updatedAt: 1,
        lists: [
          { id: LIST, title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 1 },
          { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
        ],
        tasks: [],
      };
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>((snapshot) =>
        Promise.resolve({
          snapshot,
          notices: [{ kind: "list-kept", listTitle: "Work" }],
          merged: true,
        }),
      );
      const repository: TaskRepository = {
        load: () => Promise.resolve({ snapshot: twoLists, source: "v2" }),
        save,
        subscribe: () => () => {},
      };
      const { result } = renderHook(() => useWorkspace(repository));
      await waitFor(() => expect(result.current.isHydrating).toBe(false));

      act(() => {
        result.current.dispatch({
          type: "DELETE_LIST",
          listId: LIST,
          now: 6,
          undoId: "u-list",
        });
      });

      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(result.current.storageWarning).toContain('"Work" was kept'));
      expect(result.current.state.undoEntry).toBeNull();
    });

    it("clears undo when save() absorbed a concurrent change (saved === sent, merged: true, notices: [])", async () => {
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>((snapshot) =>
        Promise.resolve({ snapshot, notices: [], merged: true }),
      );
      const { result, dispatch } = await setup(save);

      dispatch({ type: "DELETE_TASK", taskId: "a", now: 7, undoId: "u1" });

      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(result.current.state.undoEntry).toBeNull());
    });

    it("does not duplicate merge notices under React StrictMode double reducer invocation", async () => {
      let emit: RemoteChangeListener | undefined;
      const twoLists: WorkspaceSnapshotV2 = {
        schemaVersion: 2,
        updatedAt: 1,
        lists: [
          { id: LIST, title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 1 },
          { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
        ],
        tasks: [task("a", { position: 0 })],
      };
      const mergedFromSave = {
        ...twoLists,
        updatedAt: 9,
        tasks: [task("a", { position: 0, title: "A strict", updatedAt: 5 })],
      };
      const saveNotices = [
        { kind: "tasks-moved", fromListTitle: "Work", toListTitle: "My Tasks", count: 1 },
      ] as const;
      const repository: TaskRepository = {
        load: () => Promise.resolve({ snapshot: twoLists, source: "v2" }),
        save: () =>
          Promise.resolve({ snapshot: mergedFromSave, notices: saveNotices, merged: true }),
        subscribe: (listener) => {
          emit = listener;
          return () => {};
        },
      };
      const wrapper = ({ children }: { children: ReactNode }) => (
        <StrictMode>{children}</StrictMode>
      );
      const { result } = renderHook(() => useWorkspace(repository), { wrapper });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));

      // 1) Exercise SYNC_REBASE_SAVED under StrictMode.
      act(() => {
        result.current.dispatch(rename("a", "A strict", 5));
      });
      await waitFor(() => expect(result.current.storageWarning).not.toBeNull());
      expect(result.current.storageWarning).toBe(
        '1 task in "Work", a list deleted in another tab, was moved to "My Tasks".',
      );

      // 2) Dismiss and exercise SYNC_MERGE_REMOTE under StrictMode too.
      act(() => {
        result.current.dismissStorageWarning();
      });
      expect(result.current.storageWarning).toBeNull();

      act(() => {
        result.current.dispatch({
          type: "ADD_TASK",
          id: "in-work",
          listId: "l2",
          title: "In Work",
          now: 10,
        });
      });
      const remoteDeletedWork: WorkspaceSnapshotV2 = {
        ...mergedFromSave,
        updatedAt: 11,
        lists: [twoLists.lists[0]],
      };
      act(() => {
        emit?.(remoteDeletedWork, mergedFromSave);
      });

      expect(result.current.storageWarning).toBe(
        '1 task in "Work", a list deleted in another tab, was moved to "My Tasks".',
      );
    });

    it("ignores an in-flight save that resolves after unmount", async () => {
      let resolveSave: ((result: SaveResult) => void) | undefined;
      let emit: RemoteChangeListener | undefined;
      const unsubscribe = vi.fn<() => void>();
      const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(
        () =>
          new Promise<SaveResult>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const repository: TaskRepository = {
        load: () => Promise.resolve({ snapshot: start, source: "v2" }),
        save,
        subscribe: (listener) => {
          emit = listener;
          return unsubscribe;
        },
      };
      const { result, unmount } = renderHook(() => useWorkspace(repository));
      await waitFor(() => expect(result.current.isHydrating).toBe(false));

      act(() => {
        result.current.dispatch(rename("a", "A local", 5));
      });
      await waitFor(() => expect(resolveSave).toBeDefined());
      // Queue another local edit while save #1 is in flight: if unmount didn't cancel the session,
      // resolving save #1 would dispatch SYNC_REBASE_SAVED and trigger save #2.
      act(() => {
        result.current.dispatch(rename("b", "B pending", 6));
      });
      expect(save).toHaveBeenCalledTimes(1);

      unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(emit).toBeTypeOf("function");

      await act(async () => {
        resolveSave?.({
          snapshot: workspace([task("n")], 99),
          notices: [{ kind: "list-kept", listTitle: "Should not appear" }],
          merged: true,
        });
        await Promise.resolve();
      });

      expect(save).toHaveBeenCalledTimes(1);
    });

    it("ignores a stale save rejection and late resolution from a replaced repository after activeRepository changes", async () => {
      let rejectOldSave: ((reason: unknown) => void) | undefined;
      let resolveOldSecondSave: ((result: SaveResult) => void) | undefined;
      let oldSaveCalls = 0;
      const oldRepo: TaskRepository = {
        load: () => Promise.resolve({ snapshot: start, source: "v2" }),
        save: () => {
          oldSaveCalls += 1;
          return oldSaveCalls === 1
            ? new Promise<SaveResult>((_resolve, reject) => {
                rejectOldSave = reject;
              })
            : new Promise<SaveResult>((resolve) => {
                resolveOldSecondSave = resolve;
              });
        },
        subscribe: () => () => {},
      };

      const newStart = workspace([task("x", { position: 0, title: "Fresh repo task" })], 10);
      const newSave = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(kept);
      const newRepo: TaskRepository = {
        load: () => Promise.resolve({ snapshot: newStart, source: "v2" }),
        save: newSave,
        subscribe: () => () => {},
      };

      const { result, rerender } = renderHook(({ repo }) => useWorkspace(repo), {
        initialProps: { repo: oldRepo },
      });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));

      act(() => {
        result.current.dispatch(rename("a", "A old", 5));
      });
      await waitFor(() => expect(rejectOldSave).toBeDefined());

      rerender({ repo: newRepo });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));
      expect(result.current.state.snapshot).toBe(newStart);

      await act(async () => {
        rejectOldSave?.(new StorageError("UNSUPPORTED_SCHEMA", "stale schema error"));
        await Promise.resolve();
      });

      expect(result.current.persistence).toBe("enabled");
      expect(result.current.storageWarning).toBeNull();
      expect(result.current.state.snapshot).toBe(newStart);

      // Now test a late resolve from another replaced repository.
      rerender({ repo: oldRepo });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));
      act(() => {
        result.current.dispatch(rename("a", "A before second swap", 7));
      });
      await waitFor(() => expect(resolveOldSecondSave).toBeDefined());

      rerender({ repo: newRepo });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));
      expect(result.current.state.snapshot).toBe(newStart);

      await act(async () => {
        resolveOldSecondSave?.({
          snapshot: workspace([task("stale", { title: "Stale resolved task" })], 99),
          notices: [{ kind: "list-kept", listTitle: "Stale kept list" }],
          merged: true,
        });
        await Promise.resolve();
      });

      expect(result.current.state.snapshot).toBe(newStart);
      expect(result.current.storageWarning).toBeNull();
      expect(newSave).not.toHaveBeenCalled();

      act(() => {
        result.current.dispatch(rename("x", "Updated fresh task", 11));
      });
      await waitFor(() => expect(newSave).toHaveBeenCalledTimes(1));
    });

    it("clears discardedDrafts when activeRepository changes and clears stale notices if the new repo fails to load", async () => {
      let emitFirst: RemoteChangeListener | undefined;
      const firstRepo: TaskRepository = {
        load: () => Promise.resolve({ snapshot: start, source: "v2" }),
        save: kept,
        subscribe: (listener) => {
          emitFirst = listener;
          return () => {};
        },
      };
      const failingRepo: TaskRepository = {
        load: () => Promise.reject(new Error("boom")),
        save: kept,
        subscribe: () => () => {},
      };

      const { result, rerender } = renderHook(({ repo }) => useWorkspace(repo), {
        initialProps: { repo: firstRepo },
      });
      await waitFor(() => expect(result.current.isHydrating).toBe(false));

      act(() => {
        emitFirst?.(workspace([task("b", { position: 1 })], 6), start);
      });
      act(() => {
        result.current.rejectEditOfRemotelyDeletedTask("a", { notes: "Draft from first repo" });
      });
      expect(result.current.recoverableDraft).toBe("Draft from first repo");

      vi.useFakeTimers();
      try {
        rerender({ repo: failingRepo });
        expect(result.current.isHydrating).toBe(true);
        expect(result.current.recoverableDraft).toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(result.current.isHydrating).toBe(false);
        expect(result.current.persistence).toBe("disabled");
        expect(result.current.recoverableDraft).toBeNull();
        expect(result.current.storageWarning).toContain("Failed to load saved tasks");
        expect(result.current.storageWarning).not.toContain("deleted in another tab");
      } finally {
        vi.useRealTimers();
      }
    });

    it("synchronously disables persistence on UNSUPPORTED_SCHEMA so following remote events mirror without saving", async () => {
      let rejectSave: ((reason: unknown) => void) | undefined;
      const { result, dispatch, rawEmit, save } = await setup(
        () =>
          new Promise<SaveResult>((_resolve, reject) => {
            rejectSave = reject;
          }),
      );

      dispatch(rename("a", "A local", 5));
      await waitFor(() => expect(rejectSave).toBeDefined());

      const remote = workspace([task("n", { title: "Newer schema fallback" })], 20);
      await act(async () => {
        rejectSave?.(new StorageError("UNSUPPORTED_SCHEMA", "newer"));
        await Promise.resolve();
        rawEmit(remote, start);
      });

      expect(result.current.persistence).toBe("disabled");
      expect(result.current.state.snapshot).toBe(remote);
      expect(result.current.storageWarning).toContain("newer version of the app");
      expect(save).toHaveBeenCalledTimes(1);
    });
  });
});

describe("in-flight save rebase and deferred remote event races (#23)", () => {
  it("does not regress persistedSnapshot or trigger a spurious save when saved === sent resolves after a remote update", async () => {
    const resolvers: ((result: SaveResult) => void)[] = [];
    const { result, dispatch, rawEmit, save } = await setup(
      () => new Promise<SaveResult>((resolve) => resolvers.push(resolve)),
    );

    dispatch(rename("a", "A local", 5));
    await waitFor(() => expect(resolvers).toHaveLength(1));
    const sent = save.mock.calls[0]?.[0];
    expect(sent).toBeDefined();

    // Tab B already observed S1 and wrote S2_remote descending from it.
    const remoteS2 = workspace(
      [
        task("a", { position: 0, title: "A local", updatedAt: 5 }),
        task("b", { position: 1, title: "B remote", updatedAt: 6 }),
      ],
      6,
    );
    act(() => {
      rawEmit(remoteS2, start);
    });
    expect(result.current.state.snapshot).toBe(remoteS2);

    // Now the stale save(S1) resolves with saved === sent.
    await act(async () => {
      resolvers[0]?.({ snapshot: sent!, notices: [] });
      await Promise.resolve();
    });

    expect(result.current.state.snapshot).toBe(remoteS2);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("does not loop saves when an equivalent remote clone arrives while save() is in flight", async () => {
    const resolvers: ((result: SaveResult) => void)[] = [];
    const { result, dispatch, rawEmit, save } = await setup(
      () => new Promise<SaveResult>((resolve) => resolvers.push(resolve)),
    );

    dispatch(rename("a", "A local", 5));
    await waitFor(() => expect(resolvers).toHaveLength(1));
    const sent = save.mock.calls[0]?.[0];
    expect(sent).toBeDefined();

    act(() => {
      rawEmit(structuredClone(start), start);
    });

    await act(async () => {
      resolvers[0]?.({ snapshot: sent!, notices: [] });
      await Promise.resolve();
    });

    expect(result.current.state.snapshot).toBe(sent);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("prevents ABA rollback and drops stale notices when saved !== sent resolves after a value-equivalent cloned-base remote event", async () => {
    const initialA = workspace([
      task("a", { position: 0, title: "A", updatedAt: 1 }),
      task("b", { position: 1, title: "b", updatedAt: 1 }),
    ]);
    const resolvers: ((result: SaveResult) => void)[] = [];
    let emit: RemoteChangeListener | undefined;
    const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(
      () => new Promise<SaveResult>((resolve) => resolvers.push(resolve)),
    );
    const repository: TaskRepository = {
      load: () => Promise.resolve({ snapshot: initialA, source: "v2" }),
      save,
      subscribe: (listener) => {
        emit = listener;
        return () => {};
      },
    };
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    act(() => {
      result.current.dispatch(rename("b", "B local", 5));
    });
    await waitFor(() => expect(resolvers).toHaveLength(1));

    // Tab B changed "B" -> "A" at t=20 and emitted with a cloned copy of initialA as base.
    const remoteR2 = workspace(
      [
        task("a", { position: 0, title: "A", updatedAt: 20 }),
        task("b", { position: 1, title: "b", updatedAt: 1 }),
      ],
      20,
    );
    act(() => {
      emit?.(remoteR2, structuredClone(initialA));
    });
    expect(result.current.state.snapshot.tasks[0]).toMatchObject({ title: "A", updatedAt: 20 });

    // Stale save(S1) resolves with M1 where a was "B" at t=10 plus a stale notice.
    const mergedM1 = workspace(
      [
        task("a", { position: 0, title: "B", updatedAt: 10 }),
        task("b", { position: 1, title: "B local", updatedAt: 5 }),
      ],
      10,
    );
    await act(async () => {
      resolvers[0]?.({
        snapshot: mergedM1,
        notices: [{ kind: "list-kept", listTitle: "Stale list" }],
        merged: true,
      });
      await Promise.resolve();
    });

    expect(result.current.state.snapshot.tasks[0]).toMatchObject({ title: "A", updatedAt: 20 });
    expect(result.current.state.snapshot.tasks[1]).toMatchObject({
      title: "B local",
      updatedAt: 5,
    });
    expect(result.current.storageWarning).toBeNull();
    // Follow-up save persists the newer merged state rather than rolling back to "B".
    await waitFor(() => expect(save.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(save.mock.calls.at(-1)?.[0].tasks[0]).toMatchObject({ title: "A", updatedAt: 20 });
  });

  it("defers a misaligned remote event whose base already advanced during an in-flight save until save() settles", async () => {
    const initialA = workspace([
      task("a", { position: 0, title: "A", updatedAt: 1 }),
      task("b", { position: 1, title: "b", updatedAt: 1 }),
    ]);
    const mergedM1 = workspace(
      [
        task("a", { position: 0, title: "B", updatedAt: 10 }),
        task("b", { position: 1, title: "b", updatedAt: 1 }),
      ],
      10,
    );
    let resolveSave: ((result: SaveResult) => void) | undefined;
    let emit: RemoteChangeListener | undefined;
    const save = vi.fn<(snapshot: WorkspaceSnapshotV2) => Promise<SaveResult>>(
      () =>
        new Promise<SaveResult>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const repository: TaskRepository = {
      load: () => Promise.resolve({ snapshot: initialA, source: "v2" }),
      save,
      subscribe: (listener) => {
        emit = listener;
        return () => {};
      },
    };
    const { result } = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(result.current.isHydrating).toBe(false));

    // Local edit keeps task a as "A" while changing task b to "B local".
    act(() => {
      result.current.dispatch(rename("b", "B local", 5));
    });
    await waitFor(() => expect(resolveSave).toBeDefined());

    // Simulate LocalStorageTaskRepository advancing its internal base to M1 before resolving,
    // followed by a remote storage event based on M1 that only edits task b (keeping a: "B").
    const remoteR2 = workspace(
      [
        task("a", { position: 0, title: "B", updatedAt: 10 }),
        task("b", { position: 1, title: "B remote", updatedAt: 15 }),
      ],
      15,
    );
    act(() => {
      emit?.(remoteR2, mergedM1);
    });

    // Event is deferred while save(S1) is still in flight.
    expect(result.current.state.snapshot.tasks[0]?.title).toBe("A");
    expect(result.current.state.snapshot.tasks[1]?.title).toBe("B local");

    await act(async () => {
      resolveSave?.({ snapshot: mergedM1, notices: [], merged: true });
      await Promise.resolve();
    });

    // After save(S1) commits M1, deferred (R2, M1) flushes cleanly: "B" is preserved, never overwritten by stale "A".
    expect(result.current.state.snapshot.tasks[0]).toMatchObject({ title: "B", updatedAt: 10 });
    expect(result.current.state.snapshot.tasks[1]).toMatchObject({
      title: "B remote",
      updatedAt: 15,
    });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flushes buffered deferred remote events even when the in-flight save() rejects", async () => {
    let rejectSave: ((reason: unknown) => void) | undefined;
    const { result, dispatch, rawEmit } = await setup(
      () =>
        new Promise<SaveResult>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );

    dispatch(rename("a", "A local", 5));
    await waitFor(() => expect(rejectSave).toBeDefined());

    const otherBase = workspace([
      task("a", { position: 0, title: "A other", updatedAt: 2 }),
      task("b", { position: 1, title: "b", updatedAt: 1 }),
    ]);
    const deferredRemote = workspace(
      [
        task("a", { position: 0, title: "A other", updatedAt: 2 }),
        task("b", { position: 1, title: "B deferred", updatedAt: 12 }),
      ],
      12,
    );
    act(() => {
      rawEmit(deferredRemote, otherBase);
    });

    // Still deferred until save() rejects.
    expect(result.current.state.snapshot.tasks[1]?.title).toBe("b");

    await act(async () => {
      rejectSave?.(new StorageError("QUOTA_EXCEEDED", "full"));
      await Promise.resolve();
    });

    expect(result.current.storageWarning).toContain("Storage quota exceeded");
    expect(result.current.state.snapshot.tasks[1]?.title).toBe("B deferred");
  });

  it("aborts pre-save microtask when an aligned remote event arrives before activeRepository.save() starts", async () => {
    const { result, rawEmit, save } = await setup(kept);
    const remote = workspace(
      [task("a", { position: 0 }), task("b", { position: 1, title: "B remote", updatedAt: 6 })],
      6,
    );

    // Synchronous act() commits the local edit and schedules persistLatest as a microtask.
    // A second synchronous act() delivers the aligned remote event before save() starts.
    act(() => {
      result.current.dispatch(rename("a", "A local", 5));
    });
    expect(save).not.toHaveBeenCalled();
    act(() => {
      rawEmit(remote, start);
    });

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0].tasks.map((item) => item.title)).toEqual([
      "A local",
      "B remote",
    ]);
    expect(result.current.state.snapshot.tasks.map((item) => item.title)).toEqual([
      "A local",
      "B remote",
    ]);
  });

  it("preserves editor draft warning and Copy button on back-to-back remote events (delete T1 then edit T2)", async () => {
    const user = userEvent.setup();
    const initial = workspace([
      task("t1", { position: 0, title: "Task one", updatedAt: 1 }),
      task("t2", { position: 1, title: "Task two", updatedAt: 1 }),
    ]);
    let emit: RemoteChangeListener | undefined;
    const repository: TaskRepository = {
      load: () => Promise.resolve({ snapshot: initial, source: "v2" }),
      save: kept,
      subscribe: (listener) => {
        emit = listener;
        return () => {};
      },
    };

    render(<App repository={repository} />);
    expect(await screen.findByText("Task one")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: 'Edit task "Task one"' }));
    await user.type(screen.getByLabelText("Task notes"), "Unsaved recovery draft");

    const deletedT1 = workspace([task("t2", { position: 0, title: "Task two", updatedAt: 1 })], 5);
    const editedT2 = workspace(
      [task("t2", { position: 0, title: "Task two edited", updatedAt: 6 })],
      6,
    );

    // Emit both remote events back-to-back before unmount cleanup flushes the editor draft.
    act(() => {
      emit?.(deletedT1, initial);
      emit?.(editedT2, deletedT1);
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent('"Task one" was deleted in another tab');
    expect(screen.getByRole("button", { name: "Copy discarded changes" })).toBeInTheDocument();
  });
});

describe("two tabs sharing one storage", () => {
  const KEY = WORKSPACE_V2_STORAGE_KEY;

  async function openTab(shared: SharedStore) {
    const tab: SimulatedTab = shared.createTab();
    const repository = new LocalStorageTaskRepository({
      storage: tab.storage,
      eventTarget: tab.eventTarget,
    });
    const hook = renderHook(() => useWorkspace(repository));
    await waitFor(() => expect(hook.result.current.isHydrating).toBe(false));
    return {
      tab,
      hook,
      get snapshot() {
        return hook.result.current.state.snapshot;
      },
      // Async: lets the save that the change triggers run, as it would in a real tab.
      dispatch: (action: WorkspaceAction) =>
        act(async () => {
          hook.result.current.dispatch(action);
        }),
    };
  }

  async function openTwoTabs(initial: WorkspaceSnapshotV2 = start) {
    const shared = createSharedStore(KEY);
    shared.seed(KEY, JSON.stringify(initial));
    return { shared, one: await openTab(shared), two: await openTab(shared) };
  }

  /** Delivers events until the tabs go quiet; fails if they keep writing to each other. */
  async function settle(shared: SharedStore, ...tabs: SimulatedTab[]) {
    for (let round = 0; round < 20; round += 1) {
      const writesBefore = shared.allWrites.length;
      await act(async () => {
        for (const tab of tabs) {
          tab.deliverEvents();
        }
        await Promise.resolve();
      });
      if (
        tabs.every((tab) => tab.pendingEvents.length === 0) &&
        shared.allWrites.length === writesBefore
      ) {
        return;
      }
    }
    throw new Error("The tabs never went quiet: they keep writing to each other (ping-pong).");
  }

  it("converges on the union of edits made in both tabs before either event arrived", async () => {
    const { shared, one, two } = await openTwoTabs();

    await one.dispatch(rename("a", "A from one", 5));
    await two.dispatch({
      type: "UPDATE_TASK",
      taskId: "b",
      patch: { notes: "B from two" },
      now: 6,
    });
    await settle(shared, one.tab, two.tab);

    const expected = [
      ["a", "A from one", ""],
      ["b", "b", "B from two"],
    ];
    const view = (snapshot: WorkspaceSnapshotV2) =>
      snapshot.tasks.map((item) => [item.id, item.title, item.notes]);
    expect(view(one.snapshot)).toEqual(expected);
    expect(view(two.snapshot)).toEqual(expected);
    expect(JSON.parse(shared.read(KEY) ?? "null")).toEqual(one.snapshot);
    expect(one.snapshot).toEqual(two.snapshot);
  });

  it("does not ping-pong: a merge is written once and the other tab adopts it silently", async () => {
    const { shared, one, two } = await openTwoTabs();

    await one.dispatch(rename("a", "A from one", 5));
    await two.dispatch(rename("b", "B from two", 6));
    // One write per tab so far; settling must add at most the merge of the tab that lost the race.
    expect(shared.allWrites).toHaveLength(2);
    await settle(shared, one.tab, two.tab);

    expect(shared.allWrites.length).toBeLessThanOrEqual(3);
  });

  it("a tab with nothing unsaved just adopts the other tab's write", async () => {
    const { shared, one, two } = await openTwoTabs();

    await one.dispatch(rename("a", "A from one", 5));
    await settle(shared, one.tab, two.tab);

    expect(shared.allWrites).toHaveLength(1);
    expect(two.snapshot).toEqual(one.snapshot);
    expect(two.snapshot.tasks[0]?.title).toBe("A from one");
  });

  it("keeps converging over a sequence of concurrent edits", async () => {
    const { shared, one, two } = await openTwoTabs();

    for (let step = 0; step < 4; step += 1) {
      await one.dispatch(rename("a", `A ${step}`, 10 + step));
      await two.dispatch({ type: "TOGGLE_TASK_STARRED", taskId: "b", now: 20 + step });
      await one.dispatch({
        type: "ADD_TASK",
        id: `n1-${step}`,
        listId: LIST,
        title: `one ${step}`,
        now: 30 + step,
      });
      await two.dispatch({
        type: "ADD_TASK",
        id: `n2-${step}`,
        listId: LIST,
        title: `two ${step}`,
        now: 30 + step,
      });
      await settle(shared, one.tab, two.tab);

      expect(one.snapshot).toEqual(two.snapshot);
    }
    expect(one.snapshot.tasks).toHaveLength(2 + 8);
  });

  it("a task deleted in one tab and edited in the other is deleted in both", async () => {
    const { shared, one, two } = await openTwoTabs();

    await one.dispatch({ type: "DELETE_TASK", taskId: "a", now: 5, undoId: "u1" });
    await two.dispatch(rename("a", "A edited", 6));
    await settle(shared, one.tab, two.tab);

    expect(one.snapshot.tasks.map((item) => item.id)).toEqual(["b"]);
    expect(two.snapshot).toEqual(one.snapshot);
  });

  it("a list deleted in one tab while the other adds tasks to it: tasks move to the first list, with a notice", async () => {
    const twoLists: WorkspaceSnapshotV2 = {
      ...start,
      lists: [
        ...start.lists,
        { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
      ],
    };
    const { shared, one, two } = await openTwoTabs(twoLists);

    await one.dispatch({ type: "DELETE_LIST", listId: "l2", now: 5, undoId: "u1" });
    await two.dispatch({ type: "ADD_TASK", id: "n", listId: "l2", title: "New in Work", now: 6 });
    await settle(shared, one.tab, two.tab);

    for (const tab of [one, two]) {
      expect(tab.snapshot.lists.map((item) => item.id)).toEqual([LIST]);
      expect(tab.snapshot.tasks.find((item) => item.id === "n")?.listId).toBe(LIST);
    }
    expect(one.snapshot).toEqual(two.snapshot);
    // The tab that performed the merge says so (which one that is depends on who wrote last).
    const warnings = [one, two].map((tab) => tab.hook.result.current.storageWarning);
    expect(warnings.filter((text) => text?.includes("a list deleted in another tab"))).toHaveLength(
      1,
    );
  });

  it("undo after a remote change that deletion absorbed cannot bring back what the other tab wrote away", async () => {
    // Found in review. Tab two deletes "a" but its write fails; tab one stars "a" and saves;
    // tab two receives the event (deletion wins, so its screen does not change), undoes, and
    // edits "b". Undo used to restore a snapshot unrelated to the store, and the next save took
    // the repository's fast path and overwrote tab one's star without merging.
    const { shared, one, two } = await openTwoTabs();
    const failOnce = vi.spyOn(two.tab.storage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    await two.dispatch({ type: "DELETE_TASK", taskId: "a", now: 7, undoId: "u1" });
    failOnce.mockRestore();
    expect(JSON.parse(shared.read(KEY) ?? "null")).toEqual(start);

    await one.dispatch({ type: "TOGGLE_TASK_STARRED", taskId: "a", now: 6 });
    await settle(shared, one.tab, two.tab);

    // Deletion wins everywhere, undo is gone, and the deletion reached the store.
    expect(two.hook.result.current.state.undoEntry).toBeNull();
    await two.dispatch({ type: "UNDO" });
    expect(two.snapshot.tasks.map((item) => item.id)).toEqual(["b"]);

    await two.dispatch(rename("b", "B2", 8));
    await settle(shared, one.tab, two.tab);

    const expected = [["b", "B2"]];
    const view = (snapshot: WorkspaceSnapshotV2) =>
      snapshot.tasks.map((item) => [item.id, item.title]);
    expect(view(JSON.parse(shared.read(KEY) ?? "null"))).toEqual(expected);
    expect(view(one.snapshot)).toEqual(expected);
    expect(view(two.snapshot)).toEqual(expected);
  });

  it("a remote deletion of the task being edited is still detected through the merge", async () => {
    const { shared, one, two } = await openTwoTabs();

    await one.dispatch({ type: "DELETE_TASK", taskId: "a", now: 5, undoId: "u1" });
    await settle(shared, one.tab, two.tab);

    let rejected = false;
    act(() => {
      rejected = two.hook.result.current.rejectEditOfRemotelyDeletedTask("a", { notes: "draft" });
    });
    expect(rejected).toBe(true);
    expect(two.hook.result.current.recoverableDraft).toBe("draft");
  });

  it("surfaces list-kept notice and clears undo when two tabs concurrently delete the last two lists", async () => {
    const twoLists: WorkspaceSnapshotV2 = {
      ...start,
      lists: [
        ...start.lists,
        { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
      ],
      tasks: [],
    };
    const { shared, one, two } = await openTwoTabs(twoLists);

    await one.dispatch({ type: "DELETE_LIST", listId: LIST, now: 5, undoId: "u-one" });
    await two.dispatch({ type: "DELETE_LIST", listId: "l2", now: 6, undoId: "u-two" });

    // Tab two merged over tab one's deletion: repair() kept base.lists[0] ("My Tasks"), so
    // `saved === sent`, the list-kept notice is still surfaced, and undoEntry is cleared.
    expect(two.hook.result.current.storageWarning).toContain('"My Tasks" was kept');
    expect(two.hook.result.current.state.undoEntry).toBeNull();

    await settle(shared, one.tab, two.tab);
    expect(one.snapshot).toEqual(two.snapshot);
    expect(two.snapshot.lists.map((list) => list.id)).toEqual([LIST]);
  });

  it("converges two tabs to the fresh workspace when one tab calls resetWorkspace", async () => {
    const { shared, one, two } = await openTwoTabs();

    let didReset = false;
    await act(async () => {
      didReset = await one.hook.result.current.resetWorkspace();
    });
    expect(didReset).toBe(true);

    await settle(shared, one.tab, two.tab);

    expect(one.snapshot.tasks).toEqual([]);
    expect(two.snapshot.tasks).toEqual([]);
    expect(one.snapshot.lists).toEqual(two.snapshot.lists);
    expect(one.snapshot.lists).toHaveLength(1);
  });

  it("converges both tabs to the imported task on a concurrent same-ID conflict", async () => {
    const base: WorkspaceSnapshotV2 = {
      ...createEmptyWorkspace({ now: () => 100, createId: () => LIST }),
      updatedAt: 100,
      tasks: [task("a", { title: "Original A", updatedAt: 100 })],
    };
    const oldBackup: WorkspaceSnapshotV2 = {
      ...createEmptyWorkspace({ now: () => 50, createId: () => LIST }),
      updatedAt: 50,
      tasks: [task("a", { title: "Imported title", updatedAt: 50 })],
    };
    const { shared, one, two } = await openTwoTabs(base);

    // "Imported title" < "Tab B title" so resolveByRecency only picks the import via effectiveNow.
    await two.dispatch(rename("a", "Tab B title", 120));
    await one.dispatch({
      type: "REPLACE_WORKSPACE",
      snapshot: oldBackup,
      now: 150,
      undoId: "u-import",
    });
    await settle(shared, one.tab, two.tab);

    expect(one.snapshot).toEqual(two.snapshot);
    expect(JSON.parse(shared.read(KEY) ?? "null")).toEqual(one.snapshot);
    expect(one.snapshot.tasks.find((item) => item.id === "a")).toMatchObject({
      title: "Imported title",
      updatedAt: 150,
    });
    expect(two.snapshot.tasks.find((item) => item.id === "a")).toMatchObject({
      title: "Imported title",
      updatedAt: 150,
    });
  });

  it("skips queued reset if an in-flight save fails with UNSUPPORTED_SCHEMA", async () => {
    let rejectFirstSave: ((reason?: unknown) => void) | undefined;
    const { result, dispatch, save } = await setup(
      () =>
        new Promise<SaveResult>((_resolve, reject) => {
          rejectFirstSave = reject;
        }),
    );

    dispatch(rename("a", "Pending edit", 10));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    let resetPromise: Promise<boolean> | undefined;
    act(() => {
      resetPromise = result.current.resetWorkspace();
    });

    await act(async () => {
      rejectFirstSave?.(new StorageError("UNSUPPORTED_SCHEMA", "Newer schema"));
      const didReset = await resetPromise;
      expect(didReset).toBe(false);
    });

    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.persistence).toBe("disabled");
  });

  it("adopts repository merge result and clears stale mergeNotices on resetWorkspace", async () => {
    const mergedFromRepo = workspace(
      [task("concurrent", { title: "Concurrent", updatedAt: 50 })],
      50,
    );
    const { result, emit, dispatch, save } = await setup(kept);

    // Seed a real pre-reset merge notice: add l2, then locally delete l2 while remote adds c to l2.
    const twoLists: WorkspaceSnapshotV2 = {
      ...start,
      lists: [
        ...start.lists,
        { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
      ],
    };
    emit(twoLists, start);
    dispatch({ type: "DELETE_LIST", listId: "l2", now: 5, undoId: "u-del" });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    const remoteAddedToDeletedList = workspace(
      [task("a", { position: 0 }), task("b", { position: 1 }), task("c", { listId: "l2" })],
      10,
    );
    const remoteTwoLists: WorkspaceSnapshotV2 = {
      ...remoteAddedToDeletedList,
      lists: twoLists.lists,
    };
    emit(remoteTwoLists, twoLists);
    expect(result.current.storageWarning).toContain("moved to");

    save.mockResolvedValueOnce({
      snapshot: mergedFromRepo,
      notices: [{ kind: "list-kept", listTitle: "My Tasks" }],
      merged: true,
    });

    let didReset = false;
    await act(async () => {
      didReset = await result.current.resetWorkspace();
    });

    expect(didReset).toBe(true);
    expect(result.current.state.snapshot).toEqual(mergedFromRepo);
    expect(result.current.storageWarning).toContain('"My Tasks" was kept');
    expect(result.current.storageWarning).not.toContain("moved to");
  });

  it("does not corrupt persistedSnapshot when an aligned remote event fires while reset save is in flight", async () => {
    let resolveReset: ((value: SaveResult) => void) | undefined;
    const { result, rawEmit, save } = await setup(
      () =>
        new Promise<SaveResult>((resolve) => {
          resolveReset = resolve;
        }),
    );

    const alignedRemote = workspace([task("a", { title: "Aligned remote", updatedAt: 5 })], 5);
    let resetPromise: Promise<boolean> | undefined;
    act(() => {
      resetPromise = result.current.resetWorkspace();
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    // Aligned pre-save event (base === start) must NOT be deferred behind SYNC_RESET_SUCCEEDED.
    act(() => {
      rawEmit(alignedRemote, start);
    });

    const freshSaved = save.mock.calls[0][0];
    await act(async () => {
      resolveReset?.({ snapshot: freshSaved, notices: [] });
      const didReset = await resetPromise;
      expect(didReset).toBe(true);
    });

    // Final state holds the reset snapshot, not the earlier aligned remote snapshot.
    expect(result.current.state.snapshot).toEqual(freshSaved);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("defers a misaligned post-reset remote event and drains it after SYNC_RESET_SUCCEEDED", async () => {
    let resolveReset: ((value: SaveResult) => void) | undefined;
    const { result, rawEmit, save } = await setup(
      () =>
        new Promise<SaveResult>((resolve) => {
          resolveReset = resolve;
        }),
    );

    let resetPromise: Promise<boolean> | undefined;
    act(() => {
      resetPromise = result.current.resetWorkspace();
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    const freshSaved = save.mock.calls[0][0];
    const postResetRemote: WorkspaceSnapshotV2 = {
      ...freshSaved,
      updatedAt: freshSaved.updatedAt + 10,
      tasks: [
        task("after-reset", {
          listId: freshSaved.lists[0].id,
          title: "After reset",
          createdAt: freshSaved.updatedAt + 10,
          updatedAt: freshSaved.updatedAt + 10,
        }),
      ],
    };

    // Misaligned event (base === freshSaved !== start) must be deferred until after reset commits.
    act(() => {
      rawEmit(postResetRemote, freshSaved);
    });
    expect(result.current.state.snapshot.tasks.map((t) => t.id)).toEqual(["a", "b"]);

    await act(async () => {
      resolveReset?.({ snapshot: freshSaved, notices: [] });
      const didReset = await resetPromise;
      expect(didReset).toBe(true);
    });

    expect(result.current.state.snapshot.tasks.map((t) => t.title)).toEqual(["After reset"]);
  });

  it("clears remotelyDeletedTasks when REPLACE_WORKSPACE restores a previously deleted task id", async () => {
    const { result, emit, dispatch, save } = await setup(kept);

    // Tab B deletes task "a".
    const deletedA = workspace([task("b", { position: 0 })], 10);
    emit(deletedA, start);

    // Confirm "a" is tracked as remotely deleted.
    let rejectedBefore = false;
    act(() => {
      rejectedBefore = result.current.rejectEditOfRemotelyDeletedTask("a", { title: "Lost draft" });
    });
    expect(rejectedBefore).toBe(true);

    // User imports a backup containing task "a" via REPLACE_WORKSPACE.
    const backupWithA = workspace([task("a", { title: "Restored A", updatedAt: 1 })], 1);
    dispatch({
      type: "REPLACE_WORKSPACE",
      snapshot: backupWithA,
      now: 20,
      undoId: "undo-import",
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    // Subsequent edit on "a" must succeed (no stale remotelyDeletedTasks poisoning).
    let rejectedAfter = true;
    act(() => {
      rejectedAfter = result.current.rejectEditOfRemotelyDeletedTask("a", { title: "New title" });
    });
    expect(rejectedAfter).toBe(false);

    dispatch({
      type: "UPDATE_TASK",
      taskId: "a",
      patch: { title: "Edited restored A" },
      now: 25,
    });
    expect(result.current.state.snapshot.tasks.find((item) => item.id === "a")?.title).toBe(
      "Edited restored A",
    );
  });

  it("increments persistVersion when loads, saves, and merges settle", async () => {
    const { result, emit, dispatch, save } = await setup(kept);
    const versionAfterLoad = result.current.persistVersion;
    expect(versionAfterLoad).toBeGreaterThan(0);

    dispatch(rename("a", "Local rename", 5));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.persistVersion).toBeGreaterThan(versionAfterLoad));

    const versionAfterSave = result.current.persistVersion;
    const remote = workspace(
      [
        task("a", { title: "Local rename", updatedAt: 5 }),
        task("b", { title: "Remote B", updatedAt: 8 }),
      ],
      8,
    );
    emit(remote, result.current.state.snapshot);
    expect(result.current.persistVersion).toBeGreaterThan(versionAfterSave);
  });
});
