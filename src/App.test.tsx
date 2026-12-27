import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import App, { SettingsLoadingFallback } from "./App";
import { createKeyStore } from "./ai/keyStore";
import type { AgentTransport, AgentTransportRequest, AgentTransportResponse } from "./ai/transport";
import { exportWorkspaceBackup } from "./domain/portability";
import { MS_PER_DAY } from "./domain/pruning";
import { WORKSPACE_SCHEMA_VERSION } from "./domain/types";
import { THEME_STORAGE_KEY } from "./hooks/useTheme";
import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
  AI_SETTINGS_STORAGE_KEY,
  PRUNING_POLICY_STORAGE_KEY,
} from "./storage/storageKeys";
import {
  LocalStorageTaskRepository,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "./storage/LocalStorageTaskRepository";
import { StorageError } from "./storage/TaskRepository";
import { ASSISTANT_OVERLAY_MEDIA_QUERY, MOBILE_DRAWER_MEDIA_QUERY } from "./utils/breakpoints";

/**
 * What another tab does: write the store, then the browser notifies the other tabs. The store
 * is written too because the repository trusts it over the event (an event can be stale).
 */
function receiveRemoteWrite(newValue: string) {
  act(() => {
    window.localStorage.setItem(WORKSPACE_V2_STORAGE_KEY, newValue);
    window.dispatchEvent(new StorageEvent("storage", { key: WORKSPACE_V2_STORAGE_KEY, newValue }));
  });
}

describe("App Google Tasks core workflows", () => {
  it("supports adding, expanding details, updating notes/due dates, and deleting with undo", async () => {
    const user = userEvent.setup();
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    expect(await screen.findByText("No tasks yet. Add one!")).toBeInTheDocument();

    await user.type(screen.getByLabelText("New task text"), "Buy milk");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    expect(screen.getByText("Buy milk")).toBeInTheDocument();

    // Expand details editor
    await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
    const titleInput = screen.getByLabelText('Edit title for "Buy milk"');
    await user.clear(titleInput);
    await user.type(titleInput, "Buy oat milk");
    await user.type(screen.getByLabelText("Task notes"), "Unsweetened carton");
    await user.click(screen.getByRole("button", { name: "Today" }));
    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
    expect(screen.getByText("Unsweetened carton")).toBeInTheDocument();
    expect(screen.getByText("Today")).toBeInTheDocument();

    // Clear due date from expanded editor
    await user.click(screen.getByRole("button", { name: 'Edit task "Buy oat milk"' }));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("Today")).not.toBeInTheDocument();

    // Delete and restore via Undo Snackbar
    await user.click(screen.getByRole("button", { name: 'Delete task "Buy oat milk"' }));
    expect(screen.queryByText("Buy oat milk")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Task deleted");

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
  });

  it("files tasks created from Starred into the last visited list and shows its badge", async () => {
    const user = userEvent.setup();
    render(<App repository={new LocalStorageTaskRepository()} />);
    await screen.findByText("No tasks yet. Add one!");

    await user.click(screen.getByRole("button", { name: "Create new list" }));
    await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
    const nav = screen.getByRole("navigation", { name: "Task lists" });

    // Visit My Tasks, then Work (the last visited list), then Starred.
    await user.click(within(nav).getByRole("button", { name: /^My Tasks/ }));
    await user.click(within(nav).getByRole("button", { name: /^Work/ }));
    await user.click(within(nav).getByRole("button", { name: /Starred/ }));
    await user.type(screen.getByLabelText("New task text"), "Urgent call");
    await user.click(screen.getByRole("button", { name: "Add Task" }));

    const row = screen.getByText("Urgent call").closest(".task-item") as HTMLElement;
    expect(within(row).getByText("Work", { selector: ".task-list-badge" })).toBeInTheDocument();

    await user.click(within(nav).getByRole("button", { name: /^Work/ }));
    expect(screen.getByText("Urgent call")).toBeInTheDocument();

    // Starred falls back to the first list once the last visited one is deleted.
    await user.click(screen.getByRole("button", { name: 'Delete list "Work"' }));
    await user.click(within(nav).getByRole("button", { name: /Starred/ }));
    await user.type(screen.getByLabelText("New task text"), "After delete");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    const fallbackRow = screen.getByText("After delete").closest(".task-item") as HTMLElement;
    expect(
      within(fallbackRow).getByText("My Tasks", { selector: ".task-list-badge" }),
    ).toBeInTheDocument();
  });

  it("caps task, notes and list inputs at the Google Tasks limits", async () => {
    const user = userEvent.setup();
    render(<App repository={new LocalStorageTaskRepository()} />);
    await screen.findByText("No tasks yet. Add one!");

    expect(screen.getByLabelText("New task text")).toHaveAttribute("maxLength", "1024");

    await user.type(screen.getByLabelText("New task text"), "Buy milk");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
    expect(screen.getByLabelText('Edit title for "Buy milk"')).toHaveAttribute("maxLength", "1024");
    expect(screen.getByLabelText("Task notes")).toHaveAttribute("maxLength", "8192");

    await user.click(screen.getByRole("button", { name: "Create new list" }));
    expect(screen.getByLabelText("New list name")).toHaveAttribute("maxLength", "1024");
  });

  it("offers Undo for indent and outdent with distinct snackbar labels", async () => {
    const user = userEvent.setup();
    render(<App repository={new LocalStorageTaskRepository()} />);
    await screen.findByText("No tasks yet. Add one!");
    for (const title of ["Parent", "Child"]) {
      await user.type(screen.getByLabelText("New task text"), title);
      await user.click(screen.getByRole("button", { name: "Add Task" }));
    }
    // Newest root is listed first: "Child" above "Parent", so "Parent" can indent under "Child".
    await user.click(screen.getByRole("button", { name: 'Make "Parent" a subtask' }));
    // dnd-kit adds its own live regions with role=status once subtasks exist.
    expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Made subtask of "Child"');

    await user.click(screen.getByRole("button", { name: 'Move "Parent" to top level' }));
    expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Moved to top level");

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("button", { name: 'Move "Parent" to top level' })).toBeInTheDocument();
  });

  describe("task details editor autosave", () => {
    async function renderWithTasks(...titles: string[]) {
      const user = userEvent.setup();
      render(<App repository={new LocalStorageTaskRepository()} />);
      await screen.findByText("No tasks yet. Add one!");
      for (const title of titles) {
        await user.type(screen.getByLabelText("New task text"), title);
        await user.click(screen.getByRole("button", { name: "Add Task" }));
      }
      return user;
    }

    async function retitle(user: ReturnType<typeof userEvent.setup>, from: string, to: string) {
      await user.click(screen.getByRole("button", { name: `Edit task "${from}"` }));
      const input = screen.getByLabelText(`Edit title for "${from}"`);
      await user.clear(input);
      await user.type(input, to);
    }

    it("saves title and notes on blur while the editor stays open", async () => {
      const user = await renderWithTasks("Buy milk");
      await retitle(user, "Buy milk", "Buy oat milk");

      await user.click(screen.getByLabelText("Task notes"));

      expect(screen.getByLabelText('Edit title for "Buy oat milk"')).toBeInTheDocument();
      await user.type(screen.getByLabelText("Task notes"), "Unsweetened");
      await user.click(screen.getByLabelText('Edit title for "Buy oat milk"'));
      expect(screen.getByRole("button", { name: 'Edit task "Buy oat milk"' })).toBeInTheDocument();
    });

    it("keeps changes on Escape", async () => {
      const user = await renderWithTasks("Buy milk");
      await retitle(user, "Buy milk", "Buy oat milk");
      await user.type(screen.getByLabelText("Task notes"), "Unsweetened");

      await user.keyboard("{Escape}");

      expect(screen.queryByLabelText("Task notes")).not.toBeInTheDocument();
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      expect(screen.getByText("Unsweetened")).toBeInTheDocument();
    });

    it("keeps changes when pressing Enter in the title and when clicking Done", async () => {
      const user = await renderWithTasks("Buy milk");
      await retitle(user, "Buy milk", "Buy oat milk");
      await user.keyboard("{Enter}");
      expect(screen.queryByLabelText("Task notes")).not.toBeInTheDocument();
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();

      await retitle(user, "Buy oat milk", "Buy soy milk");
      await user.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.queryByLabelText("Task notes")).not.toBeInTheDocument();
      expect(screen.getByText("Buy soy milk")).toBeInTheDocument();
    });

    it("keeps changes when re-clicking the Edit button", async () => {
      const user = await renderWithTasks("Buy milk");
      await retitle(user, "Buy milk", "Buy oat milk");

      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));

      expect(screen.queryByLabelText("Task notes")).not.toBeInTheDocument();
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
    });

    it("keeps changes when another task's editor is opened", async () => {
      const user = await renderWithTasks("Buy milk", "Call mom");
      await retitle(user, "Buy milk", "Buy oat milk");

      await user.click(screen.getByRole("button", { name: 'Edit task "Call mom"' }));

      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      expect(screen.getByLabelText('Edit title for "Call mom"')).toBeInTheDocument();
    });

    it("keeps changes when the task is completed", async () => {
      const user = await renderWithTasks("Buy milk");
      await retitle(user, "Buy milk", "Buy oat milk");

      await user.click(screen.getByRole("checkbox", { name: 'Mark task "Buy milk" as complete' }));
      await user.click(screen.getByRole("button", { name: "Completed (1)" }));

      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      // The completion's own undo must survive the autosave that preceded it.
      expect(screen.getByRole("status")).toHaveTextContent("Task completed");
    });

    it("keeps changes when the task is moved to another list", async () => {
      const user = await renderWithTasks();
      await user.click(screen.getByRole("button", { name: "Create new list" }));
      await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));

      await retitle(user, "Buy milk", "Buy oat milk");
      const moveSelect = screen.getByLabelText("Move to list");
      const myTasksOption = within(moveSelect).getByRole("option", {
        name: "My Tasks",
      }) as HTMLOptionElement;
      await user.selectOptions(moveSelect, myTasksOption.value);
      expect(screen.queryByText("Buy oat milk")).not.toBeInTheDocument();

      const nav = screen.getByRole("navigation", { name: "Task lists" });
      await user.click(within(nav).getByRole("button", { name: /^My Tasks/ }));
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
    });

    it("keeps the previous title when the draft is emptied", async () => {
      const user = await renderWithTasks("Buy milk");
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      await user.clear(screen.getByLabelText('Edit title for "Buy milk"'));

      await user.keyboard("{Escape}");

      expect(screen.getByText("Buy milk")).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text when completing an unblurred draft", async () => {
      const user = await renderWithTasks("Buy milk");
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "Buy oat milk" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Unsweetened" },
      });

      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark task "Buy milk" as complete' }));

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Task completed");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      expect(screen.getByText("Unsweetened")).toBeInTheDocument();
    });

    it("preserves Undo when completing a parent cascades over a subtask with an unblurred draft", async () => {
      const user = await renderWithTasks("Parent");
      await user.click(screen.getByRole("button", { name: 'Add subtask to "Parent"' }));
      await user.type(screen.getByLabelText("New subtask text"), "Sub step{Enter}");
      await user.click(screen.getByRole("button", { name: 'Edit task "Sub step"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Sub step"'), {
        target: { value: "Sub step edited" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Detail" },
      });

      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark task "Parent" as complete' }));

      expect(screen.queryByText("Parent")).not.toBeInTheDocument();
      expect(screen.queryByText("Sub step edited")).not.toBeInTheDocument();
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Task completed");

      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Parent")).toBeInTheDocument();
      expect(screen.getByText("Sub step edited")).toBeInTheDocument();
      expect(screen.getByText("Detail")).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text when moving an unblurred draft to another list", async () => {
      const user = await renderWithTasks();
      await user.click(screen.getByRole("button", { name: "Create new list" }));
      await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "Buy oat milk" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Unsweetened" },
      });

      const moveSelect = screen.getByLabelText("Move to list");
      const myTasksOption = within(moveSelect).getByRole("option", {
        name: "My Tasks",
      }) as HTMLOptionElement;
      fireEvent.change(moveSelect, { target: { value: myTasksOption.value } });

      expect(screen.queryByText("Buy oat milk")).not.toBeInTheDocument();
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Moved to "My Tasks"');

      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      expect(screen.getByText("Unsweetened")).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text when indenting an unblurred draft", async () => {
      const user = await renderWithTasks("Parent", "Child");
      await user.click(screen.getByRole("button", { name: 'Edit task "Parent"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Parent"'), {
        target: { value: "Parent edited" },
      });

      fireEvent.click(screen.getByRole("button", { name: 'Make "Parent" a subtask' }));

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Made subtask of "Child"');
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Parent edited")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: 'Make "Parent edited" a subtask' }),
      ).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text when outdenting a subtask with an unblurred draft", async () => {
      const user = await renderWithTasks("Parent");
      await user.click(screen.getByRole("button", { name: 'Add subtask to "Parent"' }));
      await user.type(screen.getByLabelText("New subtask text"), "Sub step{Enter}");
      await user.click(screen.getByRole("button", { name: 'Edit task "Sub step"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Sub step"'), {
        target: { value: "Sub step edited" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Sub notes" },
      });

      fireEvent.click(screen.getByRole("button", { name: 'Move "Sub step" to top level' }));

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Moved to top level");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      const subtasksList = screen.getByRole("list", { name: 'Subtasks for "Parent"' });
      expect(within(subtasksList).getByText("Sub step edited")).toBeInTheDocument();
      expect(within(subtasksList).getByText("Sub notes")).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text on Ctrl+] and Ctrl+[ shortcuts with an unblurred draft", async () => {
      const user = await renderWithTasks("Parent", "Child");
      await user.click(screen.getByRole("button", { name: 'Edit task "Parent"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Parent"'), {
        target: { value: "Parent via shortcut" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Shortcut notes" },
      });

      // Dispatch Ctrl+] from a non-editable control inside `.task-row` without blurring the draft.
      fireEvent.keyDown(screen.getByRole("button", { name: 'Edit task "Parent"' }), {
        key: "]",
        ctrlKey: true,
      });

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Made subtask of "Child"');
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Parent via shortcut")).toBeInTheDocument();
      expect(screen.getByText("Shortcut notes")).toBeInTheDocument();

      // Re-indent so the task is a subtask, edit unblurred, then trigger Ctrl+[.
      await user.click(
        screen.getByRole("button", { name: 'Make "Parent via shortcut" a subtask' }),
      );
      await user.click(screen.getByRole("button", { name: 'Edit task "Parent via shortcut"' }));
      fireEvent.change(screen.getByLabelText('Edit title for "Parent via shortcut"'), {
        target: { value: "Outdented via shortcut" },
      });

      fireEvent.keyDown(screen.getByRole("button", { name: 'Edit task "Parent via shortcut"' }), {
        key: "[",
        ctrlKey: true,
      });

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Moved to top level");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      const subtasksList = screen.getByRole("list", { name: 'Subtasks for "Child"' });
      expect(within(subtasksList).getByText("Outdented via shortcut")).toBeInTheDocument();
    });

    it("preserves Undo and restores edited text when deleting a task or list with an unblurred draft", async () => {
      const user = await renderWithTasks();
      await user.click(screen.getByRole("button", { name: "Create new list" }));
      await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "Buy oat milk" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Unsweetened" },
      });

      fireEvent.click(screen.getByRole("button", { name: 'Delete task "Buy milk"' }));
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Task deleted");

      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy oat milk")).toBeInTheDocument();
      expect(screen.getByText("Unsweetened")).toBeInTheDocument();

      // Now edit unblurred again and delete the enclosing list.
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy oat milk"' }));
      fireEvent.change(screen.getByLabelText('Edit title for "Buy oat milk"'), {
        target: { value: "Buy almond milk" },
      });
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Chilled" },
      });

      fireEvent.click(screen.getByRole("button", { name: 'Delete list "Work"' }));
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Deleted list "Work"');

      await user.click(screen.getByRole("button", { name: "Undo" }));
      const nav = screen.getByRole("navigation", { name: "Task lists" });
      await user.click(within(nav).getByRole("button", { name: /^Work/ }));
      expect(screen.getByText("Buy almond milk")).toBeInTheDocument();
      expect(screen.getByText("Chilled")).toBeInTheDocument();
    });

    it("keeps previous title and preserves Undo when draft title is whitespace-only on Complete and Move", async () => {
      const user = await renderWithTasks();
      await user.click(screen.getByRole("button", { name: "Create new list" }));
      await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));

      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "   " },
      });
      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark task "Buy milk" as complete' }));

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Task completed");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy milk")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      fireEvent.change(screen.getByLabelText('Edit title for "Buy milk"'), {
        target: { value: "   " },
      });
      const moveSelect = screen.getByLabelText("Move to list");
      const myTasksOption = within(moveSelect).getByRole("option", {
        name: "My Tasks",
      }) as HTMLOptionElement;
      fireEvent.change(moveSelect, { target: { value: myTasksOption.value } });

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent('Moved to "My Tasks"');
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy milk")).toBeInTheDocument();
    });

    it("persists cleared notes and preserves Undo when completing an unblurred editor", async () => {
      const user = await renderWithTasks("Buy milk");
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      await user.type(screen.getByLabelText("Task notes"), "Old notes");
      await user.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.getByText("Old notes")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      fireEvent.change(screen.getByLabelText("Task notes"), { target: { value: "" } });
      fireEvent.click(screen.getByRole("checkbox", { name: 'Mark task "Buy milk" as complete' }));

      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Task completed");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Buy milk")).toBeInTheDocument();
      expect(screen.queryByText("Old notes")).not.toBeInTheDocument();
    });

    it("captures the copyable discarded draft when a task is deleted remotely in the same tick as Complete", async () => {
      const user = await renderWithTasks("Buy milk");
      const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      fireEvent.change(screen.getByLabelText("Task notes"), {
        target: { value: "Lost draft notes" },
      });

      const listId = JSON.parse(window.localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}")
        .lists[0].id as string;
      const remoteValue = JSON.stringify({
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        updatedAt: 999,
        lists: [
          { id: listId, title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 999 },
        ],
        tasks: [],
      });

      // Deliver the remote deletion and click Complete in the same tick before effects flush.
      act(() => {
        window.localStorage.setItem(WORKSPACE_V2_STORAGE_KEY, remoteValue);
        window.dispatchEvent(
          new StorageEvent("storage", { key: WORKSPACE_V2_STORAGE_KEY, newValue: remoteValue }),
        );
        fireEvent.click(screen.getByRole("checkbox", { name: 'Mark task "Buy milk" as complete' }));
      });

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        '"Buy milk" was deleted in another tab: your unsaved changes (notes, 16 characters) were discarded.',
      );
      await user.click(screen.getByRole("button", { name: "Copy discarded changes" }));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("Lost draft notes");
    });
  });

  it("moves tasks between lists and manages Starred view", async () => {
    const user = userEvent.setup();
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    await screen.findByText("No tasks yet. Add one!");

    // Create second list
    await user.click(screen.getByRole("button", { name: "Create new list" }));
    await user.type(screen.getByLabelText("New list name"), "Work{Enter}");
    expect(screen.getByRole("heading", { level: 2, name: "Work" })).toBeInTheDocument();

    // Add task to Work, star it, and move it to My Tasks
    await user.type(screen.getByLabelText("New task text"), "Quarterly report");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    await user.click(screen.getByRole("button", { name: 'Star task "Quarterly report"' }));

    await user.click(screen.getByRole("button", { name: 'Edit task "Quarterly report"' }));
    const moveSelect = screen.getByLabelText("Move to list");
    const myTasksOption = within(moveSelect).getByRole("option", {
      name: "My Tasks",
    }) as HTMLOptionElement;
    await user.selectOptions(moveSelect, myTasksOption.value);
    expect(screen.queryByText("Quarterly report")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent('Moved to "My Tasks"');

    // Undo brings it back to Work, then move it again
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("Quarterly report")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: 'Edit task "Quarterly report"' }));
    await user.selectOptions(screen.getByLabelText("Move to list"), myTasksOption.value);
    expect(screen.queryByText("Quarterly report")).not.toBeInTheDocument();

    // Verify it appears in Starred with My Tasks badge, and add another starred task
    const nav = screen.getByRole("navigation", { name: "Task lists" });
    await user.click(within(nav).getByRole("button", { name: /Starred/ }));

    expect(screen.getByRole("heading", { level: 2, name: "Starred" })).toBeInTheDocument();
    expect(screen.getByText("Quarterly report")).toBeInTheDocument();

    await user.type(screen.getByLabelText("New task text"), "Urgent call");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    expect(screen.getByText("Urgent call")).toBeInTheDocument();
  });

  it("moves completed tasks to collapsible Completed section and supports clear + undo", async () => {
    const user = userEvent.setup();
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    await screen.findByText("No tasks yet. Add one!");

    await user.type(screen.getByLabelText("New task text"), "Submit PR");
    await user.click(screen.getByRole("button", { name: "Add Task" }));

    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Submit PR" as complete' }));

    expect(screen.getByText("All tasks completed!")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Completed (1)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("Submit PR")).not.toBeInTheDocument();

    // Undo completion
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("Submit PR")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Completed/ })).not.toBeInTheDocument();

    // Re-complete, expand Completed, clear all, and undo
    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Submit PR" as complete' }));
    await user.click(screen.getByRole("button", { name: "Completed (1)" }));
    expect(screen.getByText("Submit PR")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete all completed tasks" }));
    expect(screen.getByText("No tasks yet. Add one!")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Cleared 1 completed task");

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("button", { name: "Completed (1)" })).toBeInTheDocument();
  });

  it("supports list rename/delete guards, global search, and theme switching", async () => {
    const user = userEvent.setup();
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    await screen.findByText("No tasks yet. Add one!");

    expect(screen.getByRole("button", { name: 'Delete list "My Tasks"' })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Create new list" }));
    await user.type(screen.getByLabelText("New list name"), "Groceries{Enter}");
    await user.type(screen.getByLabelText("New task text"), "Espresso beans");
    await user.click(screen.getByRole("button", { name: "Add Task" }));

    await user.click(screen.getByRole("button", { name: 'Rename list "Groceries"' }));
    const renameInput = screen.getByLabelText("List name");
    await user.clear(renameInput);
    await user.type(renameInput, "Market{Enter}");
    expect(screen.getByRole("heading", { level: 2, name: "Market" })).toBeInTheDocument();

    const searchInput = screen.getByRole("searchbox", { name: "Search tasks" });
    await user.type(searchInput, "Espresso");
    expect(screen.getByRole("heading", { level: 2, name: "Search results" })).toBeInTheDocument();
    expect(screen.getByText("Espresso beans")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    await user.click(screen.getByRole("button", { name: 'Delete list "Market"' }));
    expect(screen.getByRole("heading", { level: 2, name: "My Tasks" })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Theme"), "dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("manages 1-level subtasks, indent/outdent, parent completion cascade, and list sort modes", async () => {
    const user = userEvent.setup();
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    await screen.findByText("No tasks yet. Add one!");

    // Add two root tasks (root tasks insert at top: Zebra then Alpha)
    await user.type(screen.getByLabelText("New task text"), "Zebra");
    await user.click(screen.getByRole("button", { name: "Add Task" }));
    await user.type(screen.getByLabelText("New task text"), "Alpha");
    await user.click(screen.getByRole("button", { name: "Add Task" }));

    // Add subtask to Alpha
    await user.click(screen.getByRole("button", { name: 'Add subtask to "Alpha"' }));
    await user.type(screen.getByLabelText("New subtask text"), "Sub step{Enter}");
    const subtasksList = screen.getByRole("list", {
      name: 'Subtasks for "Alpha"',
    });
    expect(within(subtasksList).getByText("Sub step")).toBeInTheDocument();

    // Indent Zebra under Alpha
    await user.click(screen.getByRole("button", { name: 'Make "Zebra" a subtask' }));
    expect(within(subtasksList).getByText("Zebra")).toBeInTheDocument();

    // Outdent Zebra back to root
    await user.click(screen.getByRole("button", { name: 'Move "Zebra" to top level' }));
    expect(within(subtasksList).queryByText("Zebra")).not.toBeInTheDocument();

    // Sort by Title -> Alpha before Zebra
    await user.selectOptions(screen.getByLabelText("Sort by"), "title");
    const rootItems = Array.from(
      document.querySelectorAll("ul.task-tree-list > li > .task-item .task-text"),
    ).map((el) => el.textContent);
    expect(rootItems).toEqual(["Alpha", "Zebra"]);

    // Completing parent Alpha also completes its subtask "Sub step", and Undo restores both
    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Alpha" as complete' }));
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("Sub step")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Completed (2)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Sub step")).toBeInTheDocument();

    // Re-completing Alpha preserves hierarchy in Completed, and unchecking Alpha reopens both
    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Alpha" as complete' }));
    await user.click(screen.getByRole("button", { name: "Completed (2)" }));
    const completedSubtasksList = screen.getByRole("list", {
      name: 'Completed subtasks for "Alpha"',
    });
    expect(within(completedSubtasksList).getByText("Sub step")).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Alpha" as incomplete' }));
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Sub step")).toBeInTheDocument();

    // Completing only "Sub step" shows it in Completed with a parent context badge while Alpha stays active
    await user.click(screen.getByRole("checkbox", { name: 'Mark task "Sub step" as complete' }));
    await user.click(screen.getByRole("button", { name: "Completed (1)" }));
    expect(screen.getByText(/Subtask of\s+“?Alpha”?/i)).toBeInTheDocument();
  });

  it("recovers from corrupted storage JSON with a dismissible alert banner", async () => {
    const user = userEvent.setup();
    localStorage.setItem(WORKSPACE_V2_STORAGE_KEY, "{corrupted-json");

    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/corrupted/i);
    expect(screen.getByText("No tasks yet. Add one!")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("synchronizes workspace changes from another tab via storage events", async () => {
    const repository = new LocalStorageTaskRepository();
    render(<App repository={repository} />);

    await screen.findByText("No tasks yet. Add one!");

    const remoteSnapshot = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      updatedAt: 999,
      lists: [
        {
          id: "remote-list",
          title: "Remote List",
          sortMode: "manual" as const,
          createdAt: 100,
          updatedAt: 999,
        },
      ],
      tasks: [
        {
          id: "remote-task",
          listId: "remote-list",
          parentId: null,
          title: "Synced from another tab",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: 100,
          updatedAt: 999,
          completedAt: null,
        },
      ],
    };

    receiveRemoteWrite(JSON.stringify(remoteSnapshot));

    expect(
      await screen.findByRole("heading", { level: 2, name: "Remote List" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Synced from another tab")).toBeInTheDocument();
  });

  describe("task deleted in another tab while its editor is open", () => {
    async function openEditorWithDraft() {
      const user = userEvent.setup();
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");
      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await user.click(screen.getByRole("button", { name: 'Edit task "Buy milk"' }));
      return user;
    }

    function receiveRemoteSnapshot(tasks: unknown[], listId: string) {
      receiveRemoteWrite(
        JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 999,
          lists: [
            { id: listId, title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 999 },
          ],
          tasks,
        }),
      );
    }

    it("warns, keeps the draft copyable and frees it on dismiss", async () => {
      const user = await openEditorWithDraft();
      const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      await user.type(screen.getByLabelText("Task notes"), "Unsweetened");
      const listId = JSON.parse(window.localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}")
        .lists[0].id as string;

      receiveRemoteSnapshot([], listId);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        '"Buy milk" was deleted in another tab: your unsaved changes (notes, 11 characters) were discarded.',
      );
      expect(screen.queryByText("Buy milk")).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Copy discarded changes" }));
      expect(writeText).toHaveBeenCalledWith("Unsweetened");
      expect(await screen.findByText("Copied")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Dismiss notice" }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Copy discarded changes" }),
      ).not.toBeInTheDocument();
    });

    it("does not warn when the editor had no unsaved changes", async () => {
      await openEditorWithDraft();
      const listId = JSON.parse(window.localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}")
        .lists[0].id as string;

      receiveRemoteSnapshot([], listId);

      await waitFor(() => expect(screen.queryByText("Buy milk")).not.toBeInTheDocument());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("does not warn when the user deletes the task locally with a draft open", async () => {
      const user = await openEditorWithDraft();
      await user.type(screen.getByLabelText("Task notes"), "Unsaved");

      await user.click(screen.getByRole("button", { name: 'Delete task "Buy milk"' }));

      expect(screen.queryByText("Buy milk")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("settings modal and cross-tab-safe reset", () => {
    it("opens settings from Header, syncs theme selector, and returns focus on Escape", async () => {
      const user = userEvent.setup();
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      const settingsButton = screen.getByRole("button", { name: "Open settings" });
      await user.click(settingsButton);

      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      const modalThemeSelect = within(dialog).getByLabelText<HTMLSelectElement>("Theme");
      await user.selectOptions(modalThemeSelect, "dark");

      expect(document.querySelector<HTMLSelectElement>("#theme-select")?.value).toBe("dark");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
      expect(settingsButton).toHaveFocus();
    });

    it("resets workspace, backups, theme, search query, and view on confirmed reset", async () => {
      const user = userEvent.setup();
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      localStorage.setItem(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000`, "{old-backup");
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      await user.type(screen.getByLabelText("New task text"), "Buy milk");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await user.click(screen.getByRole("button", { name: /Starred/ }));
      await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "milk");

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await user.click(await screen.findByRole("button", { name: "Reset all data" }));
      await user.click(screen.getByRole("button", { name: "Confirm reset" }));

      await waitFor(() =>
        expect(screen.getByText("No recovery backups stored.")).toBeInTheDocument(),
      );
      expect(localStorage.getItem(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000`)).toBeNull();
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
      expect(document.querySelector<HTMLSelectElement>("#theme-select")?.value).toBe("system");

      await user.keyboard("{Escape}");
      expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Search tasks" }).value).toBe(
        "",
      );
      expect(screen.getByText("No tasks yet. Add one!")).toBeInTheDocument();
      expect(screen.queryByText("Buy milk")).not.toBeInTheDocument();
    });

    it("leaves tasks, backups, and theme untouched when reset fails", async () => {
      const user = userEvent.setup();
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      localStorage.setItem(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000`, "{keep-backup");
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      await user.type(screen.getByLabelText("New task text"), "Important task");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await waitFor(() => expect(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY)).not.toBeNull());

      vi.spyOn(repository, "save").mockRejectedValueOnce(
        new StorageError("QUOTA_EXCEEDED", "Quota full"),
      );

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await user.click(await screen.findByRole("button", { name: "Reset all data" }));
      await user.click(screen.getByRole("button", { name: "Confirm reset" }));

      const dialog = screen.getByRole("dialog", { name: "Settings" });
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Reset failed/i);
      expect(localStorage.getItem(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}1000`)).toBe("{keep-backup");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

      await user.keyboard("{Escape}");
      await user.keyboard("{Escape}");
      expect(screen.getByText("Important task")).toBeInTheDocument();
    });

    it("converges another open tab to fresh workspace and system theme on remote reset", async () => {
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      const user = userEvent.setup();
      await user.type(screen.getByLabelText("New task text"), "Old tab task");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await waitFor(() =>
        expect(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY)).toContain("Old tab task"),
      );

      const previous = JSON.parse(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}");
      const resetSnapshot = {
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        updatedAt: (previous.updatedAt as number) + 100,
        lists: [
          {
            id: "fresh-list-from-tab-a",
            title: "My Tasks",
            sortMode: "manual" as const,
            createdAt: (previous.updatedAt as number) + 100,
            updatedAt: (previous.updatedAt as number) + 100,
          },
        ],
        tasks: [],
      };

      act(() => {
        localStorage.removeItem(THEME_STORAGE_KEY);
        window.dispatchEvent(
          new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: null }),
        );
      });
      receiveRemoteWrite(JSON.stringify(resetSnapshot));

      expect(await screen.findByText("No tasks yet. Add one!")).toBeInTheDocument();
      expect(screen.queryByText("Old tab task")).not.toBeInTheDocument();
      expect(document.querySelector<HTMLSelectElement>("#theme-select")?.value).toBe("system");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    });

    it("imports a v2 JSON backup via SettingsModal with one-click Undo", async () => {
      const user = userEvent.setup();
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      await user.type(screen.getByLabelText("New task text"), "Original task");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      expect(screen.getByText("Original task")).toBeInTheDocument();

      const backupJson = exportWorkspaceBackup(
        {
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 100,
          lists: [
            {
              id: "imported-list",
              title: "Imported Work",
              sortMode: "manual",
              createdAt: 10,
              updatedAt: 100,
            },
          ],
          tasks: [
            {
              id: "imported-task",
              listId: "imported-list",
              parentId: null,
              title: "Imported task",
              notes: "",
              dueDate: null,
              isCompleted: false,
              isStarred: false,
              position: 0,
              createdAt: 10,
              updatedAt: 100,
              completedAt: null,
            },
          ],
        },
        Date.UTC(2026, 11, 20, 12, 0, 0),
      );

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (!fileInput) throw new Error("Missing file input");
      const file = new File([backupJson], "backup.json", { type: "application/json" });
      fireEvent.change(fileInput, { target: { files: [file] } });

      const preview = await screen.findByRole("region", { name: "Import backup preview" });
      await user.click(within(preview).getByRole("button", { name: "Confirm import" }));

      // P0-3: SettingsModal auto-closes on Confirm import so UndoSnackbar is immediately reachable.
      expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open settings" })).toHaveFocus();
      expect(screen.getByText("Imported task")).toBeInTheDocument();
      expect(screen.queryByText("Original task")).not.toBeInTheDocument();

      // One-click Undo restores previous workspace.
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent(
        "Restored workspace from backup",
      );
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByText("Original task")).toBeInTheDocument();
      expect(screen.queryByText("Imported task")).not.toBeInTheDocument();
    });

    it("prunes eligible completed groups via Cleanup while protecting active-parent subtasks and supports one-click Undo", async () => {
      const user = userEvent.setup();
      const oldTs = Date.now() - 120 * MS_PER_DAY;
      localStorage.setItem(
        WORKSPACE_V2_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: oldTs,
          lists: [
            {
              id: "l1",
              title: "My Tasks",
              sortMode: "manual",
              createdAt: oldTs,
              updatedAt: oldTs,
            },
          ],
          tasks: [
            {
              id: "active-parent",
              listId: "l1",
              parentId: null,
              title: "Open project",
              notes: "",
              dueDate: null,
              isCompleted: false,
              isStarred: false,
              position: 0,
              createdAt: oldTs,
              updatedAt: oldTs,
              completedAt: null,
            },
            {
              id: "protected-sub",
              listId: "l1",
              parentId: "active-parent",
              title: "Protected sub",
              notes: "",
              dueDate: null,
              isCompleted: true,
              isStarred: false,
              position: 0,
              createdAt: oldTs,
              updatedAt: oldTs,
              completedAt: oldTs,
            },
            {
              id: "old-done",
              listId: "l1",
              parentId: null,
              title: "Ancient done",
              notes: "",
              dueDate: null,
              isCompleted: true,
              isStarred: false,
              position: 1,
              createdAt: oldTs,
              updatedAt: oldTs,
              completedAt: oldTs,
            },
          ],
        }),
      );

      render(<App repository={new LocalStorageTaskRepository()} />);
      expect(await screen.findByText("Open project")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await user.selectOptions(await screen.findByLabelText("Pruning rule"), "olderThanDays");
      expect(screen.getByText(/1 completed subtask under active parents/i)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Prune now" }));

      // P0-3: SettingsModal auto-closes on Prune now so UndoSnackbar is immediately reachable.
      expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open settings" })).toHaveFocus();
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Pruned 1 completed task");
      await user.click(screen.getByRole("button", { name: /Completed \(1\)/ }));
      expect(screen.getByText("Protected sub")).toBeInTheDocument();
      expect(screen.queryByText("Ancient done")).not.toBeInTheDocument();

      // One-click Undo restores pruned task.
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByRole("button", { name: /Completed \(2\)/ })).toBeInTheDocument();
    });

    it("clears pruning policy on confirmed Reset all data and preserves it when reset fails", async () => {
      const user = userEvent.setup();
      localStorage.setItem(
        PRUNING_POLICY_STORAGE_KEY,
        JSON.stringify({ mode: "olderThanDays", days: 90 }),
      );
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      vi.spyOn(repository, "save").mockRejectedValueOnce(
        new StorageError("QUOTA_EXCEEDED", "Quota full"),
      );

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.click(within(dialog).getByRole("button", { name: "Reset all data" }));
      await user.click(within(dialog).getByRole("button", { name: "Confirm reset" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Reset failed/i);
      expect(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBe(
        JSON.stringify({ mode: "olderThanDays", days: 90 }),
      );

      // Retry succeeding reset clears pruning policy and reverts select to Off.
      await user.click(within(dialog).getByRole("button", { name: "Confirm reset" }));
      await waitFor(() => expect(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBeNull());
      expect(within(dialog).getByLabelText<HTMLSelectElement>("Pruning rule").value).toBe("off");
    });

    it("converges another open tab after REPLACE_WORKSPACE even when backup had older original timestamps", async () => {
      const repository = new LocalStorageTaskRepository();
      render(<App repository={repository} />);
      await screen.findByText("No tasks yet. Add one!");

      const user = userEvent.setup();
      await user.type(screen.getByLabelText("New task text"), "Tab B task");
      await user.click(screen.getByRole("button", { name: "Add Task" }));
      await waitFor(() =>
        expect(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY)).toContain("Tab B task"),
      );

      const previous = JSON.parse(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}");
      // Simulate Tab A having executed REPLACE_WORKSPACE, which stamped updatedAt strictly above previous.
      const stampedAt = (previous.updatedAt as number) + 1;
      const importedFromTabA = {
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        updatedAt: stampedAt,
        lists: [
          {
            id: "imp-list-a",
            title: "Imported from A",
            sortMode: "manual" as const,
            createdAt: 100,
            updatedAt: stampedAt,
          },
        ],
        tasks: [
          {
            id: "imp-task-a",
            listId: "imp-list-a",
            parentId: null,
            title: "Task from backup A",
            notes: "",
            dueDate: null,
            isCompleted: false,
            isStarred: false,
            position: 0,
            createdAt: 100,
            updatedAt: stampedAt,
            completedAt: null,
          },
        ],
      };

      receiveRemoteWrite(JSON.stringify(importedFromTabA));
      expect(await screen.findByText("Task from backup A")).toBeInTheDocument();
      expect(screen.queryByText("Tab B task")).not.toBeInTheDocument();
    });
  });

  describe("AI Assistant end-to-end integration", () => {
    function createIsolatedStorage(): Storage {
      const store = new Map<string, string>();
      return {
        get length() {
          return store.size;
        },
        clear() {
          store.clear();
        },
        getItem(key: string) {
          return store.get(key) ?? null;
        },
        key(index: number) {
          return [...store.keys()][index] ?? null;
        },
        removeItem(key: string) {
          store.delete(key);
        },
        setItem(key: string, value: string) {
          store.set(key, value);
        },
      };
    }

    it("toggles via Ctrl+J (ignored while Settings open), configures key, flushes active draft before Apply, and supports 1-click Undo", async () => {
      const user = userEvent.setup();
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });

      const listId = "l-ai-1";
      const taskId = "t-ai-1";
      localStorage.setItem(
        WORKSPACE_V2_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 500,
          lists: [
            {
              id: listId,
              title: "My Tasks",
              sortMode: "manual",
              createdAt: 100,
              updatedAt: 100,
            },
          ],
          tasks: [
            {
              id: taskId,
              listId,
              parentId: null,
              title: "Original title",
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
        }),
      );

      let callCount = 0;
      const fakeTransport: AgentTransport = {
        async createTurn(_request: AgentTransportRequest): Promise<AgentTransportResponse> {
          callCount += 1;
          if (callCount === 1) {
            return {
              steps: [
                {
                  type: "function_call",
                  id: "fc-propose-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Add follow-up task",
                    operations: [
                      {
                        type: "add_task",
                        listId,
                        title: "AI suggested task",
                      },
                    ],
                  },
                },
              ],
              outputText: "",
              functionCalls: [
                {
                  id: "fc-propose-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Add follow-up task",
                    operations: [
                      {
                        type: "add_task",
                        listId,
                        title: "AI suggested task",
                      },
                    ],
                  },
                },
              ],
            };
          }

          return {
            steps: [{ type: "model_text", text: "Please review the plan below." }],
            outputText: "Please review the plan below.",
            functionCalls: [],
          };
        },
      };

      render(
        <App
          repository={new LocalStorageTaskRepository()}
          aiTransport={fakeTransport}
          aiKeyStore={keyStore}
        />,
      );

      expect(await screen.findByText("Original title")).toBeInTheDocument();

      // Open drawer with Ctrl+J -> wait for lazy chunk to finish loading onboarding.
      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(await screen.findByText(/Connect your Gemini API key/i)).toBeInTheDocument();
      const drawer = screen.getByRole("dialog", { name: "AI Assistant" });

      // Configure API key opens SettingsModal focused directly on API key input.
      await user.click(within(drawer).getByRole("button", { name: "Configure API key" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const settingsDialog = screen.getByRole("dialog", { name: "Settings" });
      const apiKeyInput = within(settingsDialog).getByLabelText("Gemini API key");
      expect(apiKeyInput).toHaveFocus();

      // Ctrl+J must be ignored while SettingsModal is open.
      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(screen.getByRole("dialog", { name: "AI Assistant" })).toBeInTheDocument();

      await user.type(apiKeyInput, "AIzaAppIntegrationKey123");
      await user.click(within(settingsDialog).getByRole("button", { name: "Save key" }));
      await user.click(within(settingsDialog).getByRole("button", { name: "Close settings" }));

      // Start editing an existing task title without closing the editor (unflushed draft).
      await user.click(screen.getByRole("button", { name: 'Edit task "Original title"' }));
      const titleInput = screen.getByLabelText('Edit title for "Original title"');
      await user.clear(titleInput);
      await user.type(titleInput, "Draft edited title");

      // Ask assistant to propose a plan.
      await user.type(within(drawer).getByLabelText("Ask AI Assistant"), "Add follow-up");
      await user.click(within(drawer).getByRole("button", { name: "Send message" }));

      const card = await within(drawer).findByRole("region", {
        name: "Proposed changes: Add follow-up task",
      });
      await user.click(within(card).getByRole("button", { name: "Apply" }));

      // Both the flushed editor draft AND the AI-proposed task exist.
      expect(screen.getByText("Draft edited title")).toBeInTheDocument();
      expect(screen.getByText("AI suggested task")).toBeInTheDocument();
      expect(document.querySelector(".undo-snackbar")).toHaveTextContent("Add follow-up task");

      // 1-click Undo reverts the AI batch while keeping the flushed editor draft.
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.queryByText("AI suggested task")).not.toBeInTheDocument();
      expect(screen.getByText("Draft edited title")).toBeInTheDocument();
    });

    it("clears AI settings and API key on confirmed Reset all data", async () => {
      const user = userEvent.setup();
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaResetTestKey123456", { mode: "session" });
      localStorage.setItem(
        AI_SETTINGS_STORAGE_KEY,
        JSON.stringify({
          model: "gemini-3.5-flash-lite",
          storageMode: "session",
          localTtl: "7d",
          maxHistoryTurns: 15,
        }),
      );

      render(<App repository={new LocalStorageTaskRepository()} aiKeyStore={keyStore} />);
      await screen.findByText("No tasks yet. Add one!");

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.click(within(dialog).getByRole("button", { name: "Reset all data" }));
      await user.click(within(dialog).getByRole("button", { name: "Confirm reset" }));

      await waitFor(() => expect(localStorage.getItem(AI_SETTINGS_STORAGE_KEY)).toBeNull());
      expect(keyStore.getKey()).toBeNull();
      expect(within(dialog).getByText("Not configured")).toBeInTheDocument();
      expect(within(dialog).getByLabelText<HTMLSelectElement>("Model").value).toBe("gemini-helium");
    });

    it("keeps focus on Header settings button when closing Header-opened Settings while AssistantDrawer is open", async () => {
      const user = userEvent.setup();
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaFocusTestKey123456", { mode: "session" });

      render(<App repository={new LocalStorageTaskRepository()} aiKeyStore={keyStore} />);
      await screen.findByText("No tasks yet. Add one!");

      // Open drawer first.
      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(await screen.findByLabelText("Ask AI Assistant")).toBeInTheDocument();

      // Open Settings from Header button, then close it -> focus returns to Open settings.
      const settingsButton = screen.getByRole("button", { name: "Open settings" });
      await user.click(settingsButton);
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.click(within(dialog).getByRole("button", { name: "Close settings" }));

      expect(settingsButton).toHaveFocus();
    });

    it("returns focus to Toggle AI Assistant button when closing drawer via Ctrl+J", async () => {
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaShortcutFocusKey1234", { mode: "session" });

      render(<App repository={new LocalStorageTaskRepository()} aiKeyStore={keyStore} />);
      await screen.findByText("No tasks yet. Add one!");

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      const composer = await screen.findByLabelText("Ask AI Assistant");
      expect(composer).toHaveFocus();

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "AI Assistant" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Toggle AI Assistant" })).toHaveFocus();
    });

    it("syncs default KeyStore across tabs when another tab switches AI settings to local mode", async () => {
      const user = userEvent.setup();
      localStorage.removeItem(AI_SETTINGS_STORAGE_KEY);
      localStorage.removeItem(AI_API_KEY_LOCAL_STORAGE_KEY);

      render(<App repository={new LocalStorageTaskRepository()} />);
      await screen.findByText("No tasks yet. Add one!");

      const futureExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
      const localKeyPayload = JSON.stringify({
        v: 1,
        apiKey: "AIzaCrossTabLocalKey98765",
        savedAt: Date.now(),
        expiresAt: futureExpiry,
        ttl: "7d",
      });
      const localSettingsPayload = JSON.stringify({
        model: "gemini-helium",
        storageMode: "local",
        localTtl: "7d",
        maxHistoryTurns: 10,
      });

      act(() => {
        localStorage.setItem(AI_API_KEY_LOCAL_STORAGE_KEY, localKeyPayload);
        localStorage.setItem(AI_SETTINGS_STORAGE_KEY, localSettingsPayload);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: AI_SETTINGS_STORAGE_KEY,
            newValue: localSettingsPayload,
          }),
        );
      });

      // Open drawer -> should reflect configured state from Tab A's local key.
      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(await screen.findByLabelText("Ask AI Assistant")).toBeInTheDocument();

      // Open Settings -> shows Local storage mode and Saved locally status without wiping key.
      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      expect(within(dialog).getByLabelText<HTMLSelectElement>("Key storage mode").value).toBe(
        "local",
      );
      expect(within(dialog).getByText(/Saved locally · expires/i)).toBeInTheDocument();
      expect(localStorage.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBe(localKeyPayload);
    });

    it("closes AssistantDrawer and aborts an in-flight turn on Reset all data", async () => {
      const user = userEvent.setup();
      let capturedSignal: AbortSignal | undefined;
      let resolveTurn: ((value: AgentTransportResponse) => void) | null = null;
      const transport: AgentTransport = {
        async createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse> {
          capturedSignal = request.signal;
          return new Promise<AgentTransportResponse>((resolve) => {
            resolveTurn = resolve;
          });
        },
      };
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaResetAbortKey123456", { mode: "session" });

      render(
        <App
          repository={new LocalStorageTaskRepository()}
          aiKeyStore={keyStore}
          aiTransport={transport}
        />,
      );
      await screen.findByText("No tasks yet. Add one!");

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      const composer = await screen.findByLabelText("Ask AI Assistant");
      await user.type(composer, "In-flight prompt");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(capturedSignal?.aborted).toBe(false);

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.click(within(dialog).getByRole("button", { name: "Reset all data" }));
      await user.click(within(dialog).getByRole("button", { name: "Confirm reset" }));

      await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
      expect(screen.queryByRole("dialog", { name: "AI Assistant" })).not.toBeInTheDocument();
      expect(keyStore.getKey()).toBeNull();

      const finish = resolveTurn as ((value: AgentTransportResponse) => void) | null;
      finish?.({
        steps: [{ type: "model_text", text: "Resurrected reply" }],
        outputText: "Resurrected reply",
        functionCalls: [],
      });

      await user.click(within(dialog).getByRole("button", { name: "Close settings" }));
      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      expect(await screen.findByText(/Connect your Gemini API key/i)).toBeInTheDocument();
      expect(screen.queryByText("Resurrected reply")).not.toBeInTheDocument();
    });

    it("wipes orphaned sessionStorage key on cross-tab reset and preserves tab-local memory key on non-reset updates", async () => {
      const user = userEvent.setup();
      localStorage.removeItem(AI_SETTINGS_STORAGE_KEY);
      localStorage.removeItem(AI_API_KEY_LOCAL_STORAGE_KEY);
      sessionStorage.removeItem(AI_API_KEY_SESSION_STORAGE_KEY);

      render(<App repository={new LocalStorageTaskRepository()} />);
      await screen.findByText("No tasks yet. Add one!");

      // Configure a tab-local memory key through Settings.
      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.selectOptions(within(dialog).getByLabelText("Key storage mode"), "memory");
      await user.type(within(dialog).getByLabelText("Gemini API key"), "AIzaMemoryOnlyKey12345");
      await user.click(within(dialog).getByRole("button", { name: "Save key" }));
      expect(within(dialog).getByText("Memory only")).toBeInTheDocument();

      // Non-reset cross-tab settings update must NOT destroy the active memory key.
      const remoteSettings = JSON.stringify({
        model: "gemini-3.5-flash-lite",
        storageMode: "local",
        localTtl: "30d",
        maxHistoryTurns: 10,
      });
      act(() => {
        localStorage.setItem(AI_SETTINGS_STORAGE_KEY, remoteSettings);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: AI_SETTINGS_STORAGE_KEY,
            newValue: remoteSettings,
          }),
        );
      });
      expect(within(dialog).getByText("Memory only")).toBeInTheDocument();

      // Cross-tab reset must wipe any orphaned sessionStorage key and clear active state.
      sessionStorage.setItem(
        AI_API_KEY_SESSION_STORAGE_KEY,
        JSON.stringify({ v: 1, apiKey: "AIzaOrphanedSessionKey" }),
      );
      act(() => {
        localStorage.removeItem(AI_SETTINGS_STORAGE_KEY);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: AI_SETTINGS_STORAGE_KEY,
            newValue: null,
          }),
        );
      });
      expect(sessionStorage.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
      expect(within(dialog).getByText("Not configured")).toBeInTheDocument();
    });

    it("aborts in-flight AI turn when overwriting an active API key directly", async () => {
      const user = userEvent.setup();
      let capturedSignal: AbortSignal | undefined;
      const transport: AgentTransport = {
        async createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse> {
          capturedSignal = request.signal;
          return new Promise<AgentTransportResponse>(() => {});
        },
      };
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaInitialKey123456", { mode: "session" });

      render(
        <App
          repository={new LocalStorageTaskRepository()}
          aiKeyStore={keyStore}
          aiTransport={transport}
        />,
      );
      await screen.findByText("No tasks yet. Add one!");

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      await user.type(await screen.findByLabelText("Ask AI Assistant"), "Start turn");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(capturedSignal?.aborted).toBe(false);

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await screen.findByRole("heading", { name: "Appearance" });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      await user.type(within(dialog).getByLabelText("Gemini API key"), "AIzaReplacementKey999");
      await user.click(within(dialog).getByRole("button", { name: "Save key" }));

      await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
      expect(keyStore.getKey()).toBe("AIzaReplacementKey999");
    });

    it("clears injected aiKeyStore on cross-tab reset", async () => {
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaEmbeddedKey123456", { mode: "memory" });

      render(<App repository={new LocalStorageTaskRepository()} aiKeyStore={keyStore} />);
      await screen.findByText("No tasks yet. Add one!");
      expect(keyStore.getKey()).toBe("AIzaEmbeddedKey123456");

      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: AI_SETTINGS_STORAGE_KEY,
            newValue: null,
          }),
        );
      });
      expect(keyStore.getKey()).toBeNull();
    });

    it("rejects applying an AI change plan when an unflushed editor draft already applied the same update", async () => {
      const user = userEvent.setup();
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaDraftDryRunKey12345", { mode: "session" });

      const listId = "l-dry-1";
      const taskId = "t-dry-1";
      localStorage.setItem(
        WORKSPACE_V2_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 500,
          lists: [
            {
              id: listId,
              title: "My Tasks",
              sortMode: "manual",
              createdAt: 100,
              updatedAt: 100,
            },
          ],
          tasks: [
            {
              id: taskId,
              listId,
              parentId: null,
              title: "Original task",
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
        }),
      );

      let callCount = 0;
      const transport: AgentTransport = {
        async createTurn(): Promise<AgentTransportResponse> {
          callCount += 1;
          if (callCount === 1) {
            return {
              steps: [
                {
                  type: "function_call",
                  id: "fc-dry-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Rename task",
                    operations: [
                      {
                        type: "update_task",
                        taskId,
                        title: "Updated title",
                      },
                    ],
                  },
                },
              ],
              outputText: "",
              functionCalls: [
                {
                  id: "fc-dry-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Rename task",
                    operations: [
                      {
                        type: "update_task",
                        taskId,
                        title: "Updated title",
                      },
                    ],
                  },
                },
              ],
            };
          }
          return {
            steps: [{ type: "model_text", text: "Review rename." }],
            outputText: "Review rename.",
            functionCalls: [],
          };
        },
      };

      render(
        <App
          repository={new LocalStorageTaskRepository()}
          aiKeyStore={keyStore}
          aiTransport={transport}
        />,
      );
      expect(await screen.findByText("Original task")).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      const drawer = await screen.findByRole("dialog", { name: "AI Assistant" });
      await user.type(await within(drawer).findByLabelText("Ask AI Assistant"), "Rename task");
      await user.click(within(drawer).getByRole("button", { name: "Send message" }));
      const card = await within(drawer).findByRole("region", {
        name: "Proposed changes: Rename task",
      });

      // Edit the task to the exact same title WITHOUT blurring/closing the editor.
      await user.click(screen.getByRole("button", { name: 'Edit task "Original task"' }));
      fireEvent.change(screen.getByLabelText('Edit title for "Original task"'), {
        target: { value: "Updated title" },
      });

      // Use fireEvent.click so the editor input is NOT blurred before handleApplyChangePlan runs.
      fireEvent.click(within(card).getByRole("button", { name: "Apply" }));

      expect(await within(drawer).findByRole("alert")).toHaveTextContent(
        "Selected changes produced no effective workspace updates.",
      );
      expect(document.querySelector(".undo-snackbar")).not.toBeInTheDocument();
    });

    it("shares a single timestamp between flushing an editor draft and applying an AI batch", async () => {
      const user = userEvent.setup();
      const keyStore = createKeyStore({
        sessionStorage: createIsolatedStorage(),
        localStorage: createIsolatedStorage(),
      });
      keyStore.saveKey("AIzaSharedNowKey12345", { mode: "session" });

      const listId = "l-now-1";
      const taskId = "t-now-1";
      localStorage.setItem(
        WORKSPACE_V2_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          updatedAt: 500,
          lists: [
            { id: listId, title: "My Tasks", sortMode: "manual", createdAt: 100, updatedAt: 100 },
          ],
          tasks: [
            {
              id: taskId,
              listId,
              parentId: null,
              title: "Original",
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
        }),
      );

      let callCount = 0;
      const transport: AgentTransport = {
        async createTurn(): Promise<AgentTransportResponse> {
          callCount += 1;
          if (callCount === 1) {
            return {
              steps: [
                {
                  type: "function_call",
                  id: "fc-now-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Add sibling task",
                    operations: [{ type: "add_task", listId, title: "Sibling task" }],
                  },
                },
              ],
              outputText: "",
              functionCalls: [
                {
                  id: "fc-now-1",
                  name: "propose_workspace_changes",
                  arguments: {
                    summary: "Add sibling task",
                    operations: [{ type: "add_task", listId, title: "Sibling task" }],
                  },
                },
              ],
            };
          }
          return {
            steps: [{ type: "model_text", text: "Review addition." }],
            outputText: "Review addition.",
            functionCalls: [],
          };
        },
      };

      render(
        <App
          repository={new LocalStorageTaskRepository()}
          aiKeyStore={keyStore}
          aiTransport={transport}
        />,
      );
      expect(await screen.findByText("Original")).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "j", ctrlKey: true });
      const drawer = await screen.findByRole("dialog", { name: "AI Assistant" });
      await user.type(await within(drawer).findByLabelText("Ask AI Assistant"), "Add sibling");
      await user.click(within(drawer).getByRole("button", { name: "Send message" }));
      const card = await within(drawer).findByRole("region", {
        name: "Proposed changes: Add sibling task",
      });

      await user.click(screen.getByRole("button", { name: 'Edit task "Original"' }));
      fireEvent.change(screen.getByLabelText('Edit title for "Original"'), {
        target: { value: "Flushed draft" },
      });

      let tick = 1_800_000_000_000;
      const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
        tick += 1_000;
        return tick;
      });
      try {
        fireEvent.click(within(card).getByRole("button", { name: "Apply" }));
      } finally {
        dateNowSpy.mockRestore();
      }

      await waitFor(() => {
        const saved = JSON.parse(localStorage.getItem(WORKSPACE_V2_STORAGE_KEY) ?? "{}");
        const flushedTask = saved.tasks?.find((t: { id: string }) => t.id === taskId);
        const addedTask = saved.tasks?.find((t: { title: string }) => t.title === "Sibling task");
        expect(flushedTask?.title).toBe("Flushed draft");
        // Both actions share the single captured `now`; the reducer bumps the subsequent batch
        // step monotonically by +1 instead of advancing by +1000ms from a second Date.now() call.
        expect(addedTask?.createdAt).toBe(flushedTask?.updatedAt + 1);
      });
    });

    it("focuses SettingsLoadingFallback on mount and restores focus on Escape, Close, and backdrop click", async () => {
      const user = userEvent.setup();
      const trigger = document.createElement("button");
      document.body.appendChild(trigger);
      const returnFocusRef = { current: trigger };
      const onClose = vi.fn<() => void>();

      const { unmount } = render(
        <SettingsLoadingFallback onClose={onClose} returnFocusRef={returnFocusRef} />,
      );
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      expect(dialog).toHaveFocus();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(trigger).toHaveFocus();

      await user.click(screen.getByRole("button", { name: "Close settings" }));
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(trigger).toHaveFocus();

      const backdrop = document.querySelector(".settings-modal-backdrop");
      expect(backdrop).not.toBeNull();
      await user.click(backdrop as Element);
      expect(onClose).toHaveBeenCalledTimes(3);
      expect(trigger).toHaveFocus();

      unmount();
      trigger.remove();
    });
  });

  describe("Package 3 accessibility, overlays, and responsive layout", () => {
    function stubMatchMedia(matcher: (query: string) => boolean) {
      const original = window.matchMedia;
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn<(query: string) => MediaQueryList>((query: string) => ({
          matches: matcher(query),
          media: query,
          onchange: null,
          addListener: vi.fn<() => void>(),
          removeListener: vi.fn<() => void>(),
          addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
          removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
          dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
        })),
      });
      return () => {
        Object.defineProperty(window, "matchMedia", {
          writable: true,
          configurable: true,
          value: original,
        });
      };
    }

    it("renders skip link, live search count, and collapsible desktop sidebar controls", async () => {
      const user = userEvent.setup();
      render(<App repository={new LocalStorageTaskRepository()} />);
      await screen.findByText("No tasks yet. Add one!");

      const skipLink = screen.getByRole("link", { name: "Skip to main content" });
      expect(skipLink).toHaveAttribute("href", "#main-content");
      const main = document.getElementById("main-content");
      expect(main).toHaveAttribute("tabindex", "-1");

      const menuButton = screen.getByRole("button", { name: "Toggle navigation drawer" });
      const sidebar = document.getElementById("app-sidebar");
      expect(menuButton).toHaveAttribute("aria-controls", "app-sidebar");
      expect(menuButton).toHaveAttribute("aria-expanded", "true");
      expect(sidebar).not.toHaveClass("collapsed");
      expect(sidebar).not.toHaveAttribute("inert");

      await user.click(menuButton);
      expect(menuButton).toHaveAttribute("aria-expanded", "false");
      expect(sidebar).toHaveClass("collapsed");
      expect(sidebar).toHaveAttribute("inert");
      expect(main).not.toHaveAttribute("inert");

      // Search result count is announced politely.
      const searchInput = screen.getByRole("searchbox", { name: "Search tasks" });
      await user.type(searchInput, "missing-query");
      const searchSubtitle = screen.getByText(/0 matches/i);
      expect(searchSubtitle).toHaveAttribute("aria-live", "polite");
      expect(searchSubtitle).toHaveAttribute("aria-atomic", "true");
    });

    it("keeps mobile sidebar and AssistantDrawer mutually exclusive and applies inert to background regions", async () => {
      const restore = stubMatchMedia(
        (query) => query === MOBILE_DRAWER_MEDIA_QUERY || query === ASSISTANT_OVERLAY_MEDIA_QUERY,
      );
      try {
        const user = userEvent.setup();
        render(<App repository={new LocalStorageTaskRepository()} />);
        await screen.findByText("No tasks yet. Add one!");

        const header = document.querySelector(".app-header") as HTMLElement;
        const workspaceBody = document.querySelector(".workspace-body") as HTMLElement;
        const sidebar = document.getElementById("app-sidebar") as HTMLElement;
        const main = document.getElementById("main-content") as HTMLElement;
        const menuButton = screen.getByRole("button", { name: "Toggle navigation drawer" });
        const assistantButton = screen.getByRole("button", { name: "Toggle AI Assistant" });
        expect(assistantButton).toHaveAttribute("aria-controls", "assistant-drawer");

        // Open mobile sidebar -> header & main inert, sidebar active.
        await user.click(menuButton);
        expect(sidebar).not.toHaveAttribute("inert");
        expect(sidebar).toHaveAttribute("aria-modal", "true");
        expect(header).toHaveAttribute("inert");
        expect(main).toHaveAttribute("inert");
        expect(workspaceBody).not.toHaveAttribute("inert");

        // Press Ctrl+J -> closes mobile sidebar and opens overlay AssistantDrawer.
        fireEvent.keyDown(document, { key: "j", ctrlKey: true });
        await screen.findByRole("dialog", { name: "AI Assistant" });
        expect(menuButton).toHaveAttribute("aria-expanded", "false");
        expect(sidebar).toHaveAttribute("inert");
        expect(header).toHaveAttribute("inert");
        expect(main).toHaveAttribute("inert");
        expect(workspaceBody).not.toHaveAttribute("inert");

        // Open AI Settings from inside AssistantDrawer -> SettingsModal inerts workspace-body.
        await user.click(screen.getByRole("button", { name: "Configure API key" }));
        const settingsDialog = await screen.findByRole("dialog", { name: "Settings" });
        expect(settingsDialog).toBeInTheDocument();
        expect(workspaceBody).toHaveAttribute("inert");
        expect(header).toHaveAttribute("inert");

        // Close SettingsModal without configuring key -> focus returns inside AssistantDrawer.
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Configure API key" })).toHaveFocus();

        // Save key inside SettingsModal, then close -> focus returns to composer inside drawer.
        await user.click(screen.getByRole("button", { name: "Configure API key" }));
        const apiKeyInput = await screen.findByLabelText("Gemini API key");
        await user.type(apiKeyInput, "AIzaReturnFocusKey1234567890");
        await user.click(screen.getByRole("button", { name: "Save key" }));
        fireEvent.keyDown(document, { key: "Escape" });
        expect(await screen.findByLabelText("Ask AI Assistant")).toHaveFocus();
      } finally {
        restore();
      }
    });

    it("never invokes .focus() on an element inside an inert subtree when closing overlays", async () => {
      const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();
      let matchesMobile = true;
      let matchesOverlay = true;
      const getMatches = (query: string) => {
        if (query === MOBILE_DRAWER_MEDIA_QUERY) return matchesMobile;
        if (query === ASSISTANT_OVERLAY_MEDIA_QUERY) return matchesOverlay;
        return false;
      };
      const originalMatchMedia = window.matchMedia;
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn<(query: string) => MediaQueryList>((query: string) => ({
          get matches() {
            return getMatches(query);
          },
          media: query,
          onchange: null,
          addListener: vi.fn<() => void>(),
          removeListener: vi.fn<() => void>(),
          addEventListener: vi.fn<
            (_type: string, listener: EventListenerOrEventListenerObject | null) => void
          >((_type, listener) => {
            if (typeof listener === "function") {
              const bucket = listeners.get(query) ?? new Set();
              bucket.add(listener as (event: MediaQueryListEvent) => void);
              listeners.set(query, bucket);
            }
          }),
          removeEventListener: vi.fn<
            (_type: string, listener: EventListenerOrEventListenerObject | null) => void
          >((_type, listener) => {
            if (typeof listener === "function") {
              listeners.get(query)?.delete(listener as (event: MediaQueryListEvent) => void);
            }
          }),
          dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
        })),
      });

      const originalFocusDescriptor = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "focus",
      );
      const originalFocus =
        typeof originalFocusDescriptor?.value === "function"
          ? (originalFocusDescriptor.value as (this: HTMLElement, options?: FocusOptions) => void)
          : undefined;
      const inertFocusCalls: string[] = [];
      const focusSpy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (this.closest("[inert]") !== null) {
          inertFocusCalls.push(
            `${this.tagName}#${this.id || "(no-id)"}[${this.getAttribute("aria-label") ?? ""}]`,
          );
        }
        originalFocus?.call(this, options);
      });

      try {
        const user = userEvent.setup();
        render(<App repository={new LocalStorageTaskRepository()} />);
        await screen.findByText("No tasks yet. Add one!");

        const menuButton = screen.getByRole("button", { name: "Toggle navigation drawer" });
        const assistantButton = screen.getByRole("button", { name: "Toggle AI Assistant" });
        const settingsButton = screen.getByRole("button", { name: "Open settings" });

        // 1. Mobile sidebar close button
        await user.click(menuButton);
        await user.click(screen.getByRole("button", { name: "Close navigation drawer" }));
        expect(menuButton).toHaveFocus();

        // 2. Mobile sidebar Escape
        await user.click(menuButton);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(menuButton).toHaveFocus();

        // 3. Mobile sidebar view selection -> focus moves to #main-content after inert clears
        await user.click(menuButton);
        await user.click(screen.getByRole("button", { name: /Starred/ }));
        expect(document.getElementById("main-content")).toHaveFocus();

        // 4. Overlay AssistantDrawer -> open SettingsModal -> close returns inside drawer
        await user.click(assistantButton);
        const configureBtn = await screen.findByRole("button", { name: "Configure API key" });
        await user.click(configureBtn);
        await screen.findByRole("dialog", { name: "Settings" });
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.getByRole("button", { name: "Configure API key" })).toHaveFocus();

        // 5. Overlay AssistantDrawer close returns to header toggle button after inert clears
        fireEvent.keyDown(document, { key: "Escape" });
        expect(assistantButton).toHaveFocus();

        // 6. Header SettingsModal close returns to settings button after inert clears
        await user.click(settingsButton);
        await screen.findByRole("dialog", { name: "Settings" });
        await user.click(screen.getByRole("button", { name: "Close settings" }));
        expect(settingsButton).toHaveFocus();

        // 7. Resize mobile -> desktop -> mobile resets isMobileSidebarOpen
        const notifyMediaQueries = () => {
          for (const [query, bucket] of listeners) {
            const event = { matches: getMatches(query), media: query } as MediaQueryListEvent;
            for (const listener of bucket) listener(event);
          }
        };
        await user.click(menuButton);
        expect(menuButton).toHaveAttribute("aria-expanded", "true");
        act(() => {
          matchesMobile = false;
          matchesOverlay = false;
          notifyMediaQueries();
        });
        act(() => {
          matchesMobile = true;
          matchesOverlay = true;
          notifyMediaQueries();
        });
        expect(menuButton).toHaveAttribute("aria-expanded", "false");

        expect(inertFocusCalls).toEqual([]);
      } finally {
        focusSpy.mockRestore();
        Object.defineProperty(window, "matchMedia", {
          writable: true,
          configurable: true,
          value: originalMatchMedia,
        });
      }
    });

    it("clears pendingFocusRef if target remains inert across multi-step desktop and overlay resizes", async () => {
      const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();
      let matchesMobile = false;
      let matchesOverlay = false;
      const getMatches = (query: string) => {
        if (query === MOBILE_DRAWER_MEDIA_QUERY) return matchesMobile;
        if (query === ASSISTANT_OVERLAY_MEDIA_QUERY) return matchesOverlay;
        return false;
      };
      const originalMatchMedia = window.matchMedia;
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn<(query: string) => MediaQueryList>((query: string) => ({
          get matches() {
            return getMatches(query);
          },
          media: query,
          onchange: null,
          addListener: vi.fn<() => void>(),
          removeListener: vi.fn<() => void>(),
          addEventListener: vi.fn<
            (_type: string, listener: EventListenerOrEventListenerObject | null) => void
          >((_type, listener) => {
            if (typeof listener === "function") {
              const bucket = listeners.get(query) ?? new Set();
              bucket.add(listener as (event: MediaQueryListEvent) => void);
              listeners.set(query, bucket);
            }
          }),
          removeEventListener: vi.fn<
            (_type: string, listener: EventListenerOrEventListenerObject | null) => void
          >((_type, listener) => {
            if (typeof listener === "function") {
              listeners.get(query)?.delete(listener as (event: MediaQueryListEvent) => void);
            }
          }),
          dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
        })),
      });

      const originalFocusDescriptor = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "focus",
      );
      const originalFocus =
        typeof originalFocusDescriptor?.value === "function"
          ? (originalFocusDescriptor.value as (this: HTMLElement, options?: FocusOptions) => void)
          : undefined;
      const inertFocusCalls: string[] = [];
      const focusSpy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (this.closest("[inert]") !== null) {
          inertFocusCalls.push(
            `${this.tagName}#${this.id || "(no-id)"}[${this.getAttribute("aria-label") ?? ""}]`,
          );
        }
        originalFocus?.call(this, options);
      });

      const notifyMediaQueries = () => {
        for (const [query, bucket] of listeners) {
          const event = { matches: getMatches(query), media: query } as MediaQueryListEvent;
          for (const listener of bucket) listener(event);
        }
      };

      try {
        const user = userEvent.setup();
        render(<App repository={new LocalStorageTaskRepository()} />);
        await screen.findByText("No tasks yet. Add one!");

        const assistantButton = screen.getByRole("button", { name: "Toggle AI Assistant" });
        const settingsButton = screen.getByRole("button", { name: "Open settings" });

        // Open AssistantDrawer on desktop (> 68.75rem / 1100px), then open Settings from Header.
        await user.click(assistantButton);
        await screen.findByRole("button", { name: "Configure API key" });
        await user.click(settingsButton);
        await screen.findByRole("dialog", { name: "Settings" });

        // Resize to overlay (<= 68.75rem / 1100px) while Settings is open so header remains inert.
        act(() => {
          matchesOverlay = true;
          notifyMediaQueries();
        });

        // Close Settings; settingsButton is inside the inert header so focus must not move there.
        await user.click(screen.getByRole("button", { name: "Close settings" }));
        expect(settingsButton).not.toHaveFocus();

        // Resize back to desktop (> 68.75rem / 1100px) with AssistantDrawer still open:
        // stale pendingFocusRef must have been cleared and must NOT steal focus to settingsButton.
        act(() => {
          matchesOverlay = false;
          notifyMediaQueries();
        });
        expect(settingsButton).not.toHaveFocus();
        expect(inertFocusCalls).toEqual([]);
      } finally {
        focusSpy.mockRestore();
        Object.defineProperty(window, "matchMedia", {
          writable: true,
          configurable: true,
          value: originalMatchMedia,
        });
      }
    });
  });
});
