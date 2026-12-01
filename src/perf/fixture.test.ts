import { describe, expect, it } from "vite-plus/test";
import { parseWorkspaceSnapshotV2 } from "../domain/schema";
import { createSeedSnapshot } from "./fixture";

describe("createSeedSnapshot", () => {
  it("is deterministic for the same options", () => {
    expect(createSeedSnapshot()).toEqual(createSeedSnapshot());
  });

  it("differs for a different seed", () => {
    expect(createSeedSnapshot({ seed: 1 })).not.toEqual(createSeedSnapshot({ seed: 2 }));
  });

  it("produces a schema-valid workspace that round-trips unchanged", () => {
    const snapshot = createSeedSnapshot();
    const parsed = parseWorkspaceSnapshotV2(JSON.parse(JSON.stringify(snapshot)));
    expect(parsed).toEqual(snapshot);
  });

  it("never leaves an active subtask under a completed parent", () => {
    const { tasks } = createSeedSnapshot();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const violations = tasks.filter(
      (task) =>
        task.parentId !== null &&
        !task.isCompleted &&
        byId.get(task.parentId)?.isCompleted === true,
    );
    expect(violations).toEqual([]);
    expect(
      tasks.filter((task) => task.parentId !== null && task.isCompleted).length,
    ).toBeGreaterThan(0);
  });

  it("covers the requested shape: tasks, lists, subtasks, due dates, stars, completed", () => {
    const { tasks, lists } = createSeedSnapshot();
    expect(tasks).toHaveLength(1000);
    expect(lists).toHaveLength(10);
    expect(tasks.some((task) => task.parentId !== null)).toBe(true);
    expect(tasks.some((task) => task.dueDate !== null)).toBe(true);
    expect(tasks.some((task) => task.isStarred)).toBe(true);
    expect(tasks.some((task) => task.isCompleted)).toBe(true);
  });
});
