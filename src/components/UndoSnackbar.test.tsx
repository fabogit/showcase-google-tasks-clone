import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createEmptyWorkspace } from "../domain/schema";
import { UndoSnackbar } from "./UndoSnackbar";

describe("UndoSnackbar", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders status alert, triggers undo and dismiss, and auto-hides", () => {
    vi.useFakeTimers();

    const onUndo = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();

    const { rerender } = render(
      <UndoSnackbar
        undoEntry={{
          id: "u1",
          label: "Task deleted",
          previousSnapshot: createEmptyWorkspace({
            now: () => 1,
            createId: () => "l1",
          }),
        }}
        onUndo={onUndo}
        onDismiss={onDismiss}
        autoHideDurationMs={3000}
      />,
    );

    const status = screen.getByRole("status");
    expect(status.tagName).toBe("OUTPUT");
    expect(status).toHaveTextContent("Task deleted");
    expect(status).not.toHaveTextContent("Undo");
    expect(status).not.toHaveTextContent("Dismiss notification");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3000);
    expect(onDismiss).toHaveBeenCalledTimes(2);

    rerender(<UndoSnackbar undoEntry={null} onUndo={onUndo} onDismiss={onDismiss} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  describe("auto-hide pausing (WCAG 2.2.1)", () => {
    const ENTRY = {
      id: "u1",
      label: "Task deleted",
      previousSnapshot: createEmptyWorkspace({ now: () => 1, createId: () => "l1" }),
    };

    function renderSnackbar() {
      const onDismiss = vi.fn<() => void>();
      render(
        <>
          <button type="button">Outside</button>
          <UndoSnackbar
            undoEntry={ENTRY}
            onUndo={vi.fn<() => void>()}
            onDismiss={onDismiss}
            autoHideDurationMs={3000}
          />
        </>,
      );
      const snackbar = document.querySelector(".undo-snackbar");
      if (!snackbar) {
        throw new Error("Missing .undo-snackbar container");
      }
      return { onDismiss, snackbar };
    }

    it("does not auto-hide while hovered and restarts the countdown on leave", () => {
      vi.useFakeTimers();
      const { onDismiss, snackbar } = renderSnackbar();

      fireEvent.mouseEnter(snackbar);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      fireEvent.mouseLeave(snackbar);
      act(() => {
        vi.advanceTimersByTime(2_999);
      });
      expect(onDismiss).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it("does not auto-hide while focus is inside and resumes when focus leaves", () => {
      vi.useFakeTimers();
      const { onDismiss } = renderSnackbar();

      act(() => {
        screen.getByRole("button", { name: "Undo" }).focus();
      });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Moving focus between controls inside the snackbar keeps it paused.
      act(() => {
        screen.getByRole("button", { name: "Dismiss notification" }).focus();
      });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      act(() => {
        screen.getByRole("button", { name: "Outside" }).focus();
      });
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it("stays paused while only one of hover and focus ends", () => {
      vi.useFakeTimers();
      const { onDismiss, snackbar } = renderSnackbar();

      fireEvent.mouseEnter(snackbar);
      act(() => {
        screen.getByRole("button", { name: "Undo" }).focus();
      });
      fireEvent.mouseLeave(snackbar);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();
    });

    it("starts a fresh countdown for the next entry after a hovered one was removed", () => {
      vi.useFakeTimers();
      const onDismiss = vi.fn<() => void>();
      const props = { onUndo: vi.fn<() => void>(), onDismiss, autoHideDurationMs: 3000 };
      const { rerender } = render(<UndoSnackbar undoEntry={ENTRY} {...props} />);

      const snackbar = document.querySelector(".undo-snackbar");
      if (!snackbar) {
        throw new Error("Missing .undo-snackbar container");
      }
      fireEvent.mouseEnter(snackbar);
      // Undo clicked under the pointer: the element disappears without a mouseleave.
      rerender(<UndoSnackbar undoEntry={null} {...props} />);
      rerender(<UndoSnackbar undoEntry={{ ...ENTRY, id: "u2" }} {...props} />);

      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });
  });
});
