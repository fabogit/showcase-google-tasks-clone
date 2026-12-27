import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "./calendarDate";
import {
  BACKUP_ENVELOPE_FORMAT,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_LISTS,
  MAX_IMPORT_TASKS,
  exportWorkspaceBackup,
  formatBackupExportFilename,
  importWorkspaceBackup,
} from "./portability";
import {
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  WORKSPACE_SCHEMA_VERSION,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
} from "./types";

function makeList(overrides?: Partial<TaskListEntity>): TaskListEntity {
  return {
    id: "list-1",
    title: "My Tasks",
    sortMode: "manual",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskEntity>): TaskEntity {
  return {
    id: "task-1",
    listId: "list-1",
    parentId: null,
    title: "Buy milk",
    notes: "2% organic",
    dueDate: calendarDate("2026-12-25"),
    isCompleted: false,
    isStarred: false,
    position: 0,
    createdAt: 1000,
    updatedAt: 2000,
    completedAt: null,
    ...overrides,
  };
}

function makeSnapshot(overrides?: Partial<WorkspaceSnapshotV2>): WorkspaceSnapshotV2 {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    lists: [makeList()],
    tasks: [makeTask()],
    updatedAt: 2000,
    ...overrides,
  };
}

describe("portability", () => {
  describe("exportWorkspaceBackup and formatBackupExportFilename", () => {
    it("exports a valid versioned backup envelope and round-trips through import", () => {
      const snapshot = makeSnapshot();
      const exportedAtMs = Date.UTC(2026, 11, 20, 12, 30, 0);
      const json = exportWorkspaceBackup(snapshot, exportedAtMs);
      const parsed = JSON.parse(json) as Record<string, unknown>;

      expect(parsed.format).toBe(BACKUP_ENVELOPE_FORMAT);
      expect(parsed.schemaVersion).toBe(WORKSPACE_SCHEMA_VERSION);
      expect(parsed.exportedAt).toBe("2026-12-20T12:30:00.000Z");

      const result = importWorkspaceBackup(json);
      if (!result.ok) {
        throw new Error(`Expected import to succeed, got: ${result.error}`);
      }
      expect(result.exportedAt).toBe("2026-12-20T12:30:00.000Z");
      expect(result.warnings).toEqual([]);
      expect(result.snapshot).toEqual(snapshot);
    });

    it("formats a timezone-safe local filename", () => {
      const localNoon = new Date(2026, 11, 20, 12, 0, 0).getTime();
      expect(formatBackupExportFilename(localNoon)).toBe(
        "google-tasks-clone-backup-2026-12-20.json",
      );
    });

    it("throws on non-finite or out-of-range timestamps", () => {
      const snapshot = makeSnapshot();
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20]) {
        expect(() => exportWorkspaceBackup(snapshot, bad)).toThrow(/timestamp/i);
        expect(() => formatBackupExportFilename(bad)).toThrow(/timestamp/i);
      }
    });
  });

  describe("importWorkspaceBackup validation", () => {
    it("imports a raw WorkspaceSnapshotV2 object with null exportedAt", () => {
      const snapshot = makeSnapshot();
      const result = importWorkspaceBackup(JSON.stringify(snapshot));
      if (!result.ok) {
        throw new Error(`Expected import to succeed, got: ${result.error}`);
      }
      expect(result.exportedAt).toBeNull();
      expect(result.warnings).toEqual([]);
      expect(result.snapshot).toEqual(snapshot);
    });

    it("rejects empty, whitespace-only, and malformed JSON", () => {
      expect(importWorkspaceBackup("").ok).toBe(false);
      expect(importWorkspaceBackup("   \n\t  ").ok).toBe(false);

      const malformed = importWorkspaceBackup("{not valid json");
      if (malformed.ok) {
        throw new Error("Expected malformed JSON to fail");
      }
      expect(malformed.error).toMatch(/invalid json/i);
    });

    it("rejects inputs exceeding 4 MB via both string length pre-check and UTF-8 byte length", () => {
      const oversizedAscii = " ".repeat(MAX_IMPORT_BYTES + 1);
      const asciiResult = importWorkspaceBackup(oversizedAscii);
      if (asciiResult.ok) {
        throw new Error("Expected oversized ASCII string to fail");
      }
      expect(asciiResult.error).toMatch(/4 MB/i);

      // Each euro sign is 1 UTF-16 code unit but 3 UTF-8 bytes.
      const multiByteCount = Math.floor(MAX_IMPORT_BYTES / 2);
      const oversizedUtf8 = `{"pad":"${"€".repeat(multiByteCount)}"}`;
      expect(oversizedUtf8.length).toBeLessThan(MAX_IMPORT_BYTES);
      expect(new TextEncoder().encode(oversizedUtf8).byteLength).toBeGreaterThan(MAX_IMPORT_BYTES);

      const utf8Result = importWorkspaceBackup(oversizedUtf8);
      if (utf8Result.ok) {
        throw new Error("Expected oversized UTF-8 payload to fail");
      }
      expect(utf8Result.error).toMatch(/4 MB/i);
    });

    it("rejects backups exceeding MAX_IMPORT_LISTS or MAX_IMPORT_TASKS before full parsing", () => {
      const tooManyLists = JSON.stringify({
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        lists: Array.from({ length: MAX_IMPORT_LISTS + 1 }, () => null),
        tasks: [],
        updatedAt: 100,
      });
      const listResult = importWorkspaceBackup(tooManyLists);
      if (listResult.ok) {
        throw new Error("Expected oversized lists array to fail");
      }
      expect(listResult.error).toContain(`${MAX_IMPORT_LISTS}`);

      const tooManyTasks = JSON.stringify({
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        lists: [makeList()],
        tasks: Array.from({ length: MAX_IMPORT_TASKS + 1 }, () => null),
        updatedAt: 100,
      });
      const taskResult = importWorkspaceBackup(tooManyTasks);
      if (taskResult.ok) {
        throw new Error("Expected oversized tasks array to fail");
      }
      expect(taskResult.error).toContain(`${MAX_IMPORT_TASKS}`);
    });

    it("rejects legacy v1 top-level arrays and non-object JSON values", () => {
      const arrayResult = importWorkspaceBackup("[]");
      if (arrayResult.ok) {
        throw new Error("Expected legacy array to fail");
      }
      expect(arrayResult.error).toMatch(/legacy v1/i);

      for (const nonObject of ['"hello"', "42", "true", "null"]) {
        const result = importWorkspaceBackup(nonObject);
        if (result.ok) {
          throw new Error(`Expected ${nonObject} to fail`);
        }
        expect(result.error).toMatch(/JSON object/i);
      }
    });

    it("rejects unknown format without falling through to raw v2 parsing", () => {
      const spoofed = {
        format: "other-app-backup",
        ...makeSnapshot(),
      };
      const result = importWorkspaceBackup(JSON.stringify(spoofed));
      if (result.ok) {
        throw new Error("Expected unknown format to fail");
      }
      expect(result.error).toMatch(/unrecognized backup file format/i);
    });

    it("rejects newer schemaVersion at envelope root, nested workspace, and raw v2 root", () => {
      const envelopeNewer = {
        format: BACKUP_ENVELOPE_FORMAT,
        schemaVersion: 3,
        exportedAt: "2026-12-20T12:00:00.000Z",
        workspace: makeSnapshot(),
      };
      const nestedNewer = {
        format: BACKUP_ENVELOPE_FORMAT,
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        exportedAt: "2026-12-20T12:00:00.000Z",
        workspace: { ...makeSnapshot(), schemaVersion: 3 },
      };
      const rawNewer = { ...makeSnapshot(), schemaVersion: 99 };

      for (const payload of [envelopeNewer, nestedNewer, rawNewer]) {
        const result = importWorkspaceBackup(JSON.stringify(payload));
        if (result.ok) {
          throw new Error("Expected newer schemaVersion to fail");
        }
        expect(result.error).toMatch(/newer version/i);
      }
    });

    it("rejects unsupported envelope schemaVersion and invalid exportedAt values", () => {
      const unsupportedVersion = {
        format: BACKUP_ENVELOPE_FORMAT,
        schemaVersion: 1,
        exportedAt: "2026-12-20T12:00:00.000Z",
        workspace: makeSnapshot(),
      };
      expect(importWorkspaceBackup(JSON.stringify(unsupportedVersion)).ok).toBe(false);

      for (const badDate of [
        "2026",
        "12/20/2026",
        "not-a-date",
        "2026-02-31T00:00:00.000Z",
        12345,
      ]) {
        const badEnvelope = {
          format: BACKUP_ENVELOPE_FORMAT,
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          exportedAt: badDate,
          workspace: makeSnapshot(),
        };
        const result = importWorkspaceBackup(JSON.stringify(badEnvelope));
        if (result.ok) {
          throw new Error(`Expected invalid exportedAt (${String(badDate)}) to fail`);
        }
        expect(result.error).toMatch(/export timestamp/i);
      }
    });

    it("rejects snapshots with zero valid lists and includes drop diagnostics", () => {
      const noLists = {
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        lists: [{ id: "", title: "Broken" }],
        tasks: [],
        updatedAt: 1000,
      };
      const result = importWorkspaceBackup(JSON.stringify(noLists));
      if (result.ok) {
        throw new Error("Expected empty valid lists to fail");
      }
      expect(result.error).toMatch(/at least one list/i);
      expect(result.error).toMatch(/Dropped 1 invalid list/i);
    });
  });

  describe("importWorkspaceBackup warnings and length clamping", () => {
    it("emits explicit warnings for dropped, duplicate, promoted, reopened, and clamped entries", () => {
      const raw = {
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        updatedAt: 5000,
        lists: [
          makeList({
            id: "l1",
            title: `  ${"L".repeat(MAX_LIST_TITLE_LENGTH + 15)}  `,
          }),
          makeList({ id: "l2", title: `  ${"S".repeat(MAX_LIST_TITLE_LENGTH)}  ` }),
          makeList({ id: "l1", title: "Duplicate list" }),
          { id: "bad-list", title: "   " },
        ],
        tasks: [
          makeTask({
            id: "t-parent",
            listId: "l1",
            parentId: null,
            title: `  ${"T".repeat(MAX_TASK_TITLE_LENGTH + 20)}  `,
            notes: `  ${"N".repeat(MAX_TASK_NOTES_LENGTH + 50)}`,
            isCompleted: true,
            completedAt: 3000,
          }),
          makeTask({
            id: "t-active-child",
            listId: "l1",
            parentId: "t-parent",
            isCompleted: false,
            completedAt: null,
          }),
          makeTask({
            id: "t-depth2",
            listId: "l1",
            parentId: "t-active-child",
          }),
          makeTask({
            id: "t-cross-list",
            listId: "l2",
            parentId: "t-parent",
          }),
          makeTask({
            id: "t-orphan",
            listId: "l1",
            parentId: "non-existent",
          }),
          makeTask({
            id: "t-self",
            listId: "l1",
            parentId: "t-self",
          }),
          makeTask({ id: "t-orphan", listId: "l1", title: "Duplicate task" }),
          makeTask({ id: "t-missing-list", listId: "gone-list" }),
          { id: "t-invalid", listId: "l1" },
        ],
      };

      const result = importWorkspaceBackup(JSON.stringify(raw));
      if (!result.ok) {
        throw new Error(`Expected import with repairs to succeed, got: ${result.error}`);
      }

      expect(result.snapshot.lists).toHaveLength(2);
      expect(result.snapshot.lists[0].title).toHaveLength(MAX_LIST_TITLE_LENGTH);
      // Whitespace-padded title whose trimmed length equals the limit must not be flagged.
      expect(result.snapshot.lists[1].title).toHaveLength(MAX_LIST_TITLE_LENGTH);

      const parent = result.snapshot.tasks.find((task) => task.id === "t-parent");
      expect(parent?.title).toHaveLength(MAX_TASK_TITLE_LENGTH);
      // Notes must NOT be trimmed, only sliced.
      expect(parent?.notes.startsWith("  N")).toBe(true);
      expect(parent?.notes).toHaveLength(MAX_TASK_NOTES_LENGTH);
      expect(parent?.isCompleted).toBe(false);
      expect(parent?.completedAt).toBeNull();

      for (const promotedId of ["t-depth2", "t-cross-list", "t-orphan", "t-self"]) {
        expect(result.snapshot.tasks.find((task) => task.id === promotedId)?.parentId).toBeNull();
      }

      expect(result.warnings).toEqual([
        "Dropped 1 invalid list.",
        "Dropped 1 duplicate list.",
        "Truncated 1 list title to 1024 characters.",
        "Dropped 1 invalid task.",
        "Dropped 1 task referencing a missing or invalid list.",
        "Dropped 1 duplicate task.",
        "Truncated 1 task title to 1024 characters.",
        "Truncated 1 task note to 8192 characters.",
        "Promoted 4 subtasks to top-level tasks due to missing or invalid parents.",
        "Reopened 1 completed parent task that had active subtasks.",
      ]);
    });
  });
});
