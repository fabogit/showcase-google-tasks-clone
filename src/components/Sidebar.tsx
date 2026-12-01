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
import { EditIcon, ListIcon, PlusIcon, StarIcon, TrashIcon } from "./Icons";

export type SidebarActiveView =
  | { readonly kind: "list"; readonly listId: string }
  | { readonly kind: "starred" };

/** Must match the `@media (max-width: 840px)` drawer breakpoint in App.css. */
const MOBILE_DRAWER_MEDIA_QUERY = "(max-width: 840px)";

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
  /** Element (the menu button) that receives focus when Escape closes the drawer. */
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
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
  returnFocusRef,
}: SidebarProps): ReactElement {
  const isMobile = useMediaQuery(MOBILE_DRAWER_MEDIA_QUERY);
  const isDrawerOpen = isMobile && isOpen;
  const asideRef = useRef<HTMLElement>(null);
  const [isCreatingList, setIsCreatingList] = useState(false);
  const [newListTitle, setNewListTitle] = useState("");
  const createInputRef = useRef<HTMLInputElement>(null);

  const [renamingListId, setRenamingListId] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isCreatingList) {
      createInputRef.current?.focus();
    }
  }, [isCreatingList]);

  useEffect(() => {
    if (renamingListId !== null) {
      renameInputRef.current?.focus();
    }
  }, [renamingListId]);

  // Drawer (mobile): move focus inside when it opens.
  useEffect(() => {
    if (isDrawerOpen) {
      asideRef.current?.querySelector<HTMLElement>("button, input")?.focus();
    }
  }, [isDrawerOpen]);

  // Drawer (mobile): Escape closes it and hands focus back to the menu button.
  useEffect(() => {
    if (!isDrawerOpen) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        onCloseMobile();
        returnFocusRef?.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isDrawerOpen, onCloseMobile, returnFocusRef]);

  const { starred: starredCount, activeByListId } = useMemo(
    () => selectSidebarCounts(tasks),
    [tasks],
  );
  const canDeleteList = lists.length > 1;

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newListTitle.trim();
    if (!trimmed) {
      return;
    }
    onCreateList(trimmed);
    setNewListTitle("");
    setIsCreatingList(false);
  };

  const handleCreateKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setNewListTitle("");
      setIsCreatingList(false);
    }
  };

  const startRenaming = (list: TaskListEntity) => {
    setRenamingListId(list.id);
    setRenameTitle(list.title);
  };

  const cancelRenaming = () => {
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

  return (
    <>
      {isOpen ? (
        <button
          type="button"
          className="sidebar-scrim open"
          onClick={onCloseMobile}
          aria-label="Close navigation drawer"
        />
      ) : null}

      {/* A closed mobile drawer is only translated off-screen: `inert` removes its
          controls from the tab order and the accessibility tree. */}
      <aside
        ref={asideRef}
        className={`app-sidebar ${isOpen ? "open" : ""}`}
        inert={isMobile && !isOpen}
      >
        <nav className="sidebar-nav" aria-label="Task lists">
          <button
            type="button"
            className={`sidebar-nav-item ${activeView.kind === "starred" ? "active" : ""}`}
            aria-current={activeView.kind === "starred" ? "page" : undefined}
            onClick={() => {
              onSelectView({ kind: "starred" });
              onCloseMobile();
            }}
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
                    type="text"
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
                  type="button"
                  className={`sidebar-nav-item ${isSelected ? "active" : ""}`}
                  aria-current={isSelected ? "page" : undefined}
                  onClick={() => {
                    onSelectView({ kind: "list", listId: list.id });
                    onCloseMobile();
                  }}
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
              aria-label="Create new list form"
            >
              <input
                ref={createInputRef}
                type="text"
                className="sidebar-inline-input"
                placeholder="Enter list name..."
                value={newListTitle}
                maxLength={MAX_LIST_TITLE_LENGTH}
                onChange={(event) => setNewListTitle(event.target.value)}
                onKeyDown={handleCreateKeyDown}
                aria-label="New list name"
              />
              <div className="sidebar-inline-actions">
                <button
                  type="button"
                  className="btn-text"
                  onClick={() => {
                    setNewListTitle("");
                    setIsCreatingList(false);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary">
                  Create
                </button>
              </div>
            </form>
          ) : (
            <button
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
