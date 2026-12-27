import {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import type { ChangePlan } from "./ai/changePlan";
import type { KeyStore } from "./ai/keyStore";
import type { AgentStep, AgentTransport } from "./ai/transport";
import AddTaskForm from "./components/AddTaskForm";
import type { ApplyChangePlanResult, AssistantChatMessage } from "./components/AssistantDrawer";
import { CompletedSection } from "./components/CompletedSection";
import { Header } from "./components/Header";
import { CloseIcon, SortIcon } from "./components/Icons";
import { Sidebar, type SidebarActiveView } from "./components/Sidebar";
import { StorageBanner } from "./components/StorageBanner";
import type { DraftFlusherHandle, TaskUpdatePatch } from "./components/TaskItem";
import TaskList from "./components/TaskList";
import { TaskTreeList } from "./components/TaskTreeList";
import { UndoSnackbar } from "./components/UndoSnackbar";
import { isSortMode } from "./domain/schema";
import { selectGlobalSearchTasks, selectStarredTasks } from "./domain/selectors";
import { createStableListGroupsSelector } from "./domain/stableListGroups";
import type { SortMode, WorkspaceSnapshotV2 } from "./domain/types";
import {
  applyBatchActions,
  createInitialWorkspaceState,
  workspaceReducer,
  type BatchableWorkspaceAction,
} from "./domain/workspaceReducer";
import { useAiSettings } from "./hooks/useAiSettings";
import { useKeyStore } from "./hooks/useKeyStore";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { usePruningPolicy } from "./hooks/usePruningPolicy";
import { useTheme } from "./hooks/useTheme";
import { useWorkspace } from "./hooks/useWorkspace";
import { deleteAllBackups } from "./storage/storageMaintenance";
import type { TaskRepository } from "./storage/TaskRepository";
import { ASSISTANT_OVERLAY_MEDIA_QUERY, MOBILE_DRAWER_MEDIA_QUERY } from "./utils/breakpoints";
import { createId } from "./utils/id";
import "./App.css";

const LazyAssistantDrawer = lazy(() => import("./components/AssistantDrawer"));
const LazySettingsModal = lazy(() => import("./components/SettingsModal"));

export type ActiveView = SidebarActiveView;

interface AppProps {
  readonly repository?: TaskRepository;
  readonly aiTransport?: AgentTransport;
  readonly aiKeyStore?: KeyStore;
}

export interface SettingsLoadingFallbackProps {
  readonly onClose: () => void;
  readonly returnFocusRef: RefObject<HTMLElement | null>;
  readonly deferFocusReturn?: boolean;
}

/**
 * Accessible Suspense fallback shown while the lazy `SettingsModal` chunk loads.
 * Focuses the dialog immediately and handles Escape / Close without leaving focus behind the backdrop.
 */
export function SettingsLoadingFallback({
  onClose,
  returnFocusRef,
  deferFocusReturn = false,
}: SettingsLoadingFallbackProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);

  const handleClose = useCallback(() => {
    onClose();
    if (!deferFocusReturn) {
      returnFocusRef.current?.focus();
    }
  }, [deferFocusReturn, onClose, returnFocusRef]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        handleClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleClose]);

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
    >
      <dialog
        ref={dialogRef}
        open
        className="settings-modal-dialog"
        aria-modal="true"
        aria-labelledby="settings-loading-title"
        tabIndex={-1}
      >
        <div className="settings-modal-header">
          <h2 id="settings-loading-title">Settings</h2>
          <button
            type="button"
            className="icon-button icon-button-sm"
            onClick={handleClose}
            aria-label="Close settings"
          >
            <CloseIcon size={18} />
          </button>
        </div>
        <div className="settings-modal-body">
          <p className="settings-section-note">Loading settings…</p>
        </div>
      </dialog>
    </div>
  );
}

/**
 * Runs a guarded reset transaction outside `App` so React Compiler does not see `try`/`finally`
 * without `catch` inside the component.
 */
async function runGuardedReset(
  inFlightRef: { current: boolean },
  resetWorkspace: () => Promise<boolean>,
): Promise<boolean> {
  inFlightRef.current = true;
  try {
    return await resetWorkspace();
  } finally {
    inFlightRef.current = false;
  }
}

function App({ repository, aiTransport, aiKeyStore }: AppProps): ReactElement {
  const [themePreference, setThemePreference, resetThemePreference] = useTheme();
  const [pruningPolicy, setPruningPolicy, resetPruningPolicy] = usePruningPolicy();
  const [aiSettings, updateAiSettings, resetAiSettings] = useAiSettings();
  const [assistantSessionEpoch, setAssistantSessionEpoch] = useState(0);
  const invalidateAssistantSession = useCallback(() => {
    setAssistantSessionEpoch((epoch) => epoch + 1);
  }, []);
  const {
    keyStore,
    keyStoreState,
    syncKeyStoreState: handleKeyStoreStateSync,
    resetKeyStore,
  } = useKeyStore({
    aiKeyStore,
    initialSettings: aiSettings,
    onSessionInvalidated: invalidateAssistantSession,
  });
  const {
    state,
    dispatch,
    isHydrating,
    storageWarning,
    persistence,
    persistVersion,
    recoverableDraft,
    dismissStorageWarning,
    resetWorkspace,
    rejectEditOfRemotelyDeletedTask,
  } = useWorkspace(repository);

  const isMobile = useMediaQuery(MOBILE_DRAWER_MEDIA_QUERY);
  const isAssistantOverlay = useMediaQuery(ASSISTANT_OVERLAY_MEDIA_QUERY);
  const [selectedView, setSelectedView] = useState<ActiveView | null>(null);
  // Last list the user opened: where tasks created from the Starred view are filed.
  const [lastVisitedListId, setLastVisitedListId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [isDesktopSidebarOpen, setIsDesktopSidebarOpen] = useState(true);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [wasMobile, setWasMobile] = useState(isMobile);
  if (wasMobile !== isMobile) {
    setWasMobile(isMobile);
    if (wasMobile && !isMobile && isMobileSidebarOpen) {
      setIsMobileSidebarOpen(false);
    }
  }
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<"ai" | null>(null);
  const [isAssistantOpen, setIsAssistantOpen] = useState(false);
  const [assistantMessages, setAssistantMessages] = useState<readonly AssistantChatMessage[]>([]);
  const [assistantHistory, setAssistantHistory] = useState<readonly AgentStep[]>([]);
  const [stagedPlan, setStagedPlan] = useState<ChangePlan | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const assistantButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const mainContentRef = useRef<HTMLElement>(null);
  const assistantSettingsReturnFocusRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<RefObject<HTMLElement | null> | null>(null);
  const isDraggingTaskRef = useRef(false);
  const isResettingRef = useRef(false);
  const isAssistantOpenRef = useRef(isAssistantOpen);
  const isMobileRef = useRef(isMobile);
  const isMobileSidebarOpenRef = useRef(isMobileSidebarOpen);
  const settingsInitialSectionRef = useRef(settingsInitialSection);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const activeDraftFlusherRef = useRef<DraftFlusherHandle | null>(null);

  const isSidebarOpen = isMobile ? isMobileSidebarOpen : isDesktopSidebarOpen;
  const isMobileSidebarModal = isMobile && isMobileSidebarOpen;
  const isAssistantModal = isAssistantOverlay && isAssistantOpen;

  useLayoutEffect(() => {
    isAssistantOpenRef.current = isAssistantOpen;
    isMobileRef.current = isMobile;
    isMobileSidebarOpenRef.current = isMobileSidebarOpen;
    settingsInitialSectionRef.current = settingsInitialSection;
  }, [isAssistantOpen, isMobile, isMobileSidebarOpen, settingsInitialSection]);

  // HTML Living Standard: `.focus()` on an element inside an `inert` subtree is a silent no-op.
  // Flush overlay return-focus only after React commits the removal of `inert`.
  useEffect(() => {
    const targetRef = pendingFocusRef.current;
    if (!targetRef) {
      return;
    }
    const target = targetRef.current;
    if (!target || !target.isConnected) {
      pendingFocusRef.current = null;
      return;
    }
    if (target.closest("[inert]") === null) {
      pendingFocusRef.current = null;
      target.focus();
    }
  }, [isSettingsOpen, isMobileSidebarModal, isAssistantModal, isMobile, isAssistantOpen]);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (isSettingsOpen) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "j"
      ) {
        event.preventDefault();
        if (isAssistantOpenRef.current) {
          pendingFocusRef.current = assistantButtonRef;
          isAssistantOpenRef.current = false;
          setIsAssistantOpen(false);
        } else {
          pendingFocusRef.current = null;
          isAssistantOpenRef.current = true;
          setIsAssistantOpen(true);
          if (isMobileRef.current) {
            isMobileSidebarOpenRef.current = false;
            setIsMobileSidebarOpen(false);
          }
        }
      }
    };
    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [isSettingsOpen]);

  const handleRegisterDraftFlusher = useCallback((handle: DraftFlusherHandle) => {
    activeDraftFlusherRef.current = handle;
    return () => {
      if (activeDraftFlusherRef.current === handle) {
        activeDraftFlusherRef.current = null;
      }
    };
  }, []);

  const flushActiveEditorDraft = (now?: number) => {
    activeDraftFlusherRef.current?.flush(now);
  };

  const { lists, tasks } = state.snapshot;

  const activeView: ActiveView = useMemo(() => {
    if (selectedView?.kind === "starred") {
      return selectedView;
    }
    if (selectedView?.kind === "list" && lists.some((list) => list.id === selectedView.listId)) {
      return selectedView;
    }
    return { kind: "list", listId: lists[0].id };
  }, [lists, selectedView]);

  const activeList = useMemo(() => {
    if (activeView.kind !== "list") {
      return lists[0];
    }
    return lists.find((list) => list.id === activeView.listId) ?? lists[0];
  }, [activeView, lists]);

  const listTitleById = useMemo(() => new Map(lists.map((list) => [list.id, list.title])), [lists]);

  // The input stays bound to `searchQuery` (immediate); the results derive from the deferred value so
  // a keystroke's urgent render does not wait on filtering and re-rendering the result list. Only
  // effective together with the React Compiler, which lets the unchanged results subtree bail out.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const trimmedSearch = deferredSearchQuery.trim();
  const isSearching = trimmedSearch.length > 0;

  const globalSearchTasks = useMemo(
    () => (isSearching ? selectGlobalSearchTasks(tasks, trimmedSearch) : []),
    [isSearching, tasks, trimmedSearch],
  );

  const starredTasks = useMemo(
    () => (activeView.kind === "starred" ? selectStarredTasks(tasks) : []),
    [activeView.kind, tasks],
  );

  // Keeps the previous result so unchanged items keep their identity and memoized children skip.
  const [selectListGroups] = useState(createStableListGroupsSelector);
  const listGroups = useMemo(
    () => (!isSearching && activeView.kind === "list" ? selectListGroups(tasks, activeList) : null),
    [activeList, activeView.kind, isSearching, selectListGroups, tasks],
  );

  const handleSelectView = (view: ActiveView) => {
    setSelectedView(view);
    if (view.kind === "list") {
      setLastVisitedListId(view.listId);
    }
    setExpandedTaskId(null);
    if (isMobileRef.current) {
      pendingFocusRef.current = mainContentRef;
      isMobileSidebarOpenRef.current = false;
      setIsMobileSidebarOpen(false);
    }
  };

  const handleCreateList = (title: string) => {
    const id = createId();
    dispatch({ type: "ADD_LIST", id, title, now: Date.now() });
    setSelectedView({ kind: "list", listId: id });
    setLastVisitedListId(id);
    setExpandedTaskId(null);
  };

  const handleRenameList = (listId: string, title: string) => {
    dispatch({ type: "RENAME_LIST", listId, title, now: Date.now() });
  };

  const handleDeleteList = (listId: string) => {
    flushActiveEditorDraft();
    dispatch({
      type: "DELETE_LIST",
      listId,
      now: Date.now(),
      undoId: createId(),
    });
    setExpandedTaskId(null);
  };

  const handleAddTask = (title: string) => {
    dispatch({
      type: "ADD_TASK",
      id: createId(),
      listId: activeList.id,
      title,
      now: Date.now(),
    });
  };

  const handleAddStarredTask = (title: string) => {
    // Last visited list, falling back to the first one if it was deleted or never set.
    const targetList = lists.find((list) => list.id === lastVisitedListId) ?? lists[0];
    dispatch({
      type: "ADD_TASK",
      id: createId(),
      listId: targetList.id,
      title,
      isStarred: true,
      now: Date.now(),
    });
  };

  const handleToggleExpand = (taskId: string) => {
    setExpandedTaskId((prev) => (prev === taskId ? null : taskId));
  };

  const expandedTaskParentId = useMemo(
    () =>
      expandedTaskId === null
        ? null
        : (tasks.find((task) => task.id === expandedTaskId)?.parentId ?? null),
    [expandedTaskId, tasks],
  );

  const isExpandedTaskOrSubtaskOf = (parentOrSelfId: string): boolean =>
    expandedTaskId === parentOrSelfId || expandedTaskParentId === parentOrSelfId;

  const handleToggleComplete = (taskId: string) => {
    flushActiveEditorDraft();
    if (isExpandedTaskOrSubtaskOf(taskId)) {
      setExpandedTaskId(null);
    }
    dispatch({
      type: "TOGGLE_TASK_COMPLETED",
      taskId,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleToggleStarred = (taskId: string) => {
    dispatch({
      type: "TOGGLE_TASK_STARRED",
      taskId,
      now: Date.now(),
    });
  };

  const handleUpdateTask = (taskId: string, patch: TaskUpdatePatch, now?: number) => {
    // A task deleted in another tab wins over the open editor's draft: the draft is
    // reported (and kept copyable) instead of being dropped by the reducer in silence.
    if (rejectEditOfRemotelyDeletedTask(taskId, patch)) {
      return;
    }
    dispatch({
      type: "UPDATE_TASK",
      taskId,
      patch,
      now: now ?? Date.now(),
    });
  };

  const handleMoveTaskToList = (taskId: string, targetListId: string) => {
    flushActiveEditorDraft();
    if (isExpandedTaskOrSubtaskOf(taskId)) {
      setExpandedTaskId(null);
    }
    dispatch({
      type: "MOVE_TASK_TO_LIST",
      taskId,
      targetListId,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleDeleteTask = (taskId: string) => {
    flushActiveEditorDraft();
    if (isExpandedTaskOrSubtaskOf(taskId)) {
      setExpandedTaskId(null);
    }
    dispatch({
      type: "DELETE_TASK",
      taskId,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleClearCompleted = () => {
    flushActiveEditorDraft();
    dispatch({
      type: "CLEAR_COMPLETED_TASKS",
      listId: activeList.id,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleSetSortMode = (sortMode: SortMode) => {
    dispatch({
      type: "SET_LIST_SORT_MODE",
      listId: activeList.id,
      sortMode,
      now: Date.now(),
    });
  };

  const handleAddSubtask = (parentId: string, title: string) => {
    dispatch({
      type: "ADD_TASK",
      id: createId(),
      listId: activeList.id,
      parentId,
      title,
      now: Date.now(),
    });
  };

  const handleIndentTask = (taskId: string, targetParentId: string) => {
    flushActiveEditorDraft();
    dispatch({
      type: "INDENT_TASK",
      taskId,
      targetParentId,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleOutdentTask = (taskId: string) => {
    flushActiveEditorDraft();
    dispatch({
      type: "OUTDENT_TASK",
      taskId,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleReorderTasks = (parentId: string | null, orderedTaskIds: readonly string[]) => {
    flushActiveEditorDraft();
    dispatch({
      type: "REORDER_TASKS",
      listId: activeList.id,
      parentId,
      orderedTaskIds,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleUndo = useCallback(() => {
    setExpandedTaskId(null);
    dispatch({ type: "UNDO" });
  }, [dispatch]);

  const handleDismissUndo = useCallback(() => {
    dispatch({ type: "DISMISS_UNDO" });
  }, [dispatch]);

  const handleDraggingChange = useCallback((isDragging: boolean) => {
    isDraggingTaskRef.current = isDragging;
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (isMobileRef.current) {
      if (isMobileSidebarOpenRef.current) {
        pendingFocusRef.current = menuButtonRef;
        isMobileSidebarOpenRef.current = false;
        setIsMobileSidebarOpen(false);
      } else {
        pendingFocusRef.current = null;
        isMobileSidebarOpenRef.current = true;
        setIsMobileSidebarOpen(true);
        isAssistantOpenRef.current = false;
        setIsAssistantOpen(false);
      }
    } else {
      setIsDesktopSidebarOpen((prev) => !prev);
    }
  }, []);

  const handleCloseMobileSidebar = useCallback(() => {
    pendingFocusRef.current = menuButtonRef;
    isMobileSidebarOpenRef.current = false;
    setIsMobileSidebarOpen(false);
  }, []);

  const handleOpenSettings = () => {
    flushActiveEditorDraft();
    setExpandedTaskId(null);
    pendingFocusRef.current = null;
    isMobileSidebarOpenRef.current = false;
    setIsMobileSidebarOpen(false);
    setSettingsInitialSection(null);
    setIsSettingsOpen(true);
  };

  const handleOpenAiSettings = useCallback(() => {
    activeDraftFlusherRef.current?.flush();
    setExpandedTaskId(null);
    pendingFocusRef.current = null;
    isMobileSidebarOpenRef.current = false;
    setIsMobileSidebarOpen(false);
    setSettingsInitialSection("ai");
    setIsSettingsOpen(true);
  }, []);

  const handleCloseSettings = useCallback(() => {
    pendingFocusRef.current =
      settingsInitialSectionRef.current === "ai" && isAssistantOpenRef.current
        ? assistantSettingsReturnFocusRef
        : settingsButtonRef;
    setIsSettingsOpen(false);
    setSettingsInitialSection(null);
  }, []);

  const handleToggleAssistant = useCallback(() => {
    if (isAssistantOpenRef.current) {
      pendingFocusRef.current = assistantButtonRef;
      isAssistantOpenRef.current = false;
      setIsAssistantOpen(false);
    } else {
      pendingFocusRef.current = null;
      isAssistantOpenRef.current = true;
      setIsAssistantOpen(true);
      if (isMobileRef.current) {
        isMobileSidebarOpenRef.current = false;
        setIsMobileSidebarOpen(false);
      }
    }
  }, []);

  const handleCloseAssistant = useCallback(() => {
    pendingFocusRef.current = assistantButtonRef;
    isAssistantOpenRef.current = false;
    setIsAssistantOpen(false);
  }, []);

  const assistantApplyDisabledReason =
    persistence === "disabled"
      ? "Applying changes is disabled in read-only storage mode."
      : isHydrating
        ? "Applying changes is disabled while workspace data is still loading."
        : null;

  const handleApplyChangePlan = (
    actions: readonly BatchableWorkspaceAction[],
    summary: string,
  ): ApplyChangePlanResult => {
    if (isHydrating) {
      return { ok: false, reason: "Cannot apply changes while workspace data is still loading." };
    }
    if (persistence === "disabled") {
      return { ok: false, reason: "Cannot apply changes in read-only storage mode." };
    }
    if (isResettingRef.current) {
      return { ok: false, reason: "Cannot apply changes while a reset is in progress." };
    }
    if (actions.length === 0) {
      return { ok: false, reason: "Select at least one change to apply." };
    }
    const now = Date.now();
    const pendingDraft = activeDraftFlusherRef.current?.peekPatch() ?? null;
    const dryRunSnapshot =
      pendingDraft === null
        ? state.snapshot
        : workspaceReducer(createInitialWorkspaceState(state.snapshot), {
            type: "UPDATE_TASK",
            taskId: pendingDraft.taskId,
            patch: pendingDraft.patch,
            now,
          }).snapshot;
    const dryRun = applyBatchActions(dryRunSnapshot, actions, now);
    if (!dryRun.ok) {
      return { ok: false, reason: dryRun.reason };
    }
    if (dryRun.appliedCount === 0) {
      return { ok: false, reason: "Selected changes produced no effective workspace updates." };
    }
    flushActiveEditorDraft(now);
    setExpandedTaskId(null);
    dispatch({
      type: "APPLY_BATCH_ACTIONS",
      actions,
      now,
      undoId: createId(),
      undoLabel: summary,
    });
    return { ok: true, appliedCount: dryRun.appliedCount };
  };

  const handleImportWorkspace = (snapshot: WorkspaceSnapshotV2) => {
    if (isHydrating || persistence === "disabled" || isResettingRef.current) {
      return;
    }
    flushActiveEditorDraft();
    setExpandedTaskId(null);
    setSearchQuery("");
    setSelectedView(null);
    setLastVisitedListId(null);
    dispatch({
      type: "REPLACE_WORKSPACE",
      snapshot,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handlePruneCompleted = (taskIds: readonly string[]) => {
    if (
      isHydrating ||
      persistence === "disabled" ||
      isResettingRef.current ||
      taskIds.length === 0
    ) {
      return;
    }
    flushActiveEditorDraft();
    setExpandedTaskId(null);
    dispatch({
      type: "PRUNE_COMPLETED_TASKS",
      taskIds,
      now: Date.now(),
      undoId: createId(),
    });
  };

  const handleResetAllData = async (): Promise<boolean> => {
    if (isHydrating || persistence === "disabled" || isResettingRef.current) {
      return false;
    }
    const didReset = await runGuardedReset(isResettingRef, resetWorkspace);
    if (didReset) {
      deleteAllBackups();
      resetThemePreference();
      resetPruningPolicy();
      resetAiSettings();
      resetKeyStore();
      setAssistantSessionEpoch((epoch) => epoch + 1);
      setIsAssistantOpen(false);
      setAssistantMessages([]);
      setAssistantHistory([]);
      setStagedPlan(null);
      setExpandedTaskId(null);
      setSelectedView(null);
      setLastVisitedListId(null);
      setSearchQuery("");
    }
    return didReset;
  };

  const renderMainContent = (): ReactElement => {
    if (isHydrating) {
      return <p className="empty-state">Loading tasks…</p>;
    }

    if (isSearching) {
      return (
        <>
          <div className="tasks-card-header">
            <h2>Search results</h2>
            <span className="tasks-card-subtitle" aria-live="polite" aria-atomic="true">
              {globalSearchTasks.length} match
              {globalSearchTasks.length === 1 ? "" : "es"}
            </span>
          </div>
          {globalSearchTasks.length === 0 ? (
            <p className="empty-state">No matching tasks found.</p>
          ) : (
            <TaskList
              tasks={globalSearchTasks}
              lists={lists}
              listTitleById={listTitleById}
              expandedTaskId={expandedTaskId}
              onToggleExpand={handleToggleExpand}
              onToggleComplete={handleToggleComplete}
              onToggleStarred={handleToggleStarred}
              onUpdateTask={handleUpdateTask}
              onMoveTaskToList={handleMoveTaskToList}
              onDeleteTask={handleDeleteTask}
              onRegisterDraftFlusher={handleRegisterDraftFlusher}
            />
          )}
        </>
      );
    }

    if (activeView.kind === "starred" || listGroups === null) {
      return (
        <>
          <div className="tasks-card-header">
            <h2>Starred</h2>
            <span className="tasks-card-subtitle">{starredTasks.length} active</span>
          </div>

          <AddTaskForm onAddTask={handleAddStarredTask} placeholder="Add a starred task…" />

          {starredTasks.length === 0 ? (
            <p className="empty-state">No starred tasks yet.</p>
          ) : (
            <TaskList
              tasks={starredTasks}
              lists={lists}
              listTitleById={listTitleById}
              expandedTaskId={expandedTaskId}
              onToggleExpand={handleToggleExpand}
              onToggleComplete={handleToggleComplete}
              onToggleStarred={handleToggleStarred}
              onUpdateTask={handleUpdateTask}
              onMoveTaskToList={handleMoveTaskToList}
              onDeleteTask={handleDeleteTask}
              onRegisterDraftFlusher={handleRegisterDraftFlusher}
            />
          )}
        </>
      );
    }

    return (
      <>
        <div className="tasks-card-header">
          <div className="tasks-card-header-meta">
            <h2>{activeList.title}</h2>
            <span className="tasks-card-subtitle">{listGroups.activeCount} active</span>
          </div>

          <div className="sort-control">
            <SortIcon />
            <label htmlFor="list-sort-select">Sort by</label>
            <select
              id="list-sort-select"
              value={activeList.sortMode}
              onChange={(event) => {
                const value = event.target.value;
                if (isSortMode(value)) {
                  handleSetSortMode(value);
                }
              }}
            >
              <option value="manual">My order</option>
              <option value="dueDate">Date</option>
              <option value="title">Title</option>
            </select>
          </div>
        </div>

        <AddTaskForm onAddTask={handleAddTask} />

        {listGroups.activeItems.length === 0 && listGroups.completedCount === 0 ? (
          <p className="empty-state">No tasks yet. Add one!</p>
        ) : listGroups.activeItems.length === 0 ? (
          <p className="empty-state">All tasks completed!</p>
        ) : (
          <TaskTreeList
            items={listGroups.activeItems}
            lists={lists}
            expandedTaskId={expandedTaskId}
            onToggleExpand={handleToggleExpand}
            onToggleComplete={handleToggleComplete}
            onToggleStarred={handleToggleStarred}
            onUpdateTask={handleUpdateTask}
            onMoveTaskToList={handleMoveTaskToList}
            onDeleteTask={handleDeleteTask}
            onAddSubtask={handleAddSubtask}
            onIndentTask={handleIndentTask}
            onOutdentTask={handleOutdentTask}
            onReorderTasks={handleReorderTasks}
            isManualSort={activeList.sortMode === "manual"}
            onDraggingChange={handleDraggingChange}
            onRegisterDraftFlusher={handleRegisterDraftFlusher}
          />
        )}

        {listGroups.completedCount > 0 ? (
          <CompletedSection
            completedItems={listGroups.completedItems}
            completedCount={listGroups.completedCount}
            onToggleComplete={handleToggleComplete}
            onDeleteTask={handleDeleteTask}
            onClearCompleted={handleClearCompleted}
          />
        ) : null}
      </>
    );
  };

  const headerInert = isSettingsOpen || isMobileSidebarModal || isAssistantModal;
  const workspaceBodyInert = isSettingsOpen;
  const mainInert = isMobileSidebarModal || isAssistantModal;
  const snackbarInert = isSettingsOpen || isMobileSidebarModal || isAssistantModal;
  const settingsReturnFocusRef =
    settingsInitialSection === "ai" && isAssistantOpen
      ? assistantSettingsReturnFocusRef
      : settingsButtonRef;

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link" inert={headerInert}>
        Skip to main content
      </a>

      <Header
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={handleToggleSidebar}
        menuButtonRef={menuButtonRef}
        isAssistantOpen={isAssistantOpen}
        onToggleAssistant={handleToggleAssistant}
        assistantButtonRef={assistantButtonRef}
        onOpenSettings={handleOpenSettings}
        settingsButtonRef={settingsButtonRef}
        inert={headerInert}
      />

      <div className="workspace-body" inert={workspaceBodyInert}>
        <Sidebar
          lists={lists}
          tasks={tasks}
          activeView={activeView}
          isOpen={isSidebarOpen}
          onSelectView={handleSelectView}
          onCreateList={handleCreateList}
          onRenameList={handleRenameList}
          onDeleteList={handleDeleteList}
          onCloseMobile={handleCloseMobileSidebar}
          isOverlayInert={isAssistantModal}
          returnFocusRef={menuButtonRef}
          mainContentRef={mainContentRef}
          deferFocusReturn
        />

        <main
          ref={mainContentRef}
          id="main-content"
          tabIndex={-1}
          className="app-main"
          inert={mainInert}
        >
          {storageWarning ? (
            <StorageBanner
              message={storageWarning}
              persistence={persistence}
              recoverableDraft={recoverableDraft}
              onDismiss={dismissStorageWarning}
            />
          ) : null}

          <section className="tasks-card" aria-label="Tasks workspace">
            {renderMainContent()}
          </section>
        </main>

        {isAssistantOpen ? (
          <Suspense
            fallback={
              <dialog
                id="assistant-drawer"
                open
                className="assistant-drawer assistant-drawer--loading"
                aria-label="AI Assistant"
                aria-modal={isAssistantOverlay ? "true" : undefined}
              >
                <p className="assistant-empty">Loading assistant…</p>
              </dialog>
            }
          >
            <LazyAssistantDrawer
              workspaceSnapshot={state.snapshot}
              aiSettings={aiSettings}
              keyStore={keyStore}
              keyStoreState={keyStoreState}
              onKeyStoreStateSync={handleKeyStoreStateSync}
              transport={aiTransport}
              messages={assistantMessages}
              onMessagesChange={setAssistantMessages}
              history={assistantHistory}
              onHistoryChange={setAssistantHistory}
              stagedPlan={stagedPlan}
              onStagedPlanChange={setStagedPlan}
              onApplyChangePlan={handleApplyChangePlan}
              applyDisabledReason={assistantApplyDisabledReason}
              onOpenAiSettings={handleOpenAiSettings}
              onClose={handleCloseAssistant}
              returnFocusRef={assistantButtonRef}
              settingsReturnFocusRef={assistantSettingsReturnFocusRef}
              deferFocusReturn
              isDraggingTaskRef={isDraggingTaskRef}
              isSettingsOpen={isSettingsOpen}
              sessionEpoch={assistantSessionEpoch}
            />
          </Suspense>
        ) : null}
      </div>

      <UndoSnackbar
        undoEntry={state.undoEntry}
        onUndo={handleUndo}
        onDismiss={handleDismissUndo}
        inert={snackbarInert}
      />

      {isSettingsOpen ? (
        <Suspense
          fallback={
            <SettingsLoadingFallback
              onClose={handleCloseSettings}
              returnFocusRef={settingsReturnFocusRef}
              deferFocusReturn
            />
          }
        >
          <LazySettingsModal
            themePreference={themePreference}
            onThemePreferenceChange={setThemePreference}
            workspaceSnapshot={state.snapshot}
            persistVersion={persistVersion}
            onImportWorkspace={handleImportWorkspace}
            pruningPolicy={pruningPolicy}
            onPruningPolicyChange={setPruningPolicy}
            onPruneCompleted={handlePruneCompleted}
            persistence={persistence}
            isHydrating={isHydrating}
            onResetAllData={handleResetAllData}
            onClose={handleCloseSettings}
            returnFocusRef={settingsReturnFocusRef}
            deferFocusReturn
            aiSettings={aiSettings}
            onUpdateAiSettings={updateAiSettings}
            keyStore={keyStore}
            keyStoreState={keyStoreState}
            onKeyStoreChange={handleKeyStoreStateSync}
            initialFocusSection={settingsInitialSection ?? undefined}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export default App;
