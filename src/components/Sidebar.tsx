import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { selectSidebarCounts } from "../domain/selectors";
import { MAX_LIST_TITLE_LENGTH, type TaskEntity, type TaskListEntity } from "../domain/types";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { MOBILE_DRAWER_MEDIA_QUERY } from "../utils/breakpoints";
import { trapFocusTabKey } from "../utils/focusTrap";
import { CloseIcon, EditIcon, ListIcon, PlusIcon, StarIcon, TrashIcon } from "./Icons";

export type SidebarActiveView =
  | { readonly kind: "list"; readonly listId: string }
  | { readonly kind: "starred" };

interface SidebarProps {
  readonly lists: readonly TaskListEntity[];
  readonly tasks: readonly TaskEntity[];
  readonly activeView: SidebarActiveView;
  readonly isOpen: boolean;
  readonly onSelectView: (view: SidebarActiveView) => void;
  readonly onCreateList: (title: string) => void;
  readonly onRenameList: (listId: string, title: string) => void;
  readonly onDeleteList: (listId: string) => void;
  readonly onCloseMobile: () => void;
  /** True when another modal overlay (settings or overlay assistant) covers the sidebar. */
  readonly isOverlayInert?: boolean;
  /** Element (the menu button) that receives focus when Escape closes the drawer. */
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  /** Element (`#main-content`) that receives focus when selecting a view on mobile. */
  readonly mainContentRef?: RefObject<HTMLElement | null>;
  /** When true, the parent restores focus after React removes `inert` from background regions. */
  readonly deferFocusReturn?: boolean;
}

export function Sidebar({
  lists,
  tasks,
  activeView,
  isOpen,
  onSelectView,
  onCreateList,
  onRenameList,
  onDeleteList,
  onCloseMobile,
  isOverlayInert = false,
  returnFocusRef,
  mainContentRef,
  deferFocusReturn = false,
}: SidebarProps): ReactElement {
  const isMobile = useMediaQuery(MOBILE_DRAWER_MEDIA_QUERY);
  const isDrawerOpen = isMobile && isOpen;
  const isDesktopCollapsed = !isMobile && !isOpen;
  const asideRef = useRef<HTMLElement>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const listButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const shouldRefocusCreateRef = useRef(false);
  const pendingRenameFocusListIdRef = useRef<string | null>(null);
  const [isCreatingList, setIsCreatingList] = useState(false);
  const [newListTitle, setNewListTitle] = useState("");
  const createInputRef = useRef<HTMLInputElement>(null);

  const [renamingListId, setRenamingListId] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isCreatingList) {
      createInputRef.current?.focus();
    } else if (shouldRefocusCreateRef.current) {
      shouldRefocusCreateRef.current = false;
      createTriggerRef.current?.focus();
    }
  }, [isCreatingList]);

  useEffect(() => {
    if (renamingListId !== null) {
      renameInputRef.current?.focus();
    } else if (pendingRenameFocusListIdRef.current !== null) {
      const targetListId = pendingRenameFocusListIdRef.current;
      pendingRenameFocusListIdRef.current = null;
      listButtonRefs.current.get(targetListId)?.focus();
    }
  }, [renamingListId]);

  // Drawer (mobile): move focus inside when it opens.
  useEffect(() => {
    if (isDrawerOpen) {
      asideRef.current?.querySelector<HTMLElement>("button, input")?.focus();
    }
  }, [isDrawerOpen]);

  // Drawer (mobile): Escape closes it (preventing double-close) and Tab is trapped inside.
  useEffect(() => {
    if (!isDrawerOpen) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onCloseMobile();
        if (!deferFocusReturn) {
          returnFocusRef?.current?.focus();
        }
        return;
      }

      if (event.key === "Tab" && asideRef.current) {
        trapFocusTabKey(event, asideRef.current);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [deferFocusReturn, isDrawerOpen, onCloseMobile, returnFocusRef]);

  const { starred: starredCount, activeByListId } = useMemo(
    () => selectSidebarCounts(tasks),
    [tasks],
  );
  const canDeleteList = lists.length > 1;

  const handleSelectView = (view: SidebarActiveView) => {
    onSelectView(view);
    if (isMobile && !deferFocusReturn) {
      onCloseMobile();
      mainContentRef?.current?.focus();
    }
  };

  const closeCreateList = () => {
    shouldRefocusCreateRef.current = true;
    setNewListTitle("");
    setIsCreatingList(false);
  };

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newListTitle.trim();
    if (!trimmed) {
      return;
    }
    onCreateList(trimmed);
    closeCreateList();
  };

  const handleCreateKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeCreateList();
    }
  };

  const startRenaming = (list: TaskListEntity) => {
    setRenamingListId(list.id);
    setRenameTitle(list.title);
  };

  const cancelRenaming = () => {
    if (renamingListId !== null) {
      pendingRenameFocusListIdRef.current = renamingListId;
    }
    setRenamingListId(null);
    setRenameTitle("");
  };

  const commitRename = (event: FormEvent) => {
    event.preventDefault();
    if (renamingListId === null) {
      return;
    }
    const trimmed = renameTitle.trim();
    if (trimmed) {
      onRenameList(renamingListId, trimmed);
    }
    cancelRenaming();
  };

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelRenaming();
    }
  };

  const closeDrawerAndReturnFocus = () => {
    onCloseMobile();
    if (!deferFocusReturn) {
      returnFocusRef?.current?.focus();
    }
  };

  const isSidebarInert = isDrawerOpen ? false : isOverlayInert || !isOpen;

  return (
    <>
      {isDrawerOpen ? (
        <div
          className="sidebar-scrim open"
          role="presentation"
          aria-hidden="true"
          onClick={closeDrawerAndReturnFocus}
        />
      ) : null}

      {/* Closed mobile drawers and collapsed desktop sidebars stay inert so their
          controls are removed from the tab order and the accessibility tree. */}
      <aside
        ref={asideRef}
        id="app-sidebar"
        className={`app-sidebar ${isOpen ? "open" : isDesktopCollapsed ? "collapsed" : ""}`}
        role={isDrawerOpen ? "dialog" : undefined}
        aria-modal={isDrawerOpen ? "true" : undefined}
        aria-label={isDrawerOpen ? "Task lists navigation" : "Task lists sidebar"}
        inert={isSidebarInert}
      >
        {isDrawerOpen ? (
          <div className="sidebar-mobile-header">
            <span className="sidebar-mobile-title">Lists</span>
            <button
              type="button"
              className="icon-button icon-button-sm"
              onClick={closeDrawerAndReturnFocus}
              aria-label="Close navigation drawer"
            >
              <CloseIcon size={18} />
            </button>
          </div>
        ) : null}

        <nav className="sidebar-nav" aria-label="Task lists">
          <button
            type="button"
            className={`sidebar-nav-item ${activeView.kind === "starred" ? "active" : ""}`}
            aria-current={activeView.kind === "starred" ? "page" : undefined}
            onClick={() => handleSelectView({ kind: "starred" })}
          >
            <StarIcon filled={activeView.kind === "starred"} />
            <span className="sidebar-item-label">Starred</span>
            <span className="sidebar-count">{starredCount}</span>
          </button>

          <div className="sidebar-section-header">
            <span>Lists</span>
          </div>

          {lists.map((list) => {
            const isSelected = activeView.kind === "list" && activeView.listId === list.id;
            const activeCount = activeByListId.get(list.id) ?? 0;

            if (renamingListId === list.id) {
              return (
                <form
                  key={list.id}
                  onSubmit={commitRename}
                  className="sidebar-inline-form"
                  aria-label={`Rename list "${list.title}"`}
                >
                  <input
                    ref={renameInputRef}
                    name="renameListTitle"
                    type="text"
                    autoComplete="off"
                    className="sidebar-inline-input"
                    value={renameTitle}
                    maxLength={MAX_LIST_TITLE_LENGTH}
                    onChange={(event) => setRenameTitle(event.target.value)}
                    onKeyDown={handleRenameKeyDown}
                    aria-label="List name"
                  />
                  <div className="sidebar-inline-actions">
                    <button type="button" className="btn-text" onClick={cancelRenaming}>
                      Cancel
                    </button>
                    <button type="submit" className="btn-primary">
                      Save
                    </button>
                  </div>
                </form>
              );
            }

            return (
              <div key={list.id} className="sidebar-list-row">
                <button
                  ref={(node) => {
                    if (node) {
                      listButtonRefs.current.set(list.id, node);
                    } else {
                      listButtonRefs.current.delete(list.id);
                    }
                  }}
                  type="button"
                  className={`sidebar-nav-item ${isSelected ? "active" : ""}`}
                  aria-current={isSelected ? "page" : undefined}
                  onClick={() => handleSelectView({ kind: "list", listId: list.id })}
                >
                  <ListIcon />
                  <span className="sidebar-item-label">{list.title}</span>
                  <span className="sidebar-count">{activeCount}</span>
                </button>

                <div className="sidebar-list-actions">
                  <button
                    type="button"
                    className="icon-button icon-button-sm"
                    onClick={() => startRenaming(list)}
                    aria-label={`Rename list "${list.title}"`}
                    title="Rename list"
                  >
                    <EditIcon />
                  </button>
                  <button
                    type="button"
                    className="icon-button icon-button-sm"
                    onClick={() => onDeleteList(list.id)}
                    disabled={!canDeleteList}
                    aria-label={`Delete list "${list.title}"`}
                    title={canDeleteList ? "Delete list" : "At least one list is required"}
                  >
                    <TrashIcon />
                  </button>
                </div>
              </div>
            );
          })}

          {isCreatingList ? (
            <form
              onSubmit={handleCreateSubmit}
              className="sidebar-inline-form"
              aria-label="Create new list"
            >
              <input
                ref={createInputRef}
                name="newListTitle"
                type="text"
                autoComplete="off"
                className="sidebar-inline-input"
                placeholder="Enter list name…"
                value={newListTitle}
                maxLength={MAX_LIST_TITLE_LENGTH}
                onChange={(event) => setNewListTitle(event.target.value)}
                onKeyDown={handleCreateKeyDown}
                aria-label="New list name"
              />
              <div className="sidebar-inline-actions">
                <button type="button" className="btn-text" onClick={closeCreateList}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary">
                  Create
                </button>
              </div>
            </form>
          ) : (
            <button
              ref={createTriggerRef}
              type="button"
              className="btn-text sidebar-create-trigger"
              onClick={() => setIsCreatingList(true)}
            >
              <PlusIcon />
              <span>Create new list</span>
            </button>
          )}
        </nav>
      </aside>
    </>
  );
}
