import { addCalendarDays, compareCalendarDates, type CalendarDate } from "../domain/calendarDate";
import type { TaskEntity, WorkspaceSnapshotV2 } from "../domain/types";
import { compileProposedChangePlan, MAX_PROPOSED_OPERATIONS, type ChangePlan } from "./changePlan";
import type { AgentToolDeclaration } from "./transport";

export const PROPOSE_WORKSPACE_CHANGES_TOOL_NAME = "propose_workspace_changes";

export const DEFAULT_TASK_QUERY_LIMIT = 50;
export const MAX_TASK_QUERY_LIMIT = 200;
export const DEFAULT_UPCOMING_DAYS = 7;
export const MAX_UPCOMING_DAYS = 90;

export interface ToolExecutionContext {
  readonly snapshot: WorkspaceSnapshotV2;
  readonly today: CalendarDate;
  readonly createId?: () => string;
  readonly now?: () => number;
}

export type ToolExecutionOutcome =
  | {
      readonly kind: "read_result";
      readonly result: string;
    }
  | {
      readonly kind: "change_plan";
      readonly plan: ChangePlan;
      readonly result: string;
    }
  | {
      readonly kind: "error";
      readonly result: string;
    };

export const READ_ONLY_TOOL_DECLARATIONS: readonly AgentToolDeclaration[] = [
  {
    name: "list_lists",
    description:
      "List all task lists in the workspace along with their sort mode and active/completed task counts.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_tasks",
    description:
      "Retrieve tasks from the workspace with optional filters for listId, completion status, starred flag, and result limit.",
    parameters: {
      type: "object",
      properties: {
        listId: {
          type: "string",
          description: "Optional list ID to restrict results to a single list.",
        },
        includeCompleted: {
          type: "boolean",
          description: "Whether to include completed tasks. Defaults to false.",
        },
        starredOnly: {
          type: "boolean",
          description: "When true, return only starred tasks. Defaults to false.",
        },
        limit: {
          type: "integer",
          description: `Maximum number of tasks to return (1..${MAX_TASK_QUERY_LIMIT}). Defaults to ${DEFAULT_TASK_QUERY_LIMIT}.`,
        },
      },
    },
  },
  {
    name: "search_tasks",
    description: "Case-insensitive substring search across task titles and notes.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Non-empty search query matched against task title and notes.",
        },
        listId: {
          type: "string",
          description: "Optional list ID to restrict the search scope.",
        },
        includeCompleted: {
          type: "boolean",
          description: "Whether to include completed tasks. Defaults to false.",
        },
        limit: {
          type: "integer",
          description: `Maximum number of matching tasks to return (1..${MAX_TASK_QUERY_LIMIT}). Defaults to ${DEFAULT_TASK_QUERY_LIMIT}.`,
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_overdue_and_upcoming",
    description:
      "Return active tasks with due dates grouped into overdue, dueToday, and upcoming within daysAhead days from today.",
    parameters: {
      type: "object",
      properties: {
        daysAhead: {
          type: "integer",
          description: `Number of days ahead to include in upcoming (0..${MAX_UPCOMING_DAYS}). Defaults to ${DEFAULT_UPCOMING_DAYS}.`,
        },
        listId: {
          type: "string",
          description: "Optional list ID to filter tasks.",
        },
        limit: {
          type: "integer",
          description: `Maximum total number of tasks to return across buckets (1..${MAX_TASK_QUERY_LIMIT}). Defaults to ${DEFAULT_TASK_QUERY_LIMIT}.`,
        },
      },
    },
  },
];

export const PROPOSE_WORKSPACE_CHANGES_TOOL: AgentToolDeclaration = {
  name: PROPOSE_WORKSPACE_CHANGES_TOOL_NAME,
  description:
    "Propose a validated, atomic batch of workspace changes for user review. Changes are NOT applied automatically; the user reviews and confirms them. Supports tempId references for intra-batch dependencies (e.g., add_list -> add_task or parent add_task -> subtask add_task).",
  parameters: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description: "Concise user-facing summary of the proposed changes.",
      },
      operations: {
        type: "array",
        description: `Ordered list of 1 to ${MAX_PROPOSED_OPERATIONS} workspace mutations.`,
        items: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: [
                "add_list",
                "rename_list",
                "delete_list",
                "set_list_sort_mode",
                "add_task",
                "update_task",
                "toggle_task_completed",
                "toggle_task_starred",
                "delete_task",
                "clear_completed_tasks",
                "move_task_to_list",
                "indent_task",
                "outdent_task",
                "reorder_tasks",
                "prune_completed_tasks",
              ],
            },
            tempId: {
              type: "string",
              description:
                "Temporary identifier for add_list or add_task reused later in the batch.",
            },
            description: {
              type: "string",
              description: "Optional human-readable label for this individual change.",
            },
            listId: { type: "string" },
            targetListId: { type: "string" },
            taskId: { type: "string" },
            parentId: { type: ["string", "null"] },
            targetParentId: { type: "string" },
            title: { type: "string" },
            notes: { type: "string" },
            dueDate: {
              type: ["string", "null"],
              description: "Local calendar date in YYYY-MM-DD format, or null to clear.",
            },
            isStarred: { type: "boolean" },
            sortMode: {
              type: "string",
              enum: ["manual", "dueDate", "title"],
            },
            orderedTaskIds: {
              type: "array",
              items: { type: "string" },
            },
            taskIds: {
              type: "array",
              items: { type: "string" },
            },
          },
          required: ["type"],
        },
      },
    },
    required: ["summary", "operations"],
  },
};

export const AGENT_TOOL_DECLARATIONS: readonly AgentToolDeclaration[] = [
  ...READ_ONLY_TOOL_DECLARATIONS,
  PROPOSE_WORKSPACE_CHANGES_TOOL,
];

function clampInteger(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fallback;
  }
  const truncated = Math.trunc(raw);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

function resolveOptionalListId(
  rawListId: unknown,
  snapshot: WorkspaceSnapshotV2,
):
  | { readonly ok: true; readonly listId?: string }
  | { readonly ok: false; readonly error: string } {
  if (rawListId === undefined) {
    return { ok: true };
  }
  if (typeof rawListId !== "string" || rawListId.trim().length === 0) {
    return { ok: false, error: "listId must be a non-empty string." };
  }
  const trimmed = rawListId.trim();
  if (!snapshot.lists.some((list) => list.id === trimmed)) {
    return { ok: false, error: `List "${trimmed}" does not exist.` };
  }
  return { ok: true, listId: trimmed };
}

function serializeTaskSummary(
  task: TaskEntity,
  listTitleById: ReadonlyMap<string, string>,
): Record<string, unknown> {
  return {
    id: task.id,
    listId: task.listId,
    listTitle: listTitleById.get(task.listId) ?? "Unknown",
    parentId: task.parentId,
    title: task.title,
    notes: task.notes,
    dueDate: task.dueDate,
    isCompleted: task.isCompleted,
    isStarred: task.isStarred,
    position: task.position,
  };
}

function buildListTitleMap(snapshot: WorkspaceSnapshotV2): Map<string, string> {
  const map = new Map<string, string>();
  for (const list of snapshot.lists) {
    map.set(list.id, list.title);
  }
  return map;
}

function executeListLists(snapshot: WorkspaceSnapshotV2): ToolExecutionOutcome {
  const activeCountByList = new Map<string, number>();
  const completedCountByList = new Map<string, number>();

  for (const task of snapshot.tasks) {
    if (task.isCompleted) {
      completedCountByList.set(task.listId, (completedCountByList.get(task.listId) ?? 0) + 1);
    } else {
      activeCountByList.set(task.listId, (activeCountByList.get(task.listId) ?? 0) + 1);
    }
  }

  const lists = snapshot.lists.map((list) => {
    const activeTaskCount = activeCountByList.get(list.id) ?? 0;
    const completedTaskCount = completedCountByList.get(list.id) ?? 0;
    return {
      id: list.id,
      title: list.title,
      sortMode: list.sortMode,
      activeTaskCount,
      completedTaskCount,
      totalTaskCount: activeTaskCount + completedTaskCount,
    };
  });

  return {
    kind: "read_result",
    result: JSON.stringify({ lists, totalLists: lists.length }),
  };
}

function executeGetTasks(
  args: Record<string, unknown>,
  snapshot: WorkspaceSnapshotV2,
): ToolExecutionOutcome {
  const listFilter = resolveOptionalListId(args.listId, snapshot);
  if (!listFilter.ok) {
    return { kind: "error", result: JSON.stringify({ error: listFilter.error }) };
  }

  const includeCompleted = args.includeCompleted === true;
  const starredOnly = args.starredOnly === true;
  const limit = clampInteger(args.limit, DEFAULT_TASK_QUERY_LIMIT, 1, MAX_TASK_QUERY_LIMIT);

  const matching = snapshot.tasks.filter((task) => {
    if (listFilter.listId !== undefined && task.listId !== listFilter.listId) {
      return false;
    }
    if (!includeCompleted && task.isCompleted) {
      return false;
    }
    if (starredOnly && !task.isStarred) {
      return false;
    }
    return true;
  });

  const listTitleById = buildListTitleMap(snapshot);
  const tasks = matching.slice(0, limit).map((task) => serializeTaskSummary(task, listTitleById));

  return {
    kind: "read_result",
    result: JSON.stringify({
      tasks,
      returnedCount: tasks.length,
      totalMatching: matching.length,
      truncated: matching.length > tasks.length,
    }),
  };
}

function executeSearchTasks(
  args: Record<string, unknown>,
  snapshot: WorkspaceSnapshotV2,
): ToolExecutionOutcome {
  if (typeof args.query !== "string" || args.query.trim().length === 0) {
    return {
      kind: "error",
      result: JSON.stringify({ error: "query must be a non-empty string." }),
    };
  }

  const listFilter = resolveOptionalListId(args.listId, snapshot);
  if (!listFilter.ok) {
    return { kind: "error", result: JSON.stringify({ error: listFilter.error }) };
  }

  const normalizedQuery = args.query.trim().toLowerCase();
  const includeCompleted = args.includeCompleted === true;
  const limit = clampInteger(args.limit, DEFAULT_TASK_QUERY_LIMIT, 1, MAX_TASK_QUERY_LIMIT);

  const matching = snapshot.tasks.filter((task) => {
    if (listFilter.listId !== undefined && task.listId !== listFilter.listId) {
      return false;
    }
    if (!includeCompleted && task.isCompleted) {
      return false;
    }
    return (
      task.title.toLowerCase().includes(normalizedQuery) ||
      task.notes.toLowerCase().includes(normalizedQuery)
    );
  });

  const listTitleById = buildListTitleMap(snapshot);
  const tasks = matching.slice(0, limit).map((task) => serializeTaskSummary(task, listTitleById));

  return {
    kind: "read_result",
    result: JSON.stringify({
      query: args.query.trim(),
      tasks,
      returnedCount: tasks.length,
      totalMatching: matching.length,
      truncated: matching.length > tasks.length,
    }),
  };
}

function executeGetOverdueAndUpcoming(
  args: Record<string, unknown>,
  snapshot: WorkspaceSnapshotV2,
  today: CalendarDate,
): ToolExecutionOutcome {
  const listFilter = resolveOptionalListId(args.listId, snapshot);
  if (!listFilter.ok) {
    return { kind: "error", result: JSON.stringify({ error: listFilter.error }) };
  }

  const daysAhead = clampInteger(args.daysAhead, DEFAULT_UPCOMING_DAYS, 0, MAX_UPCOMING_DAYS);
  const horizonDate = addCalendarDays(today, daysAhead);
  const listTitleById = buildListTitleMap(snapshot);

  const overdue: TaskEntity[] = [];
  const dueToday: TaskEntity[] = [];
  const upcoming: TaskEntity[] = [];

  for (const task of snapshot.tasks) {
    if (task.isCompleted || task.dueDate === null) {
      continue;
    }
    if (listFilter.listId !== undefined && task.listId !== listFilter.listId) {
      continue;
    }

    const cmpToday = compareCalendarDates(task.dueDate, today);
    if (cmpToday < 0) {
      overdue.push(task);
    } else if (cmpToday === 0) {
      dueToday.push(task);
    } else if (compareCalendarDates(task.dueDate, horizonDate) <= 0) {
      upcoming.push(task);
    }
  }

  const sortByDueDate = (a: TaskEntity, b: TaskEntity): number => {
    if (a.dueDate === null || b.dueDate === null) return 0;
    const cmp = compareCalendarDates(a.dueDate, b.dueDate);
    if (cmp !== 0) return cmp;
    return a.position - b.position;
  };

  overdue.sort(sortByDueDate);
  dueToday.sort((a, b) => a.position - b.position);
  upcoming.sort(sortByDueDate);

  const limit = clampInteger(args.limit, DEFAULT_TASK_QUERY_LIMIT, 1, MAX_TASK_QUERY_LIMIT);
  const totalMatching = overdue.length + dueToday.length + upcoming.length;

  let remaining = limit;
  const limitedOverdue = overdue.slice(0, remaining);
  remaining -= limitedOverdue.length;
  const limitedDueToday = dueToday.slice(0, remaining);
  remaining -= limitedDueToday.length;
  const limitedUpcoming = upcoming.slice(0, remaining);
  const returnedCount = limitedOverdue.length + limitedDueToday.length + limitedUpcoming.length;

  return {
    kind: "read_result",
    result: JSON.stringify({
      today,
      daysAhead,
      horizonDate,
      overdue: limitedOverdue.map((task) => serializeTaskSummary(task, listTitleById)),
      dueToday: limitedDueToday.map((task) => serializeTaskSummary(task, listTitleById)),
      upcoming: limitedUpcoming.map((task) => serializeTaskSummary(task, listTitleById)),
      returnedCount,
      totalMatching,
      truncated: totalMatching > returnedCount,
    }),
  };
}

/**
 * Pure dispatcher for Phase 1 read-only tools and Phase 2 `propose_workspace_changes`.
 * Never mutates `context.snapshot`.
 */
export function executeAgentTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): ToolExecutionOutcome {
  switch (name) {
    case "list_lists":
      return executeListLists(context.snapshot);

    case "get_tasks":
      return executeGetTasks(args, context.snapshot);

    case "search_tasks":
      return executeSearchTasks(args, context.snapshot);

    case "get_overdue_and_upcoming":
      return executeGetOverdueAndUpcoming(args, context.snapshot, context.today);

    case PROPOSE_WORKSPACE_CHANGES_TOOL_NAME: {
      const compiled = compileProposedChangePlan(args, context.snapshot, {
        createId: context.createId,
        now: context.now,
      });
      if (!compiled.ok) {
        return {
          kind: "error",
          result: JSON.stringify({
            ok: false,
            error: compiled.error,
            ...(compiled.failedIndex !== undefined ? { failedIndex: compiled.failedIndex } : {}),
          }),
        };
      }
      return {
        kind: "change_plan",
        plan: compiled.plan,
        result: JSON.stringify({
          ok: true,
          planId: compiled.plan.id,
          riskTier: compiled.plan.riskTier,
          itemCount: compiled.plan.items.length,
          appliedCount: compiled.appliedCount,
          skippedCount: compiled.skippedCount,
          status: "awaiting_user_confirmation",
        }),
      };
    }

    default:
      return {
        kind: "error",
        result: JSON.stringify({
          error: `Unknown tool "${name}". Use only the declared workspace tools.`,
        }),
      };
  }
}
