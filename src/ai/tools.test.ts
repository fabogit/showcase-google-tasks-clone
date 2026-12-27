import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "../domain/calendarDate";
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceSnapshotV2 } from "../domain/types";
import { executeAgentTool, PROPOSE_WORKSPACE_CHANGES_TOOL } from "./tools";

function createSnapshot(): WorkspaceSnapshotV2 {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    updatedAt: 1_000,
    lists: [
      { id: "list-work", title: "Work", sortMode: "manual", createdAt: 100, updatedAt: 100 },
      { id: "list-home", title: "Home", sortMode: "dueDate", createdAt: 100, updatedAt: 100 },
    ],
    tasks: [
      {
        id: "t-overdue",
        listId: "list-work",
        parentId: null,
        title: "Submit Q4 report",
        notes: "Include budget appendix",
        dueDate: calendarDate("2026-12-20"),
        isCompleted: false,
        isStarred: true,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
      {
        id: "t-today",
        listId: "list-work",
        parentId: null,
        title: "Review PR",
        notes: "",
        dueDate: calendarDate("2026-12-22"),
        isCompleted: false,
        isStarred: false,
        position: 1,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
      {
        id: "t-upcoming",
        listId: "list-home",
        parentId: null,
        title: "Buy groceries",
        notes: "Milk and Budget pasta",
        dueDate: calendarDate("2026-12-25"),
        isCompleted: false,
        isStarred: true,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
      {
        id: "t-far",
        listId: "list-home",
        parentId: null,
        title: "Renew passport",
        notes: "",
        dueDate: calendarDate("2027-02-01"),
        isCompleted: false,
        isStarred: false,
        position: 1,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
      {
        id: "t-done",
        listId: "list-work",
        parentId: null,
        title: "Archive old budget",
        notes: "",
        dueDate: calendarDate("2026-12-19"),
        isCompleted: true,
        isStarred: false,
        position: 2,
        createdAt: 100,
        updatedAt: 200,
        completedAt: 200,
      },
    ],
  };
}

describe("executeAgentTool (read-only)", () => {
  const today = calendarDate("2026-12-22");

  it("list_lists returns list metadata and active/completed counts", () => {
    const outcome = executeAgentTool("list_lists", {}, { snapshot: createSnapshot(), today });
    if (outcome.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${outcome.kind}`);
    }
    const payload = JSON.parse(outcome.result) as {
      totalLists: number;
      lists: Array<{ id: string; activeTaskCount: number; completedTaskCount: number }>;
    };
    expect(payload.totalLists).toBe(2);
    expect(payload.lists).toEqual([
      {
        id: "list-work",
        title: "Work",
        sortMode: "manual",
        activeTaskCount: 2,
        completedTaskCount: 1,
        totalTaskCount: 3,
      },
      {
        id: "list-home",
        title: "Home",
        sortMode: "dueDate",
        activeTaskCount: 2,
        completedTaskCount: 0,
        totalTaskCount: 2,
      },
    ]);
  });

  it("get_tasks filters by listId, starredOnly, includeCompleted, and clamps limit", () => {
    const snapshot = createSnapshot();
    const filtered = executeAgentTool(
      "get_tasks",
      { listId: "list-work", includeCompleted: true, limit: 2 },
      { snapshot, today },
    );
    if (filtered.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${filtered.kind}`);
    }
    const filteredData = JSON.parse(filtered.result) as {
      tasks: Array<{ id: string }>;
      totalMatching: number;
      truncated: boolean;
    };
    expect(filteredData.totalMatching).toBe(3);
    expect(filteredData.truncated).toBe(true);
    expect(filteredData.tasks).toHaveLength(2);

    const starred = executeAgentTool("get_tasks", { starredOnly: true }, { snapshot, today });
    if (starred.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${starred.kind}`);
    }
    const starredData = JSON.parse(starred.result) as { tasks: Array<{ id: string }> };
    expect(starredData.tasks.map((t) => t.id)).toEqual(["t-overdue", "t-upcoming"]);

    const clampedMin = executeAgentTool("get_tasks", { limit: -5 }, { snapshot, today });
    if (clampedMin.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${clampedMin.kind}`);
    }
    const clampedData = JSON.parse(clampedMin.result) as { returnedCount: number };
    expect(clampedData.returnedCount).toBe(1);

    const missingList = executeAgentTool("get_tasks", { listId: "nope" }, { snapshot, today });
    expect(missingList.kind).toBe("error");
  });

  it("search_tasks matches title and notes case-insensitively and rejects empty queries", () => {
    const snapshot = createSnapshot();

    const empty = executeAgentTool("search_tasks", { query: "   " }, { snapshot, today });
    expect(empty.kind).toBe("error");

    const activeOnly = executeAgentTool("search_tasks", { query: "BUDGET" }, { snapshot, today });
    if (activeOnly.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${activeOnly.kind}`);
    }
    const activeData = JSON.parse(activeOnly.result) as { tasks: Array<{ id: string }> };
    expect(activeData.tasks.map((t) => t.id)).toEqual(["t-overdue", "t-upcoming"]);

    const withCompleted = executeAgentTool(
      "search_tasks",
      { query: "budget", includeCompleted: true },
      { snapshot, today },
    );
    if (withCompleted.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${withCompleted.kind}`);
    }
    const allData = JSON.parse(withCompleted.result) as { tasks: Array<{ id: string }> };
    expect(allData.tasks.map((t) => t.id)).toEqual(["t-overdue", "t-upcoming", "t-done"]);
  });

  it("get_overdue_and_upcoming groups active dated tasks cleanly and clamps daysAhead 0..90", () => {
    const snapshot = createSnapshot();

    const defaultWindow = executeAgentTool("get_overdue_and_upcoming", {}, { snapshot, today });
    if (defaultWindow.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${defaultWindow.kind}`);
    }
    const data = JSON.parse(defaultWindow.result) as {
      daysAhead: number;
      horizonDate: string;
      overdue: Array<{ id: string }>;
      dueToday: Array<{ id: string }>;
      upcoming: Array<{ id: string }>;
    };
    expect(data.daysAhead).toBe(7);
    expect(data.horizonDate).toBe("2026-12-29");
    expect(data.overdue.map((t) => t.id)).toEqual(["t-overdue"]);
    expect(data.dueToday.map((t) => t.id)).toEqual(["t-today"]);
    expect(data.upcoming.map((t) => t.id)).toEqual(["t-upcoming"]);

    const zeroWindow = executeAgentTool(
      "get_overdue_and_upcoming",
      { daysAhead: -10 },
      { snapshot, today },
    );
    if (zeroWindow.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${zeroWindow.kind}`);
    }
    const zeroData = JSON.parse(zeroWindow.result) as {
      daysAhead: number;
      upcoming: Array<{ id: string }>;
    };
    expect(zeroData.daysAhead).toBe(0);
    expect(zeroData.upcoming).toEqual([]);

    const wideWindow = executeAgentTool(
      "get_overdue_and_upcoming",
      { daysAhead: 500 },
      { snapshot, today },
    );
    if (wideWindow.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${wideWindow.kind}`);
    }
    const wideData = JSON.parse(wideWindow.result) as {
      daysAhead: number;
      upcoming: Array<{ id: string }>;
    };
    expect(wideData.daysAhead).toBe(90);
    expect(wideData.upcoming.map((t) => t.id)).toEqual(["t-upcoming", "t-far"]);

    const capped = executeAgentTool(
      "get_overdue_and_upcoming",
      { daysAhead: 90, limit: 2 },
      { snapshot, today },
    );
    if (capped.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${capped.kind}`);
    }
    const cappedData = JSON.parse(capped.result) as {
      overdue: Array<{ id: string }>;
      dueToday: Array<{ id: string }>;
      upcoming: Array<{ id: string }>;
      returnedCount: number;
      totalMatching: number;
      truncated: boolean;
    };
    expect(cappedData.totalMatching).toBe(4);
    expect(cappedData.returnedCount).toBe(2);
    expect(cappedData.truncated).toBe(true);
    expect(cappedData.overdue.map((t) => t.id)).toEqual(["t-overdue"]);
    expect(cappedData.dueToday.map((t) => t.id)).toEqual(["t-today"]);
    expect(cappedData.upcoming).toEqual([]);

    const clampedMin = executeAgentTool(
      "get_overdue_and_upcoming",
      { daysAhead: 90, limit: 0 },
      { snapshot, today },
    );
    if (clampedMin.kind !== "read_result") {
      throw new Error(`Expected read_result, got ${clampedMin.kind}`);
    }
    const clampedMinData = JSON.parse(clampedMin.result) as {
      returnedCount: number;
      truncated: boolean;
    };
    expect(clampedMinData.returnedCount).toBe(1);
    expect(clampedMinData.truncated).toBe(true);
  });

  it("returns an error outcome for unknown tool names", () => {
    const outcome = executeAgentTool("nonexistent_tool", {}, { snapshot: createSnapshot(), today });
    expect(outcome.kind).toBe("error");
    expect(outcome.result).toContain("Unknown tool");
  });

  it("does not expose an LLM-controlled description field on propose_workspace_changes items", () => {
    const params = PROPOSE_WORKSPACE_CHANGES_TOOL.parameters as {
      properties: {
        operations: {
          items: {
            properties: Record<string, unknown>;
          };
        };
      };
    };
    expect(params.properties.operations.items.properties).not.toHaveProperty("description");
  });
});
