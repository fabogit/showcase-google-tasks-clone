import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { CompletedTaskGroup } from "../domain/selectors";
import { calendarDate } from "../domain/calendarDate";
import type { TaskEntity } from "../domain/types";
import { CompletedSection } from "./CompletedSection";

const TASK: TaskEntity = {
  id: "t1",
  listId: "l1",
  parentId: null,
  title: "Submit PR",
  notes: "",
  dueDate: calendarDate("2026-12-01"),
  isCompleted: true,
  isStarred: false,
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  completedAt: 1,
};

function renderSection(items: readonly CompletedTaskGroup[]) {
  return render(
    <CompletedSection
      completedItems={items}
      completedCount={items.length}
      onToggleComplete={vi.fn<(taskId: string) => void>()}
      onDeleteTask={vi.fn<(taskId: string) => void>()}
      onClearCompleted={vi.fn<() => void>()}
    />,
  );
}

describe("CompletedSection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-labels due dates after midnight", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 1, 23, 59, 30));
    renderSection([{ task: TASK, subtasks: [], activeParentTitle: null }]);
    fireEvent.click(screen.getByRole("button", { name: "Completed (1)" }));

    expect(screen.getByText("Today", { selector: ".completed-due-label" })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(screen.getByText("Yesterday", { selector: ".completed-due-label" })).toBeInTheDocument();
  });

  it("only references the list through aria-controls while it exists", () => {
    renderSection([{ task: TASK, subtasks: [], activeParentTitle: null }]);
    const toggle = screen.getByRole("button", { name: "Completed (1)" });

    expect(toggle).not.toHaveAttribute("aria-controls");
    expect(document.getElementById("completed-tasks-list")).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-controls", "completed-tasks-list");
    expect(document.getElementById("completed-tasks-list")).not.toBeNull();
  });
});
