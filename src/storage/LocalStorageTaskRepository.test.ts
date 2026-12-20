import { describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import type { TaskEntity, WorkspaceSnapshotV2 } from "../domain/types";
import { createSharedStore, type SimulatedTab } from "../test/sharedStorage";
import {
  LocalStorageTaskRepository,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "./LocalStorageTaskRepository";
import { StorageError, type RemoteChangeListener } from "./TaskRepository";

function createMemoryStorage(initial?: Record<string, string>): Storage {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("LocalStorageTaskRepository", () => {
  it("loads a fresh workspace when storage is empty", async () => {
    const storage = createMemoryStorage();
    const repo = new LocalStorageTaskRepository({
      storage,
      now: () => 100,
      createId: () => "list-1",
    });

    const result = await repo.load();
    expect(result.source).toBe("fresh");
    expect(result.warning).toBeUndefined();
    expect(result.snapshot.lists).toHaveLength(1);
  });

  it("recovers safely with warning when JSON in storage is corrupted", async () => {
    const storage = createMemoryStorage({
      [WORKSPACE_V2_STORAGE_KEY]: "{not-valid-json",
    });

    const repo = new LocalStorageTaskRepository({
      storage,
      now: () => 300,
      createId: () => "fresh-list",
    });

    const result = await repo.load();
    expect(result.source).toBe("fresh");
    expect(result.warning).toBeTruthy();
  });

  describe("unreadable v2 payload protection", () => {
    const BACKUP_KEY = `${WORKSPACE_V2_BACKUP_KEY_PREFIX}300`;

    function createRepo(storage: Storage) {
      return new LocalStorageTaskRepository({
        storage,
        now: () => 300,
        createId: () => "fresh-list",
      });
    }

    it("backs up corrupt JSON before falling back and names the backup key", async () => {
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{not-valid-json" });

      const result = await createRepo(storage).load();

      expect(result.source).toBe("fresh");
      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(result.warning).toContain(BACKUP_KEY);
      expect(storage.getItem(BACKUP_KEY)).toBe("{not-valid-json");
    });

    it("creates a single backup across repeated loads of the same corrupt payload", async () => {
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{not-valid-json" });
      const backupKeys = () =>
        Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((key) =>
          key?.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX),
        );

      const first = await createRepo(storage).load();
      expect(first.source).toBe("fresh");
      expect(backupKeys()).toEqual([BACKUP_KEY]);
      // The fresh workspace replaced the unreadable payload straight away.
      expect(JSON.parse(storage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "null")).toMatchObject({
        schemaVersion: 2,
      });

      let later = 400;
      const second = await new LocalStorageTaskRepository({
        storage,
        now: () => (later += 100),
        createId: () => "other-list",
      }).load();
      expect(second.source).toBe("v2");
      expect(second.snapshot.lists[0].id).toBe("fresh-list");
      expect(backupKeys()).toEqual([BACKUP_KEY]);
      expect(storage.getItem(BACKUP_KEY)).toBe("{not-valid-json");
    });

    it("warns when the fresh workspace cannot be persisted after a successful backup", async () => {
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{broken" });
      const originalSetItem = storage.setItem.bind(storage);
      storage.setItem = (key, value) => {
        if (key === WORKSPACE_V2_STORAGE_KEY) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        originalSetItem(key, value);
      };

      const result = await createRepo(storage).load();

      expect(result.source).toBe("fresh");
      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(result.warning).toContain(BACKUP_KEY);
      expect(result.warning).toContain("failed to persist");
      expect(storage.getItem(BACKUP_KEY)).toBe("{broken");
    });

    it("backs up a structurally invalid v2 payload verbatim", async () => {
      const invalid = JSON.stringify({ schemaVersion: 2, lists: [], tasks: [] });
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: invalid });

      const result = await createRepo(storage).load();

      expect(result.source).toBe("fresh");
      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(result.warning).toContain(BACKUP_KEY);
      expect(storage.getItem(BACKUP_KEY)).toBe(invalid);
    });

    it("disables persistence and leaves a future-version payload untouched", async () => {
      const future = JSON.stringify({ schemaVersion: 3, lists: [], tasks: [], extra: true });
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: future });

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(result.warning).toContain(WORKSPACE_V2_STORAGE_KEY);
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe(future);
      expect(storage.length).toBe(1);
    });

    it("disables persistence when the backup write fails (quota)", async () => {
      const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{broken" });
      const originalSetItem = storage.setItem.bind(storage);
      storage.setItem = (key, value) => {
        if (key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        originalSetItem(key, value);
      };

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(result.warning).toContain("could not be backed up");
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("{broken");
    });

    it("appends numeric collision suffixes when same-millisecond backup keys already exist", async () => {
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken-3",
        [BACKUP_KEY]: "{broken-1",
        [`${BACKUP_KEY}-1`]: "{broken-2",
      });

      const result = await createRepo(storage).load();

      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(result.warning).toContain(`${BACKUP_KEY}-2`);
      expect(storage.getItem(BACKUP_KEY)).toBe("{broken-1");
      expect(storage.getItem(`${BACKUP_KEY}-1`)).toBe("{broken-2");
      expect(storage.getItem(`${BACKUP_KEY}-2`)).toBe("{broken-3");
    });

    it("returns disabled and does not overwrite or prune when collision probes are exhausted", async () => {
      const initial: Record<string, string> = {
        [WORKSPACE_V2_STORAGE_KEY]: "{broken-latest",
        [BACKUP_KEY]: "{existing-0",
      };
      for (let counter = 1; counter <= 1000; counter += 1) {
        initial[`${BACKUP_KEY}-${counter}`] = `{existing-${counter}`;
      }
      const storage = createMemoryStorage(initial);
      const removeSpy = vi.spyOn(storage, "removeItem");

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(result.warning).toContain("could not be backed up");
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("{broken-latest");
      expect(storage.getItem(BACKUP_KEY)).toBe("{existing-0");
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it("prunes older backups to keep at most 3, dropping malformed keys first", async () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken-new",
        [`${p}corrupt`]: "bad",
        [`${p}100`]: "old-100",
        [`${p}200`]: "old-200",
      });

      const result = await createRepo(storage).load();

      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(storage.getItem(BACKUP_KEY)).toBe("{broken-new");
      expect(storage.getItem(`${p}200`)).toBe("old-200");
      expect(storage.getItem(`${p}100`)).toBe("old-100");
      expect(storage.getItem(`${p}corrupt`)).toBeNull();
    });

    it("never prunes the backup just written even when the clock jumps backwards", async () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken-backward",
        [`${p}500`]: "newer-500",
        [`${p}600`]: "newer-600",
        [`${p}700`]: "newer-700",
      });

      const result = await createRepo(storage).load();

      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(storage.getItem(BACKUP_KEY)).toBe("{broken-backward");
      expect(storage.getItem(`${p}700`)).toBe("newer-700");
      expect(storage.getItem(`${p}600`)).toBe("newer-600");
      expect(storage.getItem(`${p}500`)).toBeNull();
    });

    it("does not prune existing backups when writing the new backup fails", async () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken",
        [`${p}100`]: "b1",
        [`${p}200`]: "b2",
        [`${p}250`]: "b3",
        [`${p}280`]: "b4",
      });
      const originalSetItem = storage.setItem.bind(storage);
      storage.setItem = (key, value) => {
        if (key.startsWith(p)) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        originalSetItem(key, value);
      };

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(storage.getItem(`${p}100`)).toBe("b1");
      expect(storage.getItem(`${p}200`)).toBe("b2");
      expect(storage.getItem(`${p}250`)).toBe("b3");
      expect(storage.getItem(`${p}280`)).toBe("b4");
    });

    it("swallows pruning errors after a successful backup write", async () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken",
        [`${p}100`]: "b1",
        [`${p}200`]: "b2",
        [`${p}250`]: "b3",
      });
      storage.removeItem = () => {
        throw new DOMException("Blocked", "SecurityError");
      };

      const result = await createRepo(storage).load();

      expect(result.persistence ?? "enabled").toBe("enabled");
      expect(result.warning).toContain(BACKUP_KEY);
      expect(storage.getItem(BACKUP_KEY)).toBe("{broken");
    });

    it("never prunes backups when a newer schema disables persistence", async () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: JSON.stringify({ schemaVersion: 9 }),
        [`${p}100`]: "b1",
        [`${p}200`]: "b2",
        [`${p}300`]: "b3",
        [`${p}400`]: "b4",
      });

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(storage.getItem(`${p}100`)).toBe("b1");
      expect(storage.getItem(`${p}200`)).toBe("b2");
      expect(storage.getItem(`${p}300`)).toBe("b3");
      expect(storage.getItem(`${p}400`)).toBe("b4");
    });
  });

  it("falls back to memory-only fresh workspace when storage is unavailable or throws", async () => {
    const nullRepo = new LocalStorageTaskRepository({
      storage: null,
      now: () => 1,
      createId: () => "l1",
    });
    const nullResult = await nullRepo.load();
    expect(nullResult.source).toBe("fresh");
    expect(nullResult.warning).toContain("unavailable");
    expect(nullResult.persistence).toBe("disabled");

    const throwingStorage = createMemoryStorage();
    throwingStorage.getItem = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    const blockedRepo = new LocalStorageTaskRepository({
      storage: throwingStorage,
      now: () => 1,
      createId: () => "l1",
    });
    const blockedResult = await blockedRepo.load();
    expect(blockedResult.source).toBe("fresh");
    expect(blockedResult.warning).toContain("denied");
    // The hook never calls save() on a disabled session: once access comes back, a save with no
    // base would overwrite the real data this session never read.
    expect(blockedResult.persistence).toBe("disabled");
  });

  it("maps QuotaExceededError and SecurityError to typed StorageError on save", async () => {
    const snapshot = createEmptyWorkspace({
      now: () => 1,
      createId: () => "l1",
    });

    const quotaStorage = createMemoryStorage();
    quotaStorage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    const quotaRepo = new LocalStorageTaskRepository({ storage: quotaStorage });
    await expect(quotaRepo.save(snapshot)).rejects.toMatchObject({
      name: "StorageError",
      code: "QUOTA_EXCEEDED",
    });

    const securityStorage = createMemoryStorage();
    securityStorage.setItem = () => {
      throw new DOMException("Denied", "SecurityError");
    };
    const securityRepo = new LocalStorageTaskRepository({
      storage: securityStorage,
    });
    await expect(securityRepo.save(snapshot)).rejects.toBeInstanceOf(StorageError);
    await expect(securityRepo.save(snapshot)).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
  });

  it("notifies subscribers on valid cross-tab storage events and ignores invalid ones", () => {
    const target = new EventTarget();
    const repo = new LocalStorageTaskRepository({
      storage: createMemoryStorage(),
      eventTarget: target as unknown as Pick<Window, "addEventListener" | "removeEventListener">,
    });

    const listener = vi.fn<RemoteChangeListener>();
    const unsubscribe = repo.subscribe(listener);

    const validSnapshot = createEmptyWorkspace({
      now: () => 500,
      createId: () => "tab-list",
    });

    target.dispatchEvent(
      new StorageEvent("storage", {
        key: "other-key",
        newValue: JSON.stringify(validSnapshot),
      }),
    );
    target.dispatchEvent(
      new StorageEvent("storage", {
        key: WORKSPACE_V2_STORAGE_KEY,
        newValue: "{broken",
      }),
    );
    expect(listener).not.toHaveBeenCalled();

    target.dispatchEvent(
      new StorageEvent("storage", {
        key: WORKSPACE_V2_STORAGE_KEY,
        newValue: JSON.stringify(validSnapshot),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    // No load() yet, so the snapshot itself stands in for the (unknown) base.
    expect(listener).toHaveBeenCalledWith(validSnapshot, validSnapshot);

    unsubscribe();
    target.dispatchEvent(
      new StorageEvent("storage", {
        key: WORKSPACE_V2_STORAGE_KEY,
        newValue: JSON.stringify(validSnapshot),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
  });

  describe("save failure mapping", () => {
    const snapshot = createEmptyWorkspace({ now: () => 1, createId: () => "l1" });

    it("rejects with ACCESS_DENIED when storage is unavailable", async () => {
      const repo = new LocalStorageTaskRepository({ storage: null });
      await expect(repo.save(snapshot)).rejects.toMatchObject({
        name: "StorageError",
        code: "ACCESS_DENIED",
      });
    });

    it("rejects with SERIALIZATION_ERROR when the snapshot cannot be stringified", async () => {
      const repo = new LocalStorageTaskRepository({ storage: createMemoryStorage() });
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      await expect(repo.save(circular as unknown as WorkspaceSnapshotV2)).rejects.toMatchObject({
        code: "SERIALIZATION_ERROR",
      });
    });

    it("rejects with UNKNOWN for an unclassified write failure and keeps the cause", async () => {
      const cause = new Error("disk on fire");
      const storage = createMemoryStorage();
      storage.setItem = () => {
        throw cause;
      };
      const repo = new LocalStorageTaskRepository({ storage });

      await expect(repo.save(snapshot)).rejects.toMatchObject({ code: "UNKNOWN", cause });
    });

    it.each([
      ["a plain record with name QuotaExceededError", { name: "QuotaExceededError" }],
      ["a legacy numeric code 22", { code: 22 }],
      ["a legacy Firefox code 1014", { code: 1014 }],
    ])("classifies %s as QUOTA_EXCEEDED", async (_label, thrown) => {
      const storage = createMemoryStorage();
      storage.setItem = () => {
        // Cross-realm errors are not Error instances.
        throw thrown;
      };
      const repo = new LocalStorageTaskRepository({ storage });

      await expect(repo.save(snapshot)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    });

    it("classifies a non-DOMException SecurityError as ACCESS_DENIED", async () => {
      const storage = createMemoryStorage();
      storage.setItem = () => {
        throw { name: "SecurityError" };
      };
      const repo = new LocalStorageTaskRepository({ storage });

      await expect(repo.save(snapshot)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    });
  });

  describe("subscribe edge cases", () => {
    it("returns a no-op unsubscribe when there is no event target", () => {
      const repo = new LocalStorageTaskRepository({
        storage: createMemoryStorage(),
        eventTarget: null,
      });
      const unsubscribe = repo.subscribe(vi.fn<RemoteChangeListener>());
      expect(() => unsubscribe()).not.toThrow();
    });

    it("ignores a removal event (newValue null) and a well-formed but invalid snapshot", () => {
      const target = new EventTarget();
      const repo = new LocalStorageTaskRepository({
        storage: createMemoryStorage(),
        eventTarget: target as unknown as Pick<Window, "addEventListener" | "removeEventListener">,
      });
      const listener = vi.fn<RemoteChangeListener>();
      repo.subscribe(listener);

      target.dispatchEvent(
        new StorageEvent("storage", { key: WORKSPACE_V2_STORAGE_KEY, newValue: null }),
      );
      target.dispatchEvent(
        new StorageEvent("storage", {
          key: WORKSPACE_V2_STORAGE_KEY,
          newValue: JSON.stringify({ schemaVersion: 2, lists: [], tasks: [] }),
        }),
      );

      expect(listener).not.toHaveBeenCalled();
    });
  });
});

describe("LocalStorageTaskRepository read-merge-write", () => {
  const KEY = WORKSPACE_V2_STORAGE_KEY;

  function task(id: string, overrides: Partial<TaskEntity> = {}): TaskEntity {
    return {
      id,
      listId: "l1",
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

  const initial: WorkspaceSnapshotV2 = {
    schemaVersion: 2,
    updatedAt: 1,
    lists: [{ id: "l1", title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 1 }],
    tasks: [task("a", { position: 0 }), task("b", { position: 1 })],
  };

  function edited(
    snapshot: WorkspaceSnapshotV2,
    id: string,
    changes: Partial<TaskEntity>,
  ): WorkspaceSnapshotV2 {
    return {
      ...snapshot,
      updatedAt: changes.updatedAt ?? snapshot.updatedAt,
      tasks: snapshot.tasks.map((item) => (item.id === id ? { ...item, ...changes } : item)),
    };
  }

  /** Two tabs that both loaded `content` from the same store. */
  async function openTabs(content: WorkspaceSnapshotV2 = initial) {
    const shared = createSharedStore(KEY);
    shared.seed(KEY, JSON.stringify(content));

    async function openTab(tab: SimulatedTab) {
      const repository = new LocalStorageTaskRepository({
        storage: tab.storage,
        eventTarget: tab.eventTarget,
      });
      const listener = vi.fn<RemoteChangeListener>();
      repository.subscribe(listener);
      const loaded = await repository.load();
      return { repository, listener, tab, loaded };
    }

    const first = await openTab(shared.createTab());
    const second = await openTab(shared.createTab());
    return { shared, first, second };
  }

  it("takes the fast path when the store is unchanged: no parse and a plain write", async () => {
    const { shared, first } = await openTabs();
    const next = edited(initial, "a", { title: "A2", updatedAt: 5 });
    const parse = vi.spyOn(JSON, "parse");

    const result = await first.repository.save(next);

    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(result.snapshot).toBe(next);
    expect(result.notices).toEqual([]);
    expect(shared.read(KEY)).toBe(JSON.stringify(next));
  });

  it("merges a change another tab stored since the last read, and returns the merged snapshot", async () => {
    const { shared, first, second } = await openTabs();
    const fromFirst = edited(initial, "a", { title: "A from first", updatedAt: 5 });
    const fromSecond = edited(initial, "b", { notes: "B from second", updatedAt: 6 });

    await first.repository.save(fromFirst);
    const result = await second.repository.save(fromSecond);

    expect(result.snapshot).not.toBe(fromSecond);
    expect(result.snapshot.tasks.map((item) => [item.id, item.title, item.notes])).toEqual([
      ["a", "A from first", ""],
      ["b", "b", "B from second"],
    ]);
    expect(shared.read(KEY)).toBe(JSON.stringify(result.snapshot));
  });

  it("does not write when the merge equals what is stored, and returns the stored data", async () => {
    const { shared, first, second } = await openTabs();
    const change = edited(initial, "a", { title: "Same edit", updatedAt: 5 });
    await first.repository.save(change);
    const writesBefore = shared.allWrites.length;

    const result = await second.repository.save(
      edited(initial, "a", { title: "Same edit", updatedAt: 5 }),
    );

    expect(shared.allWrites).toHaveLength(writesBefore);
    expect(result.snapshot.tasks[0]).toMatchObject({ title: "Same edit" });
  });

  it("advances the base after a save: the next save is a fast path again", async () => {
    const { shared, first, second } = await openTabs();
    await first.repository.save(edited(initial, "a", { title: "A1", updatedAt: 5 }));
    const merged = (
      await second.repository.save(edited(initial, "b", { title: "B1", updatedAt: 6 }))
    ).snapshot;
    const parse = vi.spyOn(JSON, "parse");

    const next = edited(merged, "b", { title: "B2", updatedAt: 7 });
    const result = await second.repository.save(next);

    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(result.snapshot).toBe(next);
    expect(shared.read(KEY)).toBe(JSON.stringify(next));
  });

  it("reports the notices of the merge", async () => {
    const twoLists: WorkspaceSnapshotV2 = {
      ...initial,
      lists: [
        ...initial.lists,
        { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
      ],
      tasks: [task("a", { position: 0 })],
    };
    const { first, second } = await openTabs(twoLists);
    await first.repository.save({
      ...twoLists,
      updatedAt: 5,
      lists: [twoLists.lists[0]],
    });

    const result = await second.repository.save({
      ...twoLists,
      updatedAt: 6,
      tasks: [...twoLists.tasks, task("n", { listId: "l2", createdAt: 6, updatedAt: 6 })],
    });

    expect(result.notices).toEqual([
      { kind: "tasks-moved", fromListTitle: "Work", toListTitle: "My Tasks", count: 1 },
    ]);
    expect(result.snapshot.tasks.find((item) => item.id === "n")?.listId).toBe("l1");
  });

  it("keeps the base when a write fails, so the retry still merges against the right ancestor", async () => {
    const { shared, first, second } = await openTabs();
    await first.repository.save(edited(initial, "a", { title: "A1", updatedAt: 5 }));
    const failing = vi.spyOn(second.tab.storage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    const mine = edited(initial, "b", { title: "B1", updatedAt: 6 });

    await expect(second.repository.save(mine)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    failing.mockRestore();
    const result = await second.repository.save(mine);

    expect(result.snapshot.tasks.map((item) => item.title)).toEqual(["A1", "B1"]);
    expect(shared.read(KEY)).toBe(JSON.stringify(result.snapshot));
  });

  describe("events", () => {
    it("passes the remote snapshot with the base this tab had before it, and moves the base on", async () => {
      const { shared, first, second } = await openTabs();
      const one = edited(initial, "a", { title: "A1", updatedAt: 5 });
      const two = edited(one, "a", { title: "A2", updatedAt: 6 });

      await first.repository.save(one);
      second.tab.deliverEvents();
      await first.repository.save(two);
      second.tab.deliverEvents();

      expect(second.listener).toHaveBeenCalledTimes(2);
      expect(second.listener.mock.calls[0]).toEqual([one, initial]);
      expect(second.listener.mock.calls[1]).toEqual([two, one]);
      expect(shared.read(KEY)).toBe(JSON.stringify(two));
    });

    it("ignores an event for what this tab already knows (its own merge, or a duplicate)", async () => {
      const { first, second } = await openTabs();
      const one = edited(initial, "a", { title: "A1", updatedAt: 5 });
      await first.repository.save(one);
      second.tab.deliverEvents();
      second.listener.mockClear();

      first.tab.storage.setItem(KEY, JSON.stringify(one)); // identical rewrite
      second.tab.deliverEvents();

      expect(second.listener).not.toHaveBeenCalled();
    });

    it("ignores a stale event: after this tab merged, an old event must not roll the merge back", async () => {
      const { shared, first, second } = await openTabs();
      const fromFirst = edited(initial, "a", { title: "A from first", updatedAt: 5 });
      const fromSecond = edited(initial, "b", { notes: "B from second", updatedAt: 6 });
      await first.repository.save(fromFirst);
      // The event for the first tab's write is still in flight when the second tab saves.
      const merged = (await second.repository.save(fromSecond)).snapshot;

      second.tab.deliverEvents();

      expect(second.listener).not.toHaveBeenCalled();
      expect(shared.read(KEY)).toBe(JSON.stringify(merged));
    });

    it("trusts the store over the event when the event is behind", async () => {
      const { shared, first, second } = await openTabs();
      const one = edited(initial, "a", { title: "A1", updatedAt: 5 });
      const two = edited(one, "a", { title: "A2", updatedAt: 6 });
      await first.repository.save(one);
      await first.repository.save(two);

      second.tab.deliverEvents(); // two queued events, both older than or equal to the store

      expect(second.listener).toHaveBeenCalledTimes(1);
      expect(second.listener).toHaveBeenCalledWith(two, initial);
      expect(shared.read(KEY)).toBe(JSON.stringify(two));
    });
  });

  describe("stored data that cannot be merged", () => {
    it("never overwrites a workspace written by a newer app version", async () => {
      const { shared, first, second } = await openTabs();
      await first.repository.save(initial);
      const newer = JSON.stringify({ schemaVersion: 3, anything: true });
      shared.seed(KEY, newer);

      await expect(
        second.repository.save(edited(initial, "a", { title: "A2", updatedAt: 5 })),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_SCHEMA" });

      expect(shared.read(KEY)).toBe(newer);
    });

    it("backs up unreadable stored data before overwriting it", async () => {
      const { shared, first } = await openTabs();
      shared.seed(KEY, "{broken");
      const next = edited(initial, "a", { title: "A2", updatedAt: 5 });

      const result = await first.repository.save(next);

      expect(result.snapshot).toBe(next);
      expect(shared.read(KEY)).toBe(JSON.stringify(next));
      const backupKeys = Array.from({ length: first.tab.storage.length }, (_, index) =>
        first.tab.storage.key(index),
      ).filter((key) => key?.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX));
      expect(backupKeys).toHaveLength(1);
      expect(shared.read(backupKeys[0] ?? "")).toBe("{broken");
    });

    it("refuses to overwrite unreadable stored data it cannot back up", async () => {
      const { shared, first } = await openTabs();
      shared.seed(KEY, "{broken");
      vi.spyOn(first.tab.storage, "setItem").mockImplementation(() => {
        throw new DOMException("Full", "QuotaExceededError");
      });

      await expect(
        first.repository.save(edited(initial, "a", { title: "A2", updatedAt: 5 })),
      ).rejects.toMatchObject({ code: "UNKNOWN" });

      expect(shared.read(KEY)).toBe("{broken");
    });

    it("rewrites the local workspace when the store was emptied", async () => {
      const { shared, first } = await openTabs();
      first.tab.storage.removeItem(KEY);
      const next = edited(initial, "a", { title: "A2", updatedAt: 5 });

      const result = await first.repository.save(next);

      expect(result.snapshot).toBe(next);
      expect(shared.read(KEY)).toBe(JSON.stringify(next));
    });

    it("rejects with MERGE_FAILED and writes nothing when the merge itself fails", async () => {
      const { shared, first, second } = await openTabs();
      await first.repository.save(edited(initial, "a", { title: "A1", updatedAt: 5 }));
      const stored = shared.read(KEY);
      const broken = { ...initial, lists: null } as unknown as WorkspaceSnapshotV2;

      await expect(second.repository.save(broken)).rejects.toMatchObject({ code: "MERGE_FAILED" });

      expect(shared.read(KEY)).toBe(stored);
    });

    it("rejects with ACCESS_DENIED when reading the store throws", async () => {
      const { first } = await openTabs();
      vi.spyOn(first.tab.storage, "getItem").mockImplementation(() => {
        throw new DOMException("Denied", "SecurityError");
      });

      await expect(first.repository.save(initial)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    });
  });

  describe("events as a browser sends them", () => {
    it("ignores the removal of the key (newValue null) and keeps its state, so the next save rewrites the store", async () => {
      const { shared, first, second } = await openTabs();
      const next = edited(initial, "a", { title: "A2", updatedAt: 5 });

      first.tab.storage.removeItem(KEY);
      second.tab.deliverEvents();

      expect(second.listener).not.toHaveBeenCalled();
      // The store is empty, which a save treats as "nothing to merge": it writes what it has.
      const result = await second.repository.save(next);
      expect(result.snapshot).toBe(next);
      expect(shared.read(KEY)).toBe(JSON.stringify(next));
    });

    it("ignores clear() (an event with no key)", async () => {
      const { first, second } = await openTabs();

      first.tab.storage.clear();
      second.tab.deliverEvents();

      expect(second.listener).not.toHaveBeenCalled();
    });

    it("does not call the listener for a write of the value this tab already knows", async () => {
      const { first, second } = await openTabs();
      const next = edited(initial, "a", { title: "A2", updatedAt: 5 });
      await first.repository.save(next);
      second.tab.deliverEvents();
      expect(second.listener).toHaveBeenCalledTimes(1);

      // Same text again: the browser fires no event at all, and the handler would ignore it.
      await first.repository.save(next);
      second.tab.deliverEvents();

      expect(second.listener).toHaveBeenCalledTimes(1);
    });

    it("ignores an event carrying a newer schema and keeps its state: a later save still refuses to overwrite it", async () => {
      const { shared, first, second } = await openTabs();
      const newer = JSON.stringify({ schemaVersion: 3, anything: true });

      first.tab.storage.setItem(KEY, newer);
      second.tab.deliverEvents();

      expect(second.listener).not.toHaveBeenCalled();
      // Had the event moved `lastText` to the newer text, this save would see "nothing changed",
      // take the fast path and overwrite data from a newer version of the app.
      await expect(
        second.repository.save(edited(initial, "a", { title: "A2", updatedAt: 5 })),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_SCHEMA" });
      expect(shared.read(KEY)).toBe(newer);
    });
  });

  it("refuses to save over existing data when the repository never loaded (no base to merge against)", async () => {
    const shared = createSharedStore(KEY);
    shared.seed(KEY, JSON.stringify(initial));
    const tab = shared.createTab();
    const repository = new LocalStorageTaskRepository({ storage: tab.storage });
    const next = edited(initial, "a", { title: "A2", updatedAt: 5 });

    await expect(repository.save(next)).rejects.toMatchObject({ code: "UNKNOWN" });

    expect(shared.read(KEY)).toBe(JSON.stringify(initial));
  });

  it("saves without loading when the store is empty, since there is nothing to overwrite", async () => {
    const shared = createSharedStore(KEY);
    const tab = shared.createTab();
    const repository = new LocalStorageTaskRepository({ storage: tab.storage });

    const result = await repository.save(initial);

    expect(result.snapshot).toBe(initial);
    expect(shared.read(KEY)).toBe(JSON.stringify(initial));
  });

  it("does not overwrite real data when storage was denied at load and works again afterwards", async () => {
    const shared = createSharedStore(KEY);
    shared.seed(KEY, JSON.stringify(initial));
    const tab = shared.createTab();
    const getItem = vi.spyOn(tab.storage, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    const repository = new LocalStorageTaskRepository({ storage: tab.storage });

    const loaded = await repository.load();
    getItem.mockRestore();

    expect(loaded.persistence).toBe("disabled");
    // Even a caller that ignored `persistence` cannot destroy the stored data.
    await expect(repository.save(loaded.snapshot)).rejects.toMatchObject({ code: "UNKNOWN" });
    expect(shared.read(KEY)).toBe(JSON.stringify(initial));
  });

  it("starts a tab on an empty store from its fresh workspace, so it adopts the first remote write", async () => {
    const shared = createSharedStore(KEY);
    const tabs = [shared.createTab(), shared.createTab()].map((tab, index) => {
      const repository = new LocalStorageTaskRepository({
        storage: tab.storage,
        eventTarget: tab.eventTarget,
        now: () => 1,
        createId: () => `fresh-${index}`,
      });
      const listener = vi.fn<RemoteChangeListener>();
      repository.subscribe(listener);
      return { repository, tab, listener };
    });
    const [firstTab, secondTab] = tabs;
    const firstLoad = await firstTab.repository.load();
    const secondLoad = await secondTab.repository.load();

    await firstTab.repository.save({
      ...firstLoad.snapshot,
      tasks: [task("x", { listId: "fresh-0" })],
    });
    secondTab.tab.deliverEvents();

    expect(secondTab.listener).toHaveBeenCalledTimes(1);
    // The base handed to the listener is this tab's own fresh workspace, which it has not
    // touched: merging with it yields the remote data alone, with no duplicate default list.
    expect(secondTab.listener.mock.calls[0]?.[1]).toBe(secondLoad.snapshot);
  });

  it("sets merged=true only when save() merges against a genuinely changed store", async () => {
    const { shared, first } = await openTabs();

    // Fast path: unchanged store omits `merged`.
    const fastNext = edited(initial, "a", { title: "A1", updatedAt: 5 });
    const fastResult = await first.repository.save(fastNext);
    expect(fastResult.merged).toBeUndefined();

    // Equivalent stored JSON (formatting/key-order difference only) omits `merged`.
    shared.seed(KEY, JSON.stringify({ ...fastNext }, null, 2));
    const equivNext = edited(fastNext, "b", { title: "B1", updatedAt: 6 });
    const equivResult = await first.repository.save(equivNext);
    expect(equivResult.merged).toBeUndefined();

    // Real concurrent change: first tab starred "a", while second tab deleted "a" and normalized
    // "b"'s position to 0. Deletion wins, so second tab's snapshot reference is returned with `merged: true`.
    const absorbedTabs = await openTabs();
    await absorbedTabs.first.repository.save(
      edited(initial, "a", { isStarred: true, updatedAt: 5 }),
    );
    const secondDelete: WorkspaceSnapshotV2 = {
      ...initial,
      updatedAt: 10,
      tasks: [{ ...initial.tasks[1], position: 0 }],
    };
    const absorbedResult = await absorbedTabs.second.repository.save(secondDelete);
    expect(absorbedResult.snapshot).toBe(secondDelete);
    expect(absorbedResult.merged).toBe(true);
  });

  it("sets merged=true and emits list-kept when concurrent deletes remove the last two lists", async () => {
    const twoLists: WorkspaceSnapshotV2 = {
      ...initial,
      lists: [
        initial.lists[0],
        { id: "l2", title: "Work", sortMode: "manual", createdAt: 2, updatedAt: 2 },
      ],
      tasks: [],
    };
    const { first, second } = await openTabs(twoLists);

    // First tab deletes l1 (keeping l2).
    await first.repository.save({
      ...twoLists,
      updatedAt: 5,
      lists: [twoLists.lists[1]],
    });

    // Second tab deletes l2 (keeping l1). repair() preserves base.lists[0] (l1, "My Tasks"),
    // so `result.snapshot === secondKeepL1Only` with `merged: true` and a `list-kept` notice.
    const secondKeepL1Only: WorkspaceSnapshotV2 = {
      ...twoLists,
      updatedAt: 6,
      lists: [twoLists.lists[0]],
    };
    const result = await second.repository.save(secondKeepL1Only);

    expect(result.snapshot).toBe(secondKeepL1Only);
    expect(result.merged).toBe(true);
    expect(result.notices).toEqual([{ kind: "list-kept", listTitle: "My Tasks" }]);
  });
});
