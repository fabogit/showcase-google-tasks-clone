import { describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import {
  LEGACY_V1_STORAGE_KEY,
  LocalStorageTaskRepository,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "./LocalStorageTaskRepository";
import { StorageError } from "./TaskRepository";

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

  it("migrates legacy v1 tasks once and persists v2 snapshot", async () => {
    const storage = createMemoryStorage({
      [LEGACY_V1_STORAGE_KEY]: JSON.stringify([
        { id: "legacy-1", text: "Milk", isCompleted: false },
      ]),
    });

    const repo = new LocalStorageTaskRepository({
      storage,
      now: () => 200,
      createId: () => "migrated-list",
    });

    const firstLoad = await repo.load();
    expect(firstLoad.source).toBe("migrated-v1");
    expect(firstLoad.snapshot.tasks).toHaveLength(1);
    expect(firstLoad.snapshot.tasks[0].title).toBe("Milk");
    expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).not.toBeNull();

    // Subsequent load uses persisted v2 snapshot directly (idempotent)
    const secondLoad = await repo.load();
    expect(secondLoad.source).toBe("v2");
    expect(secondLoad.snapshot.lists[0].id).toBe("migrated-list");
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

    it("does not migrate legacy v1 over a future-version payload", async () => {
      const future = JSON.stringify({ schemaVersion: 9 });
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: future,
        [LEGACY_V1_STORAGE_KEY]: JSON.stringify([{ id: "a", text: "Milk", isCompleted: false }]),
      });

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe(future);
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

    it("does not overwrite unreadable data with a legacy migration when the backup fails", async () => {
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "{broken",
        [LEGACY_V1_STORAGE_KEY]: JSON.stringify([{ id: "a", text: "Milk", isCompleted: false }]),
      });
      const originalSetItem = storage.setItem.bind(storage);
      storage.setItem = (key, value) => {
        if (key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        originalSetItem(key, value);
      };

      const result = await createRepo(storage).load();

      expect(result.persistence).toBe("disabled");
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("{broken");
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

    const listener = vi.fn<(snapshot: WorkspaceSnapshotV2) => void>();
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
    expect(listener).toHaveBeenCalledWith(validSnapshot);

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
      const unsubscribe = repo.subscribe(vi.fn<(snapshot: WorkspaceSnapshotV2) => void>());
      expect(() => unsubscribe()).not.toThrow();
    });

    it("ignores a removal event (newValue null) and a well-formed but invalid snapshot", () => {
      const target = new EventTarget();
      const repo = new LocalStorageTaskRepository({
        storage: createMemoryStorage(),
        eventTarget: target as unknown as Pick<Window, "addEventListener" | "removeEventListener">,
      });
      const listener = vi.fn<(snapshot: WorkspaceSnapshotV2) => void>();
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
