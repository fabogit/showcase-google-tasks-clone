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

function renderSidebar(isOpen: boolean) {
  const onCloseMobile = vi.fn<() => void>();
  const menuButton = document.createElement("button");
  document.body.append(menuButton);
  const returnFocusRef = { current: menuButton };

  const ui = (open: boolean) => (
    <Sidebar
      lists={LISTS}
      tasks={[]}
      activeView={{ kind: "list", listId: "l1" }}
      isOpen={open}
      onSelectView={vi.fn<() => void>()}
      onCreateList={vi.fn<() => void>()}
      onRenameList={vi.fn<() => void>()}
      onDeleteList={vi.fn<() => void>()}
      onCloseMobile={onCloseMobile}
      returnFocusRef={returnFocusRef}
    />
  );
  const utils = render(ui(isOpen));

  return {
    ...utils,
    onCloseMobile,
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

  it("never makes the sidebar inert or steals focus on desktop", () => {
    mockViewport(false);
    const { aside, onCloseMobile, menuButton } = renderSidebar(false);

    expect(aside()).not.toHaveAttribute("inert");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCloseMobile).not.toHaveBeenCalled();
    expect(menuButton).not.toHaveFocus();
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
