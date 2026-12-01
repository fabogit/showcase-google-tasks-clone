import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { calendarDate } from "../domain/calendarDate";
import type { TaskEntity, TaskListEntity } from "../domain/types";
import TaskItem, { type TaskUpdatePatch } from "./TaskItem";

const LIST: TaskListEntity = {
  id: "l1",
  title: "My Tasks",
  sortMode: "manual",
  createdAt: 1,
  updatedAt: 1,
};

const TASK: TaskEntity = {
  id: "t1",
  listId: "l1",
  parentId: null,
  title: "Buy milk",
  notes: "",
  dueDate: null,
  isCompleted: false,
  isStarred: false,
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  completedAt: null,
};

function renderItem(task: TaskEntity = TASK, isExpanded = true) {
  const onUpdateTask = vi.fn<(taskId: string, patch: TaskUpdatePatch) => void>();
  const props = {
    lists: [LIST],
    onToggleExpand: vi.fn<(taskId: string) => void>(),
    onToggleComplete: vi.fn<(taskId: string) => void>(),
    onToggleStarred: vi.fn<(taskId: string) => void>(),
    onUpdateTask,
    onMoveTaskToList: vi.fn<(taskId: string, targetListId: string) => void>(),
    onDeleteTask: vi.fn<(taskId: string) => void>(),
  };
  const ui = (item: TaskEntity, expanded: boolean) => (
    <ul>
      <TaskItem task={item} isExpanded={expanded} {...props} />
    </ul>
  );
  const utils = render(ui(task, isExpanded));
  return {
    ...utils,
    onUpdateTask,
    rerenderWith: (item: TaskEntity, expanded: boolean) => utils.rerender(ui(item, expanded)),
  };
}

// fireEvent never moves focus, so these tests exercise the unmount path in
// isolation (the blur path is covered by the App-level tests with userEvent).
describe("TaskItem details editor autosave", () => {
  it("commits title and notes drafts when the editor unmounts", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
      target: { value: "  Buy oat milk " },
    });
    fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Unsweetened" } });
    expect(onUpdateTask).not.toHaveBeenCalled();

    rerenderWith(TASK, false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", {
      title: "Buy oat milk",
      notes: "Unsweetened",
    });
  });

  it("commits the drafts of the previous task when another task is opened", () => {
    const other: TaskEntity = { ...TASK, id: "t2", title: "Call mom", position: 1 };
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
      target: { value: "Buy oat milk" },
    });
    // Same slot, different task: the editor is keyed by task id and remounts.
    rerenderWith(other, true);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { title: "Buy oat milk" });
  });

  describe("page visibility", () => {
    const setVisibility = (state: DocumentVisibilityState) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("flushes pending drafts when the page becomes hidden, without closing the editor", () => {
      const { onUpdateTask } = renderItem();

      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "Buy oat milk" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Unsweetened" } });
      setVisibility("hidden");

      expect(onUpdateTask).toHaveBeenCalledTimes(1);
      expect(onUpdateTask).toHaveBeenCalledWith("t1", {
        title: "Buy oat milk",
        notes: "Unsweetened",
      });
      expect(screen.getByLabelText("Task notes")).toBeInTheDocument();
    });

    it("does not flush when the page becomes visible or nothing changed", () => {
      const { onUpdateTask } = renderItem();

      setVisibility("hidden");
      expect(onUpdateTask).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Draft" } });
      setVisibility("visible");
      expect(onUpdateTask).not.toHaveBeenCalled();
    });

    it("stops listening once the editor is closed", () => {
      const { onUpdateTask, rerenderWith } = renderItem();

      fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Draft" } });
      rerenderWith(TASK, false);
      expect(onUpdateTask).toHaveBeenCalledTimes(1); // the unmount commit

      setVisibility("hidden");
      expect(onUpdateTask).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the previous title when the draft is empty", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
      target: { value: "   " },
    });
    fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Note" } });
    rerenderWith(TASK, false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { notes: "Note" });
  });

  it("does not dispatch anything when nothing changed", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    rerenderWith(TASK, false);

    expect(onUpdateTask).not.toHaveBeenCalled();
  });

  it("restores the previous title in the input after blurring with an empty title", () => {
    const { onUpdateTask } = renderItem();
    const titleInput = screen.getByLabelText<HTMLInputElement>('Edit title for "Buy milk"');

    fireEvent.change(titleInput, { target: { value: "" } });
    fireEvent.blur(titleInput);

    expect(titleInput.value).toBe("Buy milk");
    expect(onUpdateTask).not.toHaveBeenCalled();
  });

  it("closes through a single Done button and no longer offers Cancel/Save", () => {
    renderItem();

    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });
});

describe("TaskItem date freshness", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("updates the due chip and editor presets when midnight passes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 1, 23, 59, 30));
    renderItem({ ...TASK, dueDate: calendarDate("2026-12-01") });

    const chip = () => document.querySelector(".due-chip");
    expect(chip()).toHaveClass("due-chip--today");
    expect(chip()).toHaveTextContent("Today");
    expect(screen.getByRole("button", { name: "Today" })).toHaveClass("active");

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(chip()).toHaveClass("due-chip--overdue");
    expect(chip()).toHaveTextContent("Yesterday");
    // Presets now point at the new today: the stored due date is no longer "Today".
    expect(screen.getByRole("button", { name: "Today" })).not.toHaveClass("active");
  });
});
