import { toCalendarDate, type CalendarDate } from "../domain/calendarDate";
import {
  WORKSPACE_SCHEMA_VERSION,
  type SortMode,
  type TaskEntity,
  type TaskListEntity,
  type WorkspaceSnapshotV2,
} from "../domain/types";

export interface SeedOptions {
  readonly taskCount?: number;
  readonly listCount?: number;
  readonly seed?: number;
}

const LIST_TITLES = [
  "My Tasks",
  "Work",
  "Home",
  "Shopping",
  "Travel",
  "Learning",
  "Health",
  "Finance",
  "Projects",
  "Ideas",
] as const;

const SORT_MODES: readonly SortMode[] = ["manual", "dueDate", "title"];
const VERBS = ["Review", "Plan", "Draft", "Call", "Buy", "Fix", "Write", "Book", "Check", "Sort"];
const NOUNS = [
  "budget",
  "report",
  "groceries",
  "invoice",
  "roadmap",
  "tickets",
  "garden",
  "backlog",
  "contract",
  "workout",
];

/** Fixed epoch so the fixture never depends on the wall clock. */
const BASE_TIMESTAMP = Date.UTC(2026, 0, 1);
const SUBTASK_RATIO = 0.3;
const COMPLETED_RATIO = 0.2;
const STARRED_RATIO = 0.15;
const DUE_DATE_RATIO = 0.4;
const NOTES_RATIO = 0.3;

/** Small deterministic PRNG (mulberry32) so every run produces the same workspace. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/**
 * Builds a deterministic, schema-valid workspace (default ~1000 tasks / 10 lists) with
 * subtasks, due dates, stars, notes and completed tasks. Same options → identical output.
 */
export function createSeedSnapshot(options: SeedOptions = {}): WorkspaceSnapshotV2 {
  const { taskCount = 1000, listCount = 10, seed = 42 } = options;
  const random = createRandom(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];

  const lists: TaskListEntity[] = [];
  for (let index = 0; index < listCount; index += 1) {
    lists.push({
      id: `list-${pad(index, 2)}`,
      title: LIST_TITLES[index] ?? `List ${index + 1}`,
      sortMode: SORT_MODES[index % SORT_MODES.length],
      createdAt: BASE_TIMESTAMP + index,
      updatedAt: BASE_TIMESTAMP + index,
    });
  }

  const tasks: TaskEntity[] = [];
  const tasksById = new Map<string, TaskEntity>();
  const rootIdsByList = new Map<string, string[]>();
  const positionByGroup = new Map<string, number>();

  for (let index = 0; index < taskCount; index += 1) {
    const list = lists[index % lists.length];
    const roots = rootIdsByList.get(list.id) ?? [];
    const isSubtask = roots.length > 0 && random() < SUBTASK_RATIO;
    const parentId = isSubtask ? pick(roots) : null;

    const groupKey = `${list.id}::${parentId ?? "__root__"}`;
    const position = positionByGroup.get(groupKey) ?? 0;
    positionByGroup.set(groupKey, position + 1);

    const id = `task-${pad(index, 4)}`;
    if (parentId === null) {
      roots.push(id);
      rootIdsByList.set(list.id, roots);
    }

    const title = `${pick(VERBS)} ${pick(NOUNS)} ${pad(index, 4)}`;
    let dueDate: CalendarDate | null = null;
    if (random() < DUE_DATE_RATIO) {
      dueDate = toCalendarDate(new Date(2026, 10, 15 + Math.floor(random() * 90) - 45));
    }

    // Always draw, so the RNG sequence (and every other field) is independent of the override below.
    const drawnCompleted = random() < COMPLETED_RATIO;
    const createdAt = BASE_TIMESTAMP + index * 1000;
    const updatedAt = createdAt + Math.floor(random() * 500);

    // Domain invariant: an active subtask never sits under a completed parent (loading such a
    // snapshot reopens the parent). Cascade the parent's completion instead.
    const parent = parentId === null ? undefined : tasksById.get(parentId);
    const cascadeClosed = parent?.isCompleted === true;
    const isCompleted = drawnCompleted || cascadeClosed;
    const completedAt = cascadeClosed ? parent.completedAt : isCompleted ? updatedAt : null;

    const task: TaskEntity = {
      id,
      listId: list.id,
      parentId,
      title,
      notes: random() < NOTES_RATIO ? `Notes: ${pick(VERBS).toLowerCase()} ${pick(NOUNS)}` : "",
      dueDate,
      isCompleted,
      isStarred: random() < STARRED_RATIO,
      position,
      createdAt,
      updatedAt,
      completedAt,
    };
    tasks.push(task);
    tasksById.set(id, task);
  }

  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    lists,
    tasks,
    updatedAt: BASE_TIMESTAMP + taskCount * 1000,
  };
}
