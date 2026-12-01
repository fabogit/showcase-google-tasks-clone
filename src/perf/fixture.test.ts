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
