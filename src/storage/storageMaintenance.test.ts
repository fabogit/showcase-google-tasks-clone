import { describe, expect, it } from "vite-plus/test";
import {
  PRUNING_POLICY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "./storageKeys";
import {
  MAX_BACKUP_COUNT,
  clearPruningPolicy,
  clearThemePreference,
  compareBackupKeysNewestFirst,
  deleteAllBackups,
  deleteBackupKey,
  inspectStorageUsage,
  parseBackupKey,
  pruneBackupKeys,
  readBackupPayload,
  readPruningPolicy,
  writePruningPolicy,
} from "./storageMaintenance";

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

function createThrowingStorage(): Storage {
  const fail = () => {
    throw new DOMException("Blocked", "SecurityError");
  };
  return {
    get length(): number {
      return fail();
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

describe("storageMaintenance", () => {
  describe("parseBackupKey", () => {
    it("returns null for keys without the backup prefix", () => {
      expect(parseBackupKey(WORKSPACE_V2_STORAGE_KEY)).toBeNull();
      expect(parseBackupKey("other.backup-1000")).toBeNull();
    });

    it("parses valid timestamps and collision sequences", () => {
      expect(parseBackupKey(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}0`)).toEqual({
        timestamp: 0,
        sequence: 0,
      });
      expect(parseBackupKey(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1700000000000`)).toEqual({
        timestamp: 1_700_000_000_000,
        sequence: 0,
      });
      expect(parseBackupKey(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000-1`)).toEqual({
        timestamp: 1000,
        sequence: 1,
      });
      expect(parseBackupKey(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000-10`)).toEqual({
        timestamp: 1000,
        sequence: 10,
      });
    });

    it("returns null timestamp for malformed or unsafe suffixes without throwing", () => {
      const malformed = [
        "",
        "corrupt",
        "0123",
        "1000-0",
        "1000-01",
        "-1000",
        "1000-abc",
        "1000-1-2",
        "999999999999999999999",
        "1000-999999999999999999999",
      ];
      for (const suffix of malformed) {
        expect(parseBackupKey(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}${suffix}`)).toEqual({
          timestamp: null,
          sequence: 0,
        });
      }
    });
  });

  describe("compareBackupKeysNewestFirst", () => {
    it("sorts numerically by timestamp, sequence, and places malformed keys last", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const keys = [
        `${p}corrupt-a`,
        `${p}1000-2`,
        `${p}0`,
        `${p}1000-10`,
        `${p}2000`,
        `${p}1000`,
        `${p}corrupt-b`,
      ];

      expect([...keys].sort(compareBackupKeysNewestFirst)).toEqual([
        `${p}2000`,
        `${p}1000-10`,
        `${p}1000-2`,
        `${p}1000`,
        `${p}0`,
        `${p}corrupt-b`,
        `${p}corrupt-a`,
      ]);
    });
  });

  describe("pruneBackupKeys", () => {
    it("keeps at most MAX_BACKUP_COUNT newest backups and deletes malformed ones first", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [`${p}corrupt`]: "bad",
        [`${p}100`]: "v1",
        [`${p}200`]: "v2",
        [`${p}300`]: "v3",
        [`${p}400`]: "v4",
        [WORKSPACE_V2_STORAGE_KEY]: "{}",
      });

      const deleted = pruneBackupKeys(storage, { maxCount: MAX_BACKUP_COUNT });
      expect(deleted).toBe(2);
      expect(storage.getItem(`${p}400`)).toBe("v4");
      expect(storage.getItem(`${p}300`)).toBe("v3");
      expect(storage.getItem(`${p}200`)).toBe("v2");
      expect(storage.getItem(`${p}100`)).toBeNull();
      expect(storage.getItem(`${p}corrupt`)).toBeNull();
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("{}");
    });

    it("always preserves preserveKey even when its timestamp is older than existing backups", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [`${p}50`]: "just-written",
        [`${p}200`]: "v2",
        [`${p}300`]: "v3",
        [`${p}400`]: "v4",
      });

      const deleted = pruneBackupKeys(storage, {
        maxCount: MAX_BACKUP_COUNT,
        preserveKey: `${p}50`,
      });
      expect(deleted).toBe(1);
      expect(storage.getItem(`${p}50`)).toBe("just-written");
      expect(storage.getItem(`${p}400`)).toBe("v4");
      expect(storage.getItem(`${p}300`)).toBe("v3");
      expect(storage.getItem(`${p}200`)).toBeNull();
    });
  });

  describe("inspectStorageUsage", () => {
    it("measures UTF-8 value bytes and lists backups newest-first", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const workspaceText = '{"note":"café"}'; // 16 UTF-8 bytes (é is 2 bytes)
      const themeText = "dark"; // 4 bytes
      const policyText = '{"mode":"off"}'; // 14 bytes
      const oldBackup = "ab"; // 2 bytes
      const newBackup = "€"; // 3 UTF-8 bytes
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: workspaceText,
        [THEME_STORAGE_KEY]: themeText,
        [PRUNING_POLICY_STORAGE_KEY]: policyText,
        [`${p}1000-2`]: oldBackup,
        [`${p}1000-10`]: newBackup,
        unrelatedKey: "ignored",
      });

      const usage = inspectStorageUsage(storage);
      expect(usage).toEqual({
        available: true,
        workspaceBytes: 16,
        themeBytes: 4,
        pruningPolicyBytes: 14,
        backups: [
          { key: `${p}1000-10`, timestamp: 1000, sequence: 10, bytes: 3 },
          { key: `${p}1000-2`, timestamp: 1000, sequence: 2, bytes: 2 },
        ],
        totalBackupBytes: 5,
        totalBytes: 39,
      });
    });

    it("returns unavailable when storage is null or throws SecurityError", () => {
      expect(inspectStorageUsage(null)).toEqual({
        available: false,
        workspaceBytes: 0,
        themeBytes: 0,
        pruningPolicyBytes: 0,
        backups: [],
        totalBackupBytes: 0,
        totalBytes: 0,
      });
      expect(inspectStorageUsage(createThrowingStorage()).available).toBe(false);
    });
  });

  describe("read, delete, and clear helpers", () => {
    it("validates backup key prefix on read and delete", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "workspace",
        [`${p}100`]: "backup-data",
      });

      expect(readBackupPayload(WORKSPACE_V2_STORAGE_KEY, storage)).toBeNull();
      expect(deleteBackupKey(WORKSPACE_V2_STORAGE_KEY, storage)).toBe(false);
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("workspace");

      expect(readBackupPayload(`${p}100`, storage)).toBe("backup-data");
      expect(deleteBackupKey(`${p}missing`, storage)).toBe(false);
      expect(deleteBackupKey(`${p}100`, storage)).toBe(true);
      expect(storage.getItem(`${p}100`)).toBeNull();
    });

    it("deletes all backups without touching workspace or theme keys", () => {
      const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "workspace",
        [THEME_STORAGE_KEY]: "dark",
        [`${p}100`]: "a",
        [`${p}200`]: "b",
        [`${p}corrupt`]: "c",
      });

      expect(deleteAllBackups(storage)).toBe(3);
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("workspace");
      expect(storage.getItem(THEME_STORAGE_KEY)).toBe("dark");
      expect(storage.length).toBe(2);
    });

    it("clears theme preference safely", () => {
      const storage = createMemoryStorage({
        [THEME_STORAGE_KEY]: "dark",
        [WORKSPACE_V2_STORAGE_KEY]: "workspace",
      });

      expect(clearThemePreference(storage)).toBe(true);
      expect(storage.getItem(THEME_STORAGE_KEY)).toBeNull();
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("workspace");
      expect(clearThemePreference(null)).toBe(false);
      expect(clearThemePreference(createThrowingStorage())).toBe(false);
    });

    it("reads, writes, validates, and clears pruning policy safely", () => {
      const storage = createMemoryStorage({
        [WORKSPACE_V2_STORAGE_KEY]: "workspace",
      });

      expect(readPruningPolicy(storage)).toEqual({ mode: "off" });
      expect(writePruningPolicy({ mode: "olderThanDays", days: 30 }, storage)).toBe(true);
      expect(readPruningPolicy(storage)).toEqual({ mode: "olderThanDays", days: 30 });

      expect(writePruningPolicy({ mode: "off" }, storage)).toBe(true);
      expect(storage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBe('{"mode":"off"}');

      expect(writePruningPolicy({ mode: "olderThanDays", days: 0 } as const, storage)).toBe(false);

      storage.setItem(PRUNING_POLICY_STORAGE_KEY, "{bad-json");
      expect(readPruningPolicy(storage)).toEqual({ mode: "off" });

      storage.setItem(
        PRUNING_POLICY_STORAGE_KEY,
        JSON.stringify({ mode: "keepLatest", maxCompletedGroups: -1 }),
      );
      expect(readPruningPolicy(storage)).toEqual({ mode: "off" });

      expect(clearPruningPolicy(storage)).toBe(true);
      expect(storage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBeNull();
      expect(storage.getItem(WORKSPACE_V2_STORAGE_KEY)).toBe("workspace");

      expect(readPruningPolicy(null)).toEqual({ mode: "off" });
      expect(readPruningPolicy(createThrowingStorage())).toEqual({ mode: "off" });
      expect(writePruningPolicy({ mode: "off" }, null)).toBe(false);
      expect(writePruningPolicy({ mode: "off" }, createThrowingStorage())).toBe(false);
      expect(clearPruningPolicy(null)).toBe(false);
      expect(clearPruningPolicy(createThrowingStorage())).toBe(false);
    });

    it("survives null and throwing storage for read/delete helpers", () => {
      const key = `${WORKSPACE_V2_BACKUP_KEY_PREFIX}100`;
      expect(readBackupPayload(key, null)).toBeNull();
      expect(readBackupPayload(key, createThrowingStorage())).toBeNull();
      expect(deleteBackupKey(key, null)).toBe(false);
      expect(deleteBackupKey(key, createThrowingStorage())).toBe(false);
      expect(deleteAllBackups(null)).toBe(0);
      expect(deleteAllBackups(createThrowingStorage())).toBe(0);
    });
  });
});
