import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { TaskListEntity } from "../domain/types";
import { MOBILE_DRAWER_MEDIA_QUERY } from "../utils/breakpoints";
import { Sidebar } from "./Sidebar";

const LISTS: readonly TaskListEntity[] = [
  { id: "l1", title: "My Tasks", sortMode: "manual", createdAt: 1, updatedAt: 1 },
];

function mockViewport(isMobile: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: isMobile && query === MOBILE_DRAWER_MEDIA_QUERY,
    media: query,
    onchange: null,
    addListener: vi.fn<() => void>(),
    removeListener: vi.fn<() => void>(),
    addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
    removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
    dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
  }));
}

function renderSidebar(isOpen: boolean, options?: { mainContent?: HTMLElement }) {
  const onCloseMobile = vi.fn<() => void>();
  const onSelectView = vi.fn<() => void>();
  const menuButton = document.createElement("button");
  document.body.append(menuButton);
  const returnFocusRef = { current: menuButton };
  const mainContentRef = options?.mainContent ? { current: options.mainContent } : undefined;

  const ui = (open: boolean) => (
    <Sidebar
      lists={LISTS}
      tasks={[]}
      activeView={{ kind: "list", listId: "l1" }}
      isOpen={open}
      onSelectView={onSelectView}
      onCreateList={vi.fn<() => void>()}
      onRenameList={vi.fn<() => void>()}
      onDeleteList={vi.fn<() => void>()}
      onCloseMobile={onCloseMobile}
      returnFocusRef={returnFocusRef}
      mainContentRef={mainContentRef}
    />
  );
  const utils = render(ui(isOpen));

  return {
    ...utils,
    onCloseMobile,
    onSelectView,
    menuButton,
    setOpen: (open: boolean) => utils.rerender(ui(open)),
    aside: () => document.querySelector("aside.app-sidebar") as HTMLElement,
  };
}

describe("Sidebar mobile drawer accessibility", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("makes the closed drawer inert and the open one interactive", () => {
    mockViewport(true);
    const { aside, setOpen } = renderSidebar(false);

    expect(aside()).toHaveAttribute("inert");

    setOpen(true);
    expect(aside()).not.toHaveAttribute("inert");

    setOpen(false);
    expect(aside()).toHaveAttribute("inert");
  });

  it("moves focus into the drawer when it opens", () => {
    mockViewport(true);
    const { aside, setOpen } = renderSidebar(false);
    expect(aside().contains(document.activeElement)).toBe(false);

    setOpen(true);

    expect(aside().contains(document.activeElement)).toBe(true);
  });

  it("closes on Escape and returns focus to the menu button", () => {
    mockViewport(true);
    const { onCloseMobile, menuButton } = renderSidebar(true);

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onCloseMobile).toHaveBeenCalledTimes(1);
    expect(menuButton).toHaveFocus();
  });

  it("ignores Escape while the drawer is closed", () => {
    mockViewport(true);
    const { onCloseMobile, menuButton } = renderSidebar(false);

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onCloseMobile).not.toHaveBeenCalled();
    expect(menuButton).not.toHaveFocus();
  });

  it("lets Escape cancel the inline list form without also closing the drawer", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { onCloseMobile } = renderSidebar(true);

    await user.click(screen.getByRole("button", { name: "Create new list" }));
    await user.keyboard("{Escape}");

    expect(screen.queryByLabelText("New list name")).not.toBeInTheDocument();
    expect(onCloseMobile).not.toHaveBeenCalled();
  });

  it("collapses and becomes inert on desktop when closed, and ignores Escape when open", () => {
    mockViewport(false);
    const { aside, onCloseMobile, menuButton, setOpen } = renderSidebar(true);

    expect(aside()).not.toHaveAttribute("inert");
    expect(aside()).not.toHaveClass("collapsed");
    expect(aside()).toHaveAttribute("aria-label", "Task lists sidebar");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCloseMobile).not.toHaveBeenCalled();
    expect(menuButton).not.toHaveFocus();

    setOpen(false);
    expect(aside()).toHaveClass("collapsed");
    expect(aside()).toHaveAttribute("inert");
  });

  it("renders mobile drawer as modal dialog with close button, focus trap, and Escape preventDefault", () => {
    mockViewport(true);
    const { aside, onCloseMobile, menuButton } = renderSidebar(true);

    expect(aside()).toHaveAttribute("role", "dialog");
    expect(aside()).toHaveAttribute("aria-modal", "true");
    expect(aside()).toHaveAttribute("aria-label", "Task lists navigation");
    expect(screen.getByRole("button", { name: "Close navigation drawer" })).toBeInTheDocument();

    const scrim = document.querySelector(".sidebar-scrim");
    expect(scrim).toHaveAttribute("aria-hidden", "true");
    expect(scrim?.tagName).toBe("DIV");

    // Tab wraps from last focusable button back to first inside drawer.
    const buttons = Array.from(
      aside().querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    buttons[buttons.length - 1].focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(buttons[0]).toHaveFocus();

    // Shift+Tab wraps from first back to last.
    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(buttons[buttons.length - 1]).toHaveFocus();

    // Escape calls preventDefault so no second overlay closes simultaneously.
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
    expect(menuButton).toHaveFocus();
  });

  it("restores focus on inline create/rename close and moves focus to main content on mobile select", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const mainEl = document.createElement("main");
    mainEl.id = "main-content";
    mainEl.tabIndex = -1;
    document.body.append(mainEl);

    const { onCloseMobile, onSelectView } = renderSidebar(true, { mainContent: mainEl });

    await user.click(screen.getByRole("button", { name: "Create new list" }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Create new list" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: 'Rename list "My Tasks"' }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /^My Tasks/ })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: /Starred/ }));
    expect(onSelectView).toHaveBeenCalledWith({ kind: "starred" });
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
    expect(mainEl).toHaveFocus();
  });

  it("renders sidebar-scrim only when the mobile drawer is open", () => {
    mockViewport(false);
    const { rerender } = render(
      <Sidebar
        lists={LISTS}
        tasks={[]}
        activeView={{ kind: "list", listId: "l1" }}
        isOpen
        onSelectView={vi.fn<() => void>()}
        onCreateList={vi.fn<() => void>()}
        onRenameList={vi.fn<() => void>()}
        onDeleteList={vi.fn<() => void>()}
        onCloseMobile={vi.fn<() => void>()}
      />,
    );
    expect(document.querySelector(".sidebar-scrim")).not.toBeInTheDocument();

    vi.restoreAllMocks();
    mockViewport(true);
    rerender(
      <Sidebar
        lists={LISTS}
        tasks={[]}
        activeView={{ kind: "list", listId: "l1" }}
        isOpen
        onSelectView={vi.fn<() => void>()}
        onCreateList={vi.fn<() => void>()}
        onRenameList={vi.fn<() => void>()}
        onDeleteList={vi.fn<() => void>()}
        onCloseMobile={vi.fn<() => void>()}
      />,
    );
    expect(document.querySelector(".sidebar-scrim")).toBeInTheDocument();
  });
});
