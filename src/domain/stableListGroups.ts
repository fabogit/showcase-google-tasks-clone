import { selectListTaskGroups, type ListTaskGroups } from "./selectors";
import type { TaskEntity, TaskListEntity } from "./types";

function sameElements<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Returns the entries of `next` with every entry that is structurally unchanged replaced by the
 * entry of `previous` it matches (same `task`, same `extra` fields, same element-wise `subtasks`).
 * If nothing changed at all, `previous` itself is returned so the array identity is stable too.
 */
function shareEntries<
  Entry extends { readonly task: TaskEntity; readonly subtasks: readonly TaskEntity[] },
>(
  previous: readonly Entry[],
  next: readonly Entry[],
  sameExtras: (a: Entry, b: Entry) => boolean,
): readonly Entry[] {
  const previousByTaskId = new Map<string, Entry>();
  for (const entry of previous) {
    previousByTaskId.set(entry.task.id, entry);
  }
  const shared = next.map((entry) => {
    const old = previousByTaskId.get(entry.task.id);
    return old !== undefined &&
      old.task === entry.task &&
      sameElements(old.subtasks, entry.subtasks) &&
      sameExtras(old, entry)
      ? old
      : entry;
  });
  return sameElements(previous, shared) ? previous : shared;
}

/**
 * Reuses the parts of `previous` that did not change, so memoized children receive the same
 * object / array references and can skip rendering. The result is always deeply equal to `next`.
 */
export function shareListTaskGroups(
  previous: ListTaskGroups,
  next: ListTaskGroups,
): ListTaskGroups {
  const activeItems = shareEntries(
    previous.activeItems,
    next.activeItems,
    (a, b) => a.totalSubtaskCount === b.totalSubtaskCount,
  );
  const completedItems = shareEntries(
    previous.completedItems,
    next.completedItems,
    (a, b) => a.activeParentTitle === b.activeParentTitle,
  );
  const completedTasks = sameElements(previous.completedTasks, next.completedTasks)
    ? previous.completedTasks
    : next.completedTasks;

  if (
    activeItems === previous.activeItems &&
    completedItems === previous.completedItems &&
    completedTasks === previous.completedTasks &&
    previous.activeCount === next.activeCount &&
    previous.completedCount === next.completedCount
  ) {
    return previous;
  }
  return { ...next, activeItems, completedItems, completedTasks };
}

/**
 * A `selectListTaskGroups` that keeps the previous result and structurally shares it with each new
 * one (see `shareListTaskGroups`). The returned function is deterministic in its output value; only
 * the identity of the returned objects depends on the previous call, so a discarded or repeated
 * render (StrictMode, concurrent rendering) can never produce a wrong result. Create one per
 * consumer, e.g. `useState(createStableListGroupsSelector)`.
 */
export function createStableListGroupsSelector(): (
  tasks: readonly TaskEntity[],
  list: TaskListEntity,
  searchQuery?: string,
) => ListTaskGroups {
  let previous: ListTaskGroups | null = null;
  return (tasks, list, searchQuery) => {
    const next = selectListTaskGroups(tasks, list, searchQuery);
    previous = previous === null ? next : shareListTaskGroups(previous, next);
    return previous;
  };
}
