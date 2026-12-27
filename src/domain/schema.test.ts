import { describe, expect, it } from "vite-plus/test";
import {
  createEmptyWorkspace,
  MAX_ENTITY_ID_LENGTH,
  MAX_VALID_TIMESTAMP,
  normalizeTaskPositions,
  parseOrRecoverWorkspace,
  parseWorkspaceSnapshotV2,
  parseWorkspaceSnapshotV2WithDiagnostics,
  recoverWorkspace,
} from "./schema";
import { WORKSPACE_SCHEMA_VERSION, type TaskEntity } from "./types";

describe("schema validation and recovery", () => {
  it("creates an empty workspace with a single default list", () => {
    const snapshot = createEmptyWorkspace({
      now: () => 1_000,
      createId: () => "list-1",
    });

    expect(snapshot).toEqual({
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      lists: [
        {
          id: "list-1",
          title: "My Tasks",
          sortMode: "manual",
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      ],
      tasks: [],
      updatedAt: 1_000,
    });
  });

  it("rejects malformed v2 roots and empty list arrays", () => {
    expect(parseWorkspaceSnapshotV2(null)).toBeNull();
    expect(parseWorkspaceSnapshotV2("bad")).toBeNull();
    expect(parseWorkspaceSnapshotV2({ schemaVersion: 1, lists: [], tasks: [] })).toBeNull();
    expect(
      parseWorkspaceSnapshotV2({
        schemaVersion: 2,
        lists: [],
        tasks: [],
        updatedAt: 1,
      }),
    ).toBeNull();
  });

  it("enforces 1-level subtask invariants, deduplicates IDs, and normalizes positions", () => {
    const raw = {
      schemaVersion: 2,
      updatedAt: 500,
      lists: [
        {
          id: "l1",
          title: "  Work  ",
          sortMode: "manual",
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: "l1",
          title: "Duplicate list should be ignored",
          sortMode: "title",
          createdAt: 20,
          updatedAt: 20,
        },
        {
          id: "l2",
          title: "Personal",
          sortMode: "dueDate",
          createdAt: 15,
          updatedAt: 15,
        },
      ],
      tasks: [
        {
          id: "root-1",
          listId: "l1",
          parentId: null,
          title: "Root task",
          notes: "",
          dueDate: "2026-11-30",
          isCompleted: false,
          isStarred: true,
          position: 10,
          createdAt: 100,
          updatedAt: 100,
          completedAt: null,
        },
        {
          id: "child-1",
          listId: "l1",
          parentId: "root-1",
          title: "Valid child",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 5,
          createdAt: 101,
          updatedAt: 101,
          completedAt: null,
        },
        {
          id: "grandchild-1",
          listId: "l1",
          parentId: "child-1",
          title: "Too deep -> promoted to root",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 2,
          createdAt: 102,
          updatedAt: 102,
          completedAt: null,
        },
        {
          id: "self-parent",
          listId: "l1",
          parentId: "self-parent",
          title: "Self cycle -> promoted to root",
          notes: "",
          dueDate: null,
          isCompleted: true,
          isStarred: false,
          position: 1,
          createdAt: 103,
          updatedAt: 103,
          completedAt: null,
        },
        {
          id: "cross-list-child",
          listId: "l2",
          parentId: "root-1",
          title: "Cross-list parent -> promoted to root",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 104,
          updatedAt: 104,
          completedAt: null,
        },
        {
          id: "invalid-date",
          listId: "l1",
          parentId: null,
          title: "Bad date",
          notes: "",
          dueDate: "2026-02-30",
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 105,
          updatedAt: 105,
          completedAt: null,
        },
        {
          id: "orphan-list",
          listId: "missing-list",
          parentId: null,
          title: "Missing list",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 106,
          updatedAt: 106,
          completedAt: null,
        },
      ],
    };

    const parsed = parseWorkspaceSnapshotV2(raw);
    expect(parsed).not.toBeNull();
    if (!parsed) return;

    expect(parsed.lists).toHaveLength(2);
    expect(parsed.lists[0].title).toBe("Work");

    expect(parsed.tasks.map((t) => t.id)).toEqual([
      "root-1",
      "child-1",
      "grandchild-1",
      "self-parent",
      "cross-list-child",
    ]);

    const byId = new Map(parsed.tasks.map((t) => [t.id, t]));
    expect(byId.get("child-1")?.parentId).toBe("root-1");
    expect(byId.get("grandchild-1")?.parentId).toBeNull();
    expect(byId.get("self-parent")?.parentId).toBeNull();
    expect(byId.get("self-parent")?.completedAt).toBe(103);
    expect(byId.get("cross-list-child")?.parentId).toBeNull();

    // Dense positions for l1 roots: self-parent(1->0), grandchild-1(2->1), root-1(10->2)
    expect(byId.get("self-parent")?.position).toBe(0);
    expect(byId.get("grandchild-1")?.position).toBe(1);
    expect(byId.get("root-1")?.position).toBe(2);
    expect(byId.get("child-1")?.position).toBe(0);
  });

  it("resolves workspace from valid v2, warns on invalid v2, or starts fresh when missing", () => {
    const empty = parseOrRecoverWorkspace({}, { now: () => 1, createId: () => "l" });
    expect(empty.source).toBe("fresh");
    expect(empty.warning).toBeUndefined();

    const validV2 = createEmptyWorkspace({ now: () => 10, createId: () => "l1" });
    const loaded = parseOrRecoverWorkspace(
      { v2Raw: validV2 },
      { now: () => 20, createId: () => "other" },
    );
    expect(loaded).toEqual({ snapshot: validV2, source: "v2" });

    const invalidV2 = parseOrRecoverWorkspace(
      { v2Raw: { schemaVersion: 999 } },
      { now: () => 1, createId: () => "l" },
    );
    expect(invalidV2.source).toBe("fresh");
    expect(invalidV2.warning).toMatch(/corrupted/);
  });

  describe("recoverWorkspace", () => {
    const options = { now: () => 1, createId: () => "l" };

    it("starts fresh without a warning when nothing was stored", () => {
      const result = recoverWorkspace({ hasInvalidV2: false }, options);
      expect(result.source).toBe("fresh");
      expect(result.warning).toBeUndefined();
    });

    it("falls back to a fresh workspace with a warning when v2 data is invalid", () => {
      expect(recoverWorkspace({ hasInvalidV2: true }, options)).toMatchObject({
        source: "fresh",
        warning: expect.stringMatching(/corrupted/),
      });
    });
  });

  describe("active subtask under a completed parent", () => {
    function rawTask(overrides: Record<string, unknown>) {
      return {
        listId: "l1",
        parentId: null,
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 10,
        updatedAt: 10,
        completedAt: null,
        ...overrides,
      };
    }

    function parseTasks(tasks: readonly Record<string, unknown>[]) {
      const snapshot = parseWorkspaceSnapshotV2({
        schemaVersion: 2,
        updatedAt: 1,
        lists: [{ id: "l1", title: "L", sortMode: "manual", createdAt: 1, updatedAt: 1 }],
        tasks,
      });
      expect(snapshot).not.toBeNull();
      return new Map(snapshot?.tasks.map((task) => [task.id, task]));
    }

    it("reopens the completed parent instead of hiding the open subtask", () => {
      const tasks = parseTasks([
        rawTask({ id: "p", title: "Parent", isCompleted: true, completedAt: 50 }),
        rawTask({ id: "c", title: "Child", parentId: "p" }),
      ]);

      expect(tasks.get("p")).toMatchObject({ isCompleted: false, completedAt: null });
      expect(tasks.get("c")).toMatchObject({ isCompleted: false, parentId: "p" });
    });

    it("leaves a completed parent alone when all its subtasks are completed", () => {
      const tasks = parseTasks([
        rawTask({ id: "p", title: "Parent", isCompleted: true, completedAt: 50 }),
        rawTask({ id: "c", title: "Child", parentId: "p", isCompleted: true, completedAt: 50 }),
      ]);

      expect(tasks.get("p")).toMatchObject({ isCompleted: true, completedAt: 50 });
    });

    it("does not reopen a parent because of an orphaned subtask promoted to root", () => {
      const tasks = parseTasks([
        rawTask({ id: "p", title: "Parent", isCompleted: true, completedAt: 50 }),
        rawTask({ id: "c", title: "Child", parentId: "missing" }),
      ]);

      expect(tasks.get("p")).toMatchObject({ isCompleted: true, completedAt: 50 });
      expect(tasks.get("c")?.parentId).toBeNull();
    });
  });

  it("normalizes positions stably using createdAt tie-breaker", () => {
    const tasks: TaskEntity[] = [
      {
        id: "b",
        listId: "l1",
        parentId: null,
        title: "B",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 5,
        createdAt: 20,
        updatedAt: 20,
        completedAt: null,
      },
      {
        id: "a",
        listId: "l1",
        parentId: null,
        title: "A",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 5,
        createdAt: 10,
        updatedAt: 10,
        completedAt: null,
      },
    ];

    const normalized = normalizeTaskPositions(tasks);
    expect(normalized.find((t) => t.id === "a")?.position).toBe(0);
    expect(normalized.find((t) => t.id === "b")?.position).toBe(1);
  });

  it("orders exact (position, createdAt) ties by id on load, whatever the stored array order", () => {
    const stored = (ids: readonly string[]) => ({
      schemaVersion: 2,
      updatedAt: 1,
      lists: [{ id: "l1", title: "Work", sortMode: "manual", createdAt: 1, updatedAt: 1 }],
      tasks: ids.map((id) => ({
        id,
        listId: "l1",
        parentId: null,
        title: id,
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 5,
        updatedAt: 5,
        completedAt: null,
      })),
    });
    const order = (ids: readonly string[]) =>
      parseWorkspaceSnapshotV2(stored(ids))
        ?.tasks.map((task) => [task.id, task.position] as const)
        .sort((a, b) => a[1] - b[1]);

    const expected = [
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ];
    expect(order(["c", "a", "b"])).toEqual(expected);
    expect(order(["b", "c", "a"])).toEqual(expected);
  });

  describe("untrusted entity validation", () => {
    const validList = { id: "l1", title: "Work", sortMode: "manual", createdAt: 1, updatedAt: 1 };
    const validTask = {
      id: "t1",
      listId: "l1",
      parentId: null,
      title: "Task",
      notes: "",
      dueDate: null,
      isCompleted: false,
      isStarred: false,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };

    function parse(overrides: { lists?: unknown[]; tasks?: unknown[]; updatedAt?: unknown }) {
      return parseWorkspaceSnapshotV2({
        schemaVersion: 2,
        updatedAt: 99,
        lists: [validList],
        tasks: [],
        ...overrides,
      });
    }

    it.each([
      ["a non-object entry", "nope"],
      ["an empty id", { ...validList, id: "" }],
      ["a blank title", { ...validList, title: "   " }],
      ["an unknown sort mode", { ...validList, sortMode: "random" }],
      ["a non-finite createdAt", { ...validList, createdAt: Number.NaN }],
    ])("drops a list with %s and rejects the snapshot when none is left", (_label, list) => {
      expect(parse({ lists: [list] })).toBeNull();
    });

    it("keeps the first of two lists sharing an id and drops invalid siblings", () => {
      const snapshot = parse({
        lists: [validList, { ...validList, title: "Duplicate" }, { ...validList, id: "" }],
      });
      expect(snapshot?.lists).toEqual([validList]);
    });

    it.each([
      ["a task in an unknown list", { ...validTask, listId: "ghost" }],
      ["a non-string notes field", { ...validTask, notes: 5 }],
      ["a non-boolean isCompleted", { ...validTask, isCompleted: "yes" }],
      ["a non-string parentId", { ...validTask, parentId: 3 }],
      ["an empty-string parentId", { ...validTask, parentId: "" }],
      ["an invalid dueDate", { ...validTask, dueDate: "2025-13-45" }],
      ["a non-numeric completedAt", { ...validTask, completedAt: "later" }],
      ["a duplicate id", validTask],
    ])("drops a task with %s but keeps the valid one", (_label, task) => {
      const snapshot = parse({ tasks: [validTask, task] });
      expect(snapshot?.tasks.map((entry) => entry.id)).toEqual(["t1"]);
    });

    it("stamps completedAt from updatedAt when a completed task has none", () => {
      const snapshot = parse({
        tasks: [{ ...validTask, isCompleted: true, completedAt: null, updatedAt: 42 }],
      });
      expect(snapshot?.tasks[0]).toMatchObject({ isCompleted: true, completedAt: 42 });
    });

    it("falls back to the newest list timestamp when the root updatedAt is missing", () => {
      const snapshot = parse({
        lists: [validList, { ...validList, id: "l2", updatedAt: 7 }],
        updatedAt: undefined,
      });
      expect(snapshot?.updatedAt).toBe(7);
    });

    it("does not collide sibling groups for __root__ IDs or :: delimiters in normalizeTaskPositions", () => {
      const makeTask = (
        id: string,
        listId: string,
        parentId: string | null,
        position: number,
      ): TaskEntity => ({
        id,
        listId,
        parentId,
        title: id,
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      });

      const normalized = normalizeTaskPositions([
        makeTask("__root__", "list-1", null, 0),
        makeTask("sub-of-root-sentinel", "list-1", "__root__", 10),
        makeTask("t1", "a", "b::c", 5),
        makeTask("t2", "a::b", "c", 5),
      ]);
      const byId = new Map(normalized.map((task) => [task.id, task]));
      expect(byId.get("__root__")?.position).toBe(0);
      expect(byId.get("sub-of-root-sentinel")?.position).toBe(0);
      expect(byId.get("t1")?.position).toBe(0);
      expect(byId.get("t2")?.position).toBe(0);
    });

    it("rejects negative, float, unsafe-integer, and saturating timestamps", () => {
      for (const badTs of [
        -1,
        1.5,
        MAX_VALID_TIMESTAMP + 1,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expect(parse({ lists: [{ ...validList, createdAt: badTs }] })).toBeNull();
        expect(parse({ lists: [{ ...validList, updatedAt: badTs }] })).toBeNull();
        const badTaskCreated = parse({ tasks: [{ ...validTask, createdAt: badTs }] });
        expect(badTaskCreated?.tasks).toEqual([]);
        const badTaskUpdated = parse({ tasks: [{ ...validTask, updatedAt: badTs }] });
        expect(badTaskUpdated?.tasks).toEqual([]);
        const badCompleted = parse({
          tasks: [{ ...validTask, isCompleted: true, completedAt: badTs }],
        });
        expect(badCompleted?.tasks).toEqual([]);
      }
      expect(parse({ lists: [{ ...validList, updatedAt: MAX_VALID_TIMESTAMP }] })).not.toBeNull();
    });

    it("rejects entity IDs with whitespace, control chars, or exceeding MAX_ENTITY_ID_LENGTH under strict import", () => {
      const longId = "x".repeat(MAX_ENTITY_ID_LENGTH + 1);
      const result = parseWorkspaceSnapshotV2WithDiagnostics(
        {
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 100,
          lists: [
            validList,
            { ...validList, id: " list-ws " },
            { ...validList, id: "list inner" },
            { ...validList, id: "list\u0000ctl" },
            { ...validList, id: longId },
          ],
          tasks: [
            validTask,
            { ...validTask, id: " task-ws " },
            { ...validTask, id: "task\tinner" },
            { ...validTask, id: "task\u007fctl" },
            { ...validTask, id: longId },
            { ...validTask, id: "child-bad-parent", parentId: " parent-ws " },
            { ...validTask, id: "child-long-parent", parentId: longId },
          ],
        },
        { enforceLengthLimits: true },
      );

      expect(result.snapshot?.lists.map((l) => l.id)).toEqual([validList.id]);
      expect(result.snapshot?.tasks.map((t) => t.id)).toEqual([validTask.id]);
      expect(result.warnings.some((w) => /invalid ID/i.test(w) && /4 lists/i.test(w))).toBe(true);
      expect(result.warnings.some((w) => /invalid ID/i.test(w) && /6 tasks/i.test(w))).toBe(true);
    });
  });
});
