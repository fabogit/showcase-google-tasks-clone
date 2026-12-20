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

describe("TaskItem details editor with remote changes", () => {
  const remote = (changes: Partial<TaskEntity>): TaskEntity => ({
    ...TASK,
    ...changes,
    updatedAt: 2,
  });

  it("preserves remote notes when only the title was edited", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
      target: { value: "Buy oat milk" },
    });
    rerenderWith(remote({ notes: "Remote notes" }), true);
    rerenderWith(remote({ notes: "Remote notes" }), false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { title: "Buy oat milk" });
  });

  it("preserves a remote title when only the notes were edited", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Local notes" } });
    rerenderWith(remote({ title: "Remote title" }), true);
    rerenderWith(remote({ title: "Remote title" }), false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { notes: "Local notes" });
  });

  it("lets the local draft win when the same field changed remotely too", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
      target: { value: "Local title" },
    });
    rerenderWith(remote({ title: "Remote title" }), true);

    // The draft is kept on screen and is what gets written on close.
    expect(screen.getByLabelText<HTMLInputElement>(/Edit title for/).value).toBe("Local title");
    rerenderWith(remote({ title: "Remote title" }), false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { title: "Local title" });
  });

  it("shows a field changed remotely when the user had not touched it, and writes nothing", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    rerenderWith(remote({ title: "Remote title", notes: "Remote notes" }), true);

    expect(screen.getByLabelText<HTMLInputElement>(/Edit title for/).value).toBe("Remote title");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Task notes").value).toBe("Remote notes");

    rerenderWith(remote({ title: "Remote title", notes: "Remote notes" }), false);
    expect(onUpdateTask).not.toHaveBeenCalled();
  });

  it("keeps following remote changes after a successful local commit (blur)", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    const notes = screen.getByLabelText<HTMLTextAreaElement>("Task notes");
    fireEvent.change(notes, { target: { value: "Local notes" } });
    fireEvent.blur(notes);
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { notes: "Local notes" });

    // The write reaches the task, then another tab changes the same field.
    rerenderWith(remote({ notes: "Local notes" }), true);
    rerenderWith(remote({ notes: "Newer remote notes" }), true);
    expect(notes.value).toBe("Newer remote notes");

    rerenderWith(remote({ notes: "Newer remote notes" }), false);
    expect(onUpdateTask).toHaveBeenCalledTimes(1);
  });

  it("does not write the same edit twice after blur and then unmount", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    const title = screen.getByLabelText('Edit title for "Buy milk"');
    fireEvent.change(title, { target: { value: "Buy oat milk" } });
    fireEvent.blur(title);
    rerenderWith({ ...TASK, title: "Buy oat milk" }, false);

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
  });

  it("does not write the same edit twice after a visibility flush and then unmount", () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { onUpdateTask, rerenderWith } = renderItem();

    fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "Draft" } });
    document.dispatchEvent(new Event("visibilitychange"));
    rerenderWith({ ...TASK, notes: "Draft" }, false);
    vi.restoreAllMocks();

    expect(onUpdateTask).toHaveBeenCalledTimes(1);
  });

  it("restores the current title, not a stale one, after blurring with an empty title", () => {
    const { rerenderWith } = renderItem();

    const title = screen.getByLabelText<HTMLInputElement>('Edit title for "Buy milk"');
    fireEvent.change(title, { target: { value: "" } });
    rerenderWith(remote({ title: "Remote title" }), true);
    fireEvent.blur(title);

    // The empty draft counts as touched, so it is not overwritten while typing,
    // but the restored value is the current (remote) one.
    expect(title.value).toBe("Remote title");
  });

  it("normalizes surrounding spaces on blur when title changed so remote updates still apply", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    const title = screen.getByLabelText<HTMLInputElement>('Edit title for "Buy milk"');
    fireEvent.change(title, { target: { value: "  Buy oat milk  " } });
    fireEvent.blur(title);

    expect(onUpdateTask).toHaveBeenCalledWith("t1", { title: "Buy oat milk" });

    rerenderWith(remote({ title: "Buy oat milk" }), true);
    expect(title.value).toBe("Buy oat milk");
    rerenderWith(remote({ title: "Remote updated title" }), true);
    expect(title.value).toBe("Remote updated title");
  });

  it("normalizes surrounding spaces on blur when trimmed title equals the existing title", () => {
    const { onUpdateTask, rerenderWith } = renderItem();

    const title = screen.getByLabelText<HTMLInputElement>('Edit title for "Buy milk"');
    fireEvent.change(title, { target: { value: "Buy milk   " } });
    fireEvent.blur(title);

    expect(onUpdateTask).not.toHaveBeenCalled();
    expect(title.value).toBe("Buy milk");

    rerenderWith(remote({ title: "Remote updated title" }), true);
    expect(title.value).toBe("Remote updated title");
  });

  it("does not trim titleDraft during visibilitychange flush while typing", () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    renderItem();

    const title = screen.getByLabelText<HTMLInputElement>('Edit title for "Buy milk"');
    fireEvent.change(title, { target: { value: "Buy milk " } });
    document.dispatchEvent(new Event("visibilitychange"));
    vi.restoreAllMocks();

    expect(title.value).toBe("Buy milk ");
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
