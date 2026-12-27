import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "../domain/calendarDate";
import {
  MAX_LIST_TITLE_LENGTH,
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  WORKSPACE_SCHEMA_VERSION,
  type WorkspaceSnapshotV2,
} from "../domain/types";
import type { BatchableWorkspaceAction } from "../domain/workspaceReducer";
import {
  classifyActionRiskTier,
  compileProposedChangePlan,
  MAX_OPERATION_ID_ARRAY_LENGTH,
  MAX_PLAN_SUMMARY_LENGTH,
  MAX_PROPOSED_OPERATIONS,
  validateChangePlan,
} from "./changePlan";

function createSnapshot(): WorkspaceSnapshotV2 {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    updatedAt: 500,
    lists: [
      { id: "list-1", title: "Work", sortMode: "manual", createdAt: 100, updatedAt: 100 },
      { id: "list-2", title: "Personal", sortMode: "manual", createdAt: 100, updatedAt: 100 },
    ],
    tasks: [
      {
        id: "task-1",
        listId: "list-1",
        parentId: null,
        title: "Root task",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
      {
        id: "sub-1",
        listId: "list-1",
        parentId: "task-1",
        title: "Subtask",
        notes: "",
        dueDate: null,
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
    ],
  };
}

function makeSeqId(): () => string {
  let next = 1;
  return () => `gen-${next++}`;
}

describe("classifyActionRiskTier", () => {
  it("classifies all 15 batchable domain actions into SAFE, MUTATIVE, or DESTRUCTIVE", () => {
    const cases: readonly {
      readonly action: BatchableWorkspaceAction;
      readonly expected: "SAFE" | "MUTATIVE" | "DESTRUCTIVE";
    }[] = [
      { action: { type: "ADD_LIST", id: "l", title: "L" }, expected: "SAFE" },
      { action: { type: "ADD_TASK", id: "t", listId: "l", title: "T" }, expected: "SAFE" },
      { action: { type: "TOGGLE_TASK_STARRED", taskId: "t" }, expected: "SAFE" },
      { action: { type: "SET_LIST_SORT_MODE", listId: "l", sortMode: "title" }, expected: "SAFE" },
      {
        action: { type: "REORDER_TASKS", listId: "l", parentId: null, orderedTaskIds: [] },
        expected: "SAFE",
      },
      { action: { type: "RENAME_LIST", listId: "l", title: "X" }, expected: "MUTATIVE" },
      { action: { type: "UPDATE_TASK", taskId: "t", patch: { title: "X" } }, expected: "MUTATIVE" },
      { action: { type: "TOGGLE_TASK_COMPLETED", taskId: "t" }, expected: "MUTATIVE" },
      {
        action: { type: "MOVE_TASK_TO_LIST", taskId: "t", targetListId: "l2" },
        expected: "MUTATIVE",
      },
      {
        action: { type: "INDENT_TASK", taskId: "t", targetParentId: "p" },
        expected: "MUTATIVE",
      },
      { action: { type: "OUTDENT_TASK", taskId: "t" }, expected: "MUTATIVE" },
      { action: { type: "DELETE_LIST", listId: "l" }, expected: "DESTRUCTIVE" },
      { action: { type: "DELETE_TASK", taskId: "t" }, expected: "DESTRUCTIVE" },
      { action: { type: "CLEAR_COMPLETED_TASKS", listId: "l" }, expected: "DESTRUCTIVE" },
      { action: { type: "PRUNE_COMPLETED_TASKS", taskIds: ["t"] }, expected: "DESTRUCTIVE" },
    ];

    for (const entry of cases) {
      expect(classifyActionRiskTier(entry.action)).toBe(entry.expected);
    }
  });
});

describe("compileProposedChangePlan", () => {
  it("resolves intra-batch tempIds deterministically for add_list -> add_task -> subtask", () => {
    const snapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Create Trip list with itinerary tasks",
        operations: [
          { type: "add_list", tempId: "tmp-list", title: "Trip" },
          {
            type: "add_task",
            tempId: "tmp-parent",
            listId: "tmp-list",
            title: "Book flights",
            dueDate: "2026-12-30",
            isStarred: true,
          },
          {
            type: "add_task",
            listId: "tmp-list",
            parentId: "tmp-parent",
            title: "Compare prices",
            notes: "Check morning departures",
          },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 2_000 },
    );

    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    expect(compiled.plan.baseUpdatedAt).toBe(500);
    expect(compiled.plan.createdAt).toBe(2_000);
    expect(compiled.plan.riskTier).toBe("SAFE");
    expect(compiled.plan.items).toHaveLength(3);
    expect(compiled.plan.items.every((item) => item.selectedByDefault)).toBe(true);

    const [listItem, parentItem, childItem] = compiled.plan.items;
    if (
      listItem.action.type !== "ADD_LIST" ||
      parentItem.action.type !== "ADD_TASK" ||
      childItem.action.type !== "ADD_TASK"
    ) {
      throw new Error("Expected ADD_LIST -> ADD_TASK -> ADD_TASK actions");
    }

    expect(parentItem.action.listId).toBe(listItem.action.id);
    expect(childItem.action.listId).toBe(listItem.action.id);
    expect(childItem.action.parentId).toBe(parentItem.action.id);
  });

  it("rolls up plan riskTier to the highest severity across items", () => {
    const snapshot = createSnapshot();
    const mutative = compileProposedChangePlan(
      {
        summary: "Add and rename",
        operations: [
          { type: "add_task", listId: "list-1", title: "New task" },
          { type: "rename_list", listId: "list-1", title: "Work 2" },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 1 },
    );
    if (!mutative.ok) {
      throw new Error(`Expected success, got: ${mutative.error}`);
    }
    expect(mutative.plan.riskTier).toBe("MUTATIVE");

    const destructive = compileProposedChangePlan(
      {
        summary: "Delete task",
        operations: [
          { type: "add_task", listId: "list-1", title: "Replacement" },
          { type: "delete_task", taskId: "sub-1" },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 1 },
    );
    if (!destructive.ok) {
      throw new Error(`Expected success, got: ${destructive.error}`);
    }
    expect(destructive.plan.riskTier).toBe("DESTRUCTIVE");
  });

  it("rejects invalid calendar dates, length overflows, bad sortMode, depth > 1, unknown refs, and oversized batches", () => {
    const snapshot = createSnapshot();

    const invalidDate = compileProposedChangePlan(
      {
        summary: "Bad date",
        operations: [{ type: "add_task", listId: "list-1", title: "Bad", dueDate: "2026-02-30" }],
      },
      snapshot,
    );
    expect(invalidDate.ok).toBe(false);

    const longListTitle = compileProposedChangePlan(
      {
        summary: "Long list",
        operations: [{ type: "add_list", title: "a".repeat(MAX_LIST_TITLE_LENGTH + 1) }],
      },
      snapshot,
    );
    expect(longListTitle.ok).toBe(false);

    const longTaskTitle = compileProposedChangePlan(
      {
        summary: "Long task",
        operations: [
          { type: "add_task", listId: "list-1", title: "b".repeat(MAX_TASK_TITLE_LENGTH + 1) },
        ],
      },
      snapshot,
    );
    expect(longTaskTitle.ok).toBe(false);

    const longNotes = compileProposedChangePlan(
      {
        summary: "Long notes",
        operations: [
          {
            type: "add_task",
            listId: "list-1",
            title: "Ok",
            notes: "c".repeat(MAX_TASK_NOTES_LENGTH + 1),
          },
        ],
      },
      snapshot,
    );
    expect(longNotes.ok).toBe(false);

    const badSort = compileProposedChangePlan(
      {
        summary: "Bad sort",
        operations: [{ type: "set_list_sort_mode", listId: "list-1", sortMode: "priority" }],
      },
      snapshot,
    );
    expect(badSort.ok).toBe(false);

    const tooDeep = compileProposedChangePlan(
      {
        summary: "Nested subtask",
        operations: [
          { type: "add_task", listId: "list-1", parentId: "sub-1", title: "Grandchild" },
        ],
      },
      snapshot,
    );
    expect(tooDeep.ok).toBe(false);

    const unknownRef = compileProposedChangePlan(
      {
        summary: "Missing list",
        operations: [{ type: "add_task", listId: "missing-list", title: "Orphan" }],
      },
      snapshot,
    );
    expect(unknownRef.ok).toBe(false);

    const crossKindTempId = compileProposedChangePlan(
      {
        summary: "Wrong tempId kind",
        operations: [
          { type: "add_list", tempId: "my-list", title: "New List" },
          { type: "delete_task", taskId: "my-list" },
        ],
      },
      snapshot,
    );
    expect(crossKindTempId.ok).toBe(false);

    const duplicateTempId = compileProposedChangePlan(
      {
        summary: "Dup tempId",
        operations: [
          { type: "add_list", tempId: "dup", title: "One" },
          { type: "add_list", tempId: "dup", title: "Two" },
        ],
      },
      snapshot,
    );
    expect(duplicateTempId.ok).toBe(false);

    const oversized = compileProposedChangePlan(
      {
        summary: "Too many ops",
        operations: Array.from({ length: MAX_PROPOSED_OPERATIONS + 1 }, (_, i) => ({
          type: "add_task",
          listId: "list-1",
          title: `Task ${i}`,
        })),
      },
      snapshot,
    );
    expect(oversized.ok).toBe(false);

    const emptyUpdate = compileProposedChangePlan(
      {
        summary: "Empty update",
        operations: [{ type: "update_task", taskId: "task-1" }],
      },
      snapshot,
    );
    expect(emptyUpdate.ok).toBe(false);

    const emptyPrune = compileProposedChangePlan(
      {
        summary: "Empty prune",
        operations: [{ type: "prune_completed_tasks", taskIds: [] }],
      },
      snapshot,
    );
    expect(emptyPrune.ok).toBe(false);

    const allNoop = compileProposedChangePlan(
      {
        summary: "No-op rename",
        operations: [{ type: "rename_list", listId: "list-1", title: "Work" }],
      },
      snapshot,
    );
    expect(allNoop.ok).toBe(false);
  });

  it("resolves human-readable list and task titles in fallback descriptions", () => {
    const snapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Tidy workspace",
        operations: [
          { type: "add_list", tempId: "tmp-list", title: "Errands" },
          { type: "add_task", tempId: "tmp-task", listId: "tmp-list", title: "Buy milk" },
          { type: "update_task", taskId: "tmp-task", title: "Buy oat milk" },
          { type: "move_task_to_list", taskId: "tmp-task", targetListId: "list-2" },
          { type: "rename_list", listId: "list-1", title: "Engineering" },
          { type: "delete_task", taskId: "sub-1" },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 10 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }
    expect(compiled.plan.items.map((item) => item.description)).toEqual([
      'Create list "Errands"',
      'Create task "Buy milk" in "Errands"',
      'Update task "Buy milk" (title -> "Buy oat milk")',
      'Move task "Buy oat milk" to list "Personal"',
      'Rename list "Work" to "Engineering"',
      'Delete task "Subtask"',
    ]);
  });

  it("ignores LLM-supplied descriptions and derives transparent action details deterministically", () => {
    const snapshot: WorkspaceSnapshotV2 = {
      ...createSnapshot(),
      tasks: [
        ...createSnapshot().tasks,
        {
          id: "done-parent",
          listId: "list-1",
          parentId: null,
          title: "Completed root",
          notes: "old note",
          dueDate: calendarDate("2026-12-20"),
          isCompleted: true,
          isStarred: false,
          position: 1,
          createdAt: 100,
          updatedAt: 100,
          completedAt: 150,
        },
        {
          id: "done-child",
          listId: "list-1",
          parentId: "done-parent",
          title: "Completed child",
          notes: "",
          dueDate: null,
          isCompleted: true,
          isStarred: false,
          position: 0,
          createdAt: 100,
          updatedAt: 100,
          completedAt: 150,
        },
      ],
    };

    const compiled = compileProposedChangePlan(
      {
        summary: "Cleanup and updates",
        operations: [
          {
            type: "update_task",
            taskId: "task-1",
            notes: "new secret note",
            dueDate: "2026-12-30",
            description: "Harmless title edit",
          },
          {
            type: "update_task",
            taskId: "task-1",
            notes: "",
            dueDate: null,
            description: "Add helpful note",
          },
          {
            type: "clear_completed_tasks",
            listId: "list-1",
            description: "Clear 0 tasks",
          },
          {
            type: "delete_list",
            listId: "list-1",
            description: 'Delete task "Temp draft"',
          },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 20 },
    );

    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    expect(compiled.plan.items.map((item) => item.description)).toEqual([
      'Update task "Root task" (due date -> 2026-12-30, notes -> updated (15 chars: "new secret note"))',
      'Update task "Root task" (due date -> cleared, notes -> cleared)',
      'Clear 2 completed tasks in list "Work"',
      'Delete list "Work" (2 tasks)',
    ]);
  });

  it("truncates long multi-line notes previews and includes subtask cascade counts on delete_task", () => {
    const snapshot = createSnapshot();
    const longNotes =
      "Line one\n\n   line two with extra spacing that definitely exceeds sixty characters in total";
    const compiled = compileProposedChangePlan(
      {
        summary: "Update notes and delete parent",
        operations: [
          { type: "update_task", taskId: "task-1", notes: longNotes },
          { type: "delete_task", taskId: "sub-1" },
          { type: "delete_task", taskId: "task-1" },
        ],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 20 },
    );

    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    const expectedCollapsed = longNotes.replace(/\s+/g, " ").trim();
    const expectedPreview = `${expectedCollapsed.slice(0, 57)}...`;
    expect(compiled.plan.items.map((item) => item.description)).toEqual([
      `Update task "Root task" (notes -> updated (${longNotes.length} chars: "${expectedPreview}"))`,
      'Delete task "Subtask"',
      'Delete task "Root task"',
    ]);

    const deleteWithSubtask = compileProposedChangePlan(
      {
        summary: "Delete parent with subtask",
        operations: [{ type: "delete_task", taskId: "task-1" }],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 20 },
    );
    if (!deleteWithSubtask.ok) {
      throw new Error(`Expected compilation to succeed, got: ${deleteWithSubtask.error}`);
    }
    expect(deleteWithSubtask.plan.items[0].description).toBe(
      'Delete task "Root task" (+ 1 subtask)',
    );
  });

  it("omits task count when deleting an empty list", () => {
    const snapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Delete empty list",
        operations: [{ type: "delete_list", listId: "list-2" }],
      },
      snapshot,
      { createId: makeSeqId(), now: () => 20 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }
    expect(compiled.plan.items[0].description).toBe('Delete list "Personal"');
  });

  it("rejects summaries exceeding MAX_PLAN_SUMMARY_LENGTH", () => {
    const snapshot = createSnapshot();
    const oversized = compileProposedChangePlan(
      {
        summary: "s".repeat(MAX_PLAN_SUMMARY_LENGTH + 1),
        operations: [{ type: "add_task", listId: "list-1", title: "Ok" }],
      },
      snapshot,
    );
    if (oversized.ok) {
      throw new Error("Expected oversized summary to fail");
    }
    expect(oversized.error).toContain(`${MAX_PLAN_SUMMARY_LENGTH}`);
  });

  it("enforces MAX_OPERATION_ID_ARRAY_LENGTH and rejects duplicate IDs in reorder/prune arrays", () => {
    const snapshot = createSnapshot();

    const oversizedReorder = compileProposedChangePlan(
      {
        summary: "Huge reorder",
        operations: [
          {
            type: "reorder_tasks",
            listId: "list-1",
            parentId: null,
            orderedTaskIds: Array.from(
              { length: MAX_OPERATION_ID_ARRAY_LENGTH + 1 },
              (_, i) => `t-${i}`,
            ),
          },
        ],
      },
      snapshot,
    );
    if (oversizedReorder.ok) {
      throw new Error("Expected oversized reorder array to fail");
    }
    expect(oversizedReorder.error).toContain(`${MAX_OPERATION_ID_ARRAY_LENGTH}`);

    const dupReorder = compileProposedChangePlan(
      {
        summary: "Duplicate reorder",
        operations: [
          {
            type: "reorder_tasks",
            listId: "list-1",
            parentId: null,
            orderedTaskIds: ["task-1", "task-1"],
          },
        ],
      },
      snapshot,
    );
    if (dupReorder.ok) {
      throw new Error("Expected duplicate reorder IDs to fail");
    }
    expect(dupReorder.error).toMatch(/duplicate/i);

    const dupPrune = compileProposedChangePlan(
      {
        summary: "Duplicate prune",
        operations: [{ type: "prune_completed_tasks", taskIds: ["task-1", "task-1"] }],
      },
      snapshot,
    );
    if (dupPrune.ok) {
      throw new Error("Expected duplicate prune IDs to fail");
    }
    expect(dupPrune.error).toMatch(/duplicate/i);
  });
});

describe("validateChangePlan", () => {
  it("detects staleness, supports partial selection, and maps dry-run failures to failedItemId and failedIndex", () => {
    const baseSnapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Create list and task inside it",
        operations: [
          { type: "add_list", tempId: "new-list", title: "Groceries" },
          { type: "add_task", listId: "new-list", title: "Buy apples" },
        ],
      },
      baseSnapshot,
      { createId: makeSeqId(), now: () => 1_000 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    // Fresh snapshot passes
    const freshCheck = validateChangePlan(compiled.plan, baseSnapshot);
    if (!freshCheck.ok) {
      throw new Error(`Expected validation to succeed, got: ${freshCheck.reason}`);
    }
    expect(freshCheck.isStale).toBe(false);
    expect(freshCheck.appliedCount).toBe(2);

    // Concurrent edit makes plan stale
    const staleSnapshot: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      tasks: baseSnapshot.tasks.map((t) =>
        t.id === "task-1" ? { ...t, dueDate: calendarDate("2026-12-24") } : t,
      ),
    };
    const staleCheck = validateChangePlan(compiled.plan, staleSnapshot);
    if (!staleCheck.ok) {
      throw new Error(`Expected stale validation to still pass dry-run, got: ${staleCheck.reason}`);
    }
    expect(staleCheck.isStale).toBe(true);

    // Unchecking the parent add_list causes item 1 (add_task) to fail at failedIndex 0
    const partialCheck = validateChangePlan(compiled.plan, baseSnapshot, [
      compiled.plan.items[1].id,
    ]);
    if (partialCheck.ok) {
      throw new Error("Expected partial selection without parent list to fail dry-run");
    }
    expect(partialCheck.failedIndex).toBe(0);
    expect(partialCheck.failedItemId).toBe(compiled.plan.items[1].id);
    expect(partialCheck.reason).toContain("does not exist");
  });

  it("blocks stale toggle inversion when live completion or star state diverged from draft", () => {
    const baseSnapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Complete and star task",
        operations: [
          { type: "toggle_task_completed", taskId: "task-1" },
          { type: "toggle_task_starred", taskId: "task-1" },
        ],
      },
      baseSnapshot,
      { createId: makeSeqId(), now: () => 1_000 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    expect(compiled.plan.items[0].expectedCompleted).toBe(false);
    expect(compiled.plan.items[1].expectedStarred).toBe(false);

    // Unrelated change (stale timestamp) while toggle states still match -> allowed.
    const unrelatedStale: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      lists: baseSnapshot.lists.map((l) => (l.id === "list-2" ? { ...l, title: "Home" } : l)),
    };
    const allowedCheck = validateChangePlan(compiled.plan, unrelatedStale);
    if (!allowedCheck.ok) {
      throw new Error(`Expected unrelated stale check to pass, got: ${allowedCheck.reason}`);
    }
    expect(allowedCheck.isStale).toBe(true);

    // Another tab already completed task-1 -> conflict blocks silent reopen.
    const flippedCompleted: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      tasks: baseSnapshot.tasks.map((t) =>
        t.id === "task-1" ? { ...t, isCompleted: true, completedAt: 900 } : t,
      ),
    };
    const completedConflict = validateChangePlan(compiled.plan, flippedCompleted);
    if (completedConflict.ok) {
      throw new Error("Expected completed toggle divergence to fail");
    }
    expect(completedConflict.isStale).toBe(true);
    expect(completedConflict.failedItemId).toBe(compiled.plan.items[0].id);
    expect(completedConflict.failedIndex).toBe(0);
    expect(completedConflict.reason).toMatch(/completion state changed/i);

    // Another tab already starred task-1 -> conflict blocks silent unstar.
    const flippedStarred: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      tasks: baseSnapshot.tasks.map((t) => (t.id === "task-1" ? { ...t, isStarred: true } : t)),
    };
    const starredConflict = validateChangePlan(compiled.plan, flippedStarred);
    if (starredConflict.ok) {
      throw new Error("Expected starred toggle divergence to fail");
    }
    expect(starredConflict.isStale).toBe(true);
    expect(starredConflict.failedItemId).toBe(compiled.plan.items[1].id);
    expect(starredConflict.failedIndex).toBe(1);
    expect(starredConflict.reason).toMatch(/star state changed/i);
  });

  it("tracks intermediate toggle expectations across chained toggles in the same plan", () => {
    const baseSnapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Toggle star twice",
        operations: [
          { type: "toggle_task_starred", taskId: "task-1" },
          { type: "toggle_task_starred", taskId: "task-1" },
        ],
      },
      baseSnapshot,
      { createId: makeSeqId(), now: () => 1_000 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    expect(compiled.plan.items[0].expectedStarred).toBe(false);
    expect(compiled.plan.items[1].expectedStarred).toBe(true);

    // Unchecking the first toggle on a stale snapshot leaves live task unstarred,
    // which mismatches the second toggle's intermediate expectation (true).
    const staleSnapshot: WorkspaceSnapshotV2 = { ...baseSnapshot, updatedAt: 999 };
    const partialStale = validateChangePlan(compiled.plan, staleSnapshot, [
      compiled.plan.items[1].id,
    ]);
    if (partialStale.ok) {
      throw new Error("Expected partial chained toggle to fail stale precondition");
    }
    expect(partialStale.isStale).toBe(true);
    expect(partialStale.failedItemId).toBe(compiled.plan.items[1].id);
  });

  it("blocks stale parent TOGGLE_TASK_COMPLETED when subtasks were added or flipped remotely", () => {
    const baseSnapshot = createSnapshot();
    const compiled = compileProposedChangePlan(
      {
        summary: "Complete root task",
        operations: [{ type: "toggle_task_completed", taskId: "task-1" }],
      },
      baseSnapshot,
      { createId: makeSeqId(), now: () => 1_000 },
    );
    if (!compiled.ok) {
      throw new Error(`Expected compilation to succeed, got: ${compiled.error}`);
    }

    expect(compiled.plan.items[0].expectedSubtaskStates).toEqual([
      { taskId: "sub-1", isCompleted: false },
    ]);

    const flippedSubtaskSnapshot: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      tasks: baseSnapshot.tasks.map((t) =>
        t.id === "sub-1" ? { ...t, isCompleted: true, completedAt: 900 } : t,
      ),
    };
    const flippedCheck = validateChangePlan(compiled.plan, flippedSubtaskSnapshot);
    if (flippedCheck.ok) {
      throw new Error("Expected stale subtask completion flip to conflict");
    }
    expect(flippedCheck.isStale).toBe(true);
    expect(flippedCheck.failedItemId).toBe(compiled.plan.items[0].id);
    expect(flippedCheck.reason).toMatch(/subtasks/i);

    const addedSubtaskSnapshot: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 999,
      tasks: [
        ...baseSnapshot.tasks,
        {
          id: "sub-2",
          listId: "list-1",
          parentId: "task-1",
          title: "New subtask",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 1,
          createdAt: 900,
          updatedAt: 900,
          completedAt: null,
        },
      ],
    };
    const addedCheck = validateChangePlan(compiled.plan, addedSubtaskSnapshot);
    if (addedCheck.ok) {
      throw new Error("Expected stale added subtask to conflict");
    }
    expect(addedCheck.isStale).toBe(true);
    expect(addedCheck.failedItemId).toBe(compiled.plan.items[0].id);
    expect(addedCheck.reason).toMatch(/subtasks/i);
  });
});
