import {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type { ChangePlan } from "./ai/changePlan";
import {
  DEFAULT_KEY_STORAGE_MODE,
  DEFAULT_LOCAL_KEY_TTL,
  createKeyStore,
  type KeyStore,
  type KeyStoreState,
} from "./ai/keyStore";
import type { AgentStep, AgentTransport } from "./ai/transport";
import AddTaskForm from "./components/AddTaskForm";
import type { ApplyChangePlanResult, AssistantChatMessage } from "./components/AssistantDrawer";
import { CompletedSection } from "./components/CompletedSection";
import { Header } from "./components/Header";
import { SortIcon } from "./components/Icons";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar, type SidebarActiveView } from "./components/Sidebar";
import { StorageBanner } from "./components/StorageBanner";
import type { TaskUpdatePatch } from "./components/TaskItem";
import TaskList from "./components/TaskList";
import { TaskTreeList } from "./components/TaskTreeList";
import { UndoSnackbar } from "./components/UndoSnackbar";
import { isSortMode } from "./domain/schema";
import { selectGlobalSearchResults, selectStarredTasks } from "./domain/selectors";
import { createStableListGroupsSelector } from "./domain/stableListGroups";
import type { SortMode, WorkspaceSnapshotV2 } from "./domain/types";
import { applyBatchActions, type BatchableWorkspaceAction } from "./domain/workspaceReducer";
import { readStoredAiSettings, useAiSettings } from "./hooks/useAiSettings";
import { usePruningPolicy } from "./hooks/usePruningPolicy";
import { useTheme } from "./hooks/useTheme";
import { useWorkspace } from "./hooks/useWorkspace";
import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
  AI_SETTINGS_STORAGE_KEY,
} from "./storage/storageKeys";
import { deleteAllBackups } from "./storage/storageMaintenance";
import type { TaskRepository } from "./storage/TaskRepository";
import { createId } from "./utils/id";
import "./App.css";

const LazyAssistantDrawer = lazy(() => import("./components/AssistantDrawer"));

export type ActiveView = SidebarActiveView;

interface AppProps {
  readonly repository?: TaskRepository;
  readonly aiTransport?: AgentTransport;
  readonly aiKeyStore?: KeyStore;
}

function safeWipeSessionApiKey(): void {
  try {
    window.sessionStorage.removeItem(AI_API_KEY_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage SecurityError when sessionStorage is unavailable.
  }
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
  const [defaultKeyStore, setDefaultKeyStore] = useState<KeyStore>(() =>
    createKeyStore({
      initialMode: aiSettings.storageMode,
      initialTtl: aiSettings.localTtl,
    }),
  );
  const keyStore = aiKeyStore ?? defaultKeyStore;
  const [keyStoreState, setKeyStoreState] = useState<KeyStoreState>(() => keyStore.getState());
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

  const [selectedView, setSelectedView] = useState<ActiveView | null>(null);
  // Last list the user opened: where tasks created from the Starred view are filed.
  const [lastVisitedListId, setLastVisitedListId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<"ai" | null>(null);
  const [isAssistantOpen, setIsAssistantOpen] = useState(false);
  const [assistantSessionEpoch, setAssistantSessionEpoch] = useState(0);
  const [assistantMessages, setAssistantMessages] = useState<readonly AssistantChatMessage[]>([]);
  const [assistantHistory, setAssistantHistory] = useState<readonly AgentStep[]>([]);
  const [stagedPlan, setStagedPlan] = useState<ChangePlan | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const assistantButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const isResettingRef = useRef(false);
  const prevHasKeyRef = useRef<boolean>(keyStoreState.hasKey);
  const prevKeyVersionRef = useRef<number>(keyStore.getKeyVersion());
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const activeDraftFlusherRef = useRef<(() => void) | null>(null);

  const handleKeyStoreStateSync = useCallback(() => {
    const nextState = keyStore.getState();
    const nextKeyVersion = keyStore.getKeyVersion();
    if (
      prevHasKeyRef.current &&
      (!nextState.hasKey || nextKeyVersion !== prevKeyVersionRef.current)
    ) {
      setAssistantSessionEpoch((epoch) => epoch + 1);
    }
    prevHasKeyRef.current = nextState.hasKey;
    prevKeyVersionRef.current = nextKeyVersion;
    setKeyStoreState(nextState);
  }, [keyStore]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleKeyStorageChange = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== AI_API_KEY_LOCAL_STORAGE_KEY &&
        event.key !== AI_SETTINGS_STORAGE_KEY
      ) {
        return;
      }

      const isCrossTabReset =
        event.key === null || (event.key === AI_SETTINGS_STORAGE_KEY && event.newValue === null);

      if (isCrossTabReset) {
        safeWipeSessionApiKey();
        if (aiKeyStore === undefined) {
          const nextSettings = readStoredAiSettings();
          const nextStore = createKeyStore({
            initialMode: nextSettings.storageMode,
            initialTtl: nextSettings.localTtl,
          });
          const nextState = nextStore.getState();
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = nextStore.getKeyVersion();
          setDefaultKeyStore(nextStore);
          setKeyStoreState(nextState);
        } else {
          aiKeyStore.clearKey();
          const nextState = aiKeyStore.getState();
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = aiKeyStore.getKeyVersion();
          setKeyStoreState(nextState);
        }
        setAssistantSessionEpoch((epoch) => epoch + 1);
        return;
      }

      if (aiKeyStore === undefined && event.key === AI_SETTINGS_STORAGE_KEY) {
        const currentState = defaultKeyStore.getState();
        // Protect an active tab-local RAM key from unrelated settings changes in another tab.
        if (currentState.mode === "memory" && currentState.hasKey) {
          return;
        }
        const nextSettings = readStoredAiSettings();
        if (
          currentState.mode !== nextSettings.storageMode ||
          currentState.ttl !== nextSettings.localTtl
        ) {
          // Construct a fresh KeyStore initialized from storage rather than calling setMode(),
          // so another tab's persisted local key is never wiped or rewritten during sync.
          const nextStore = createKeyStore({
            initialMode: nextSettings.storageMode,
            initialTtl: nextSettings.localTtl,
          });
          const nextState = nextStore.getState();
          if (prevHasKeyRef.current && !nextState.hasKey) {
            setAssistantSessionEpoch((epoch) => epoch + 1);
          }
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = nextStore.getKeyVersion();
          setDefaultKeyStore(nextStore);
          setKeyStoreState(nextState);
          return;
        }
      }

      const activeStore = aiKeyStore ?? defaultKeyStore;
      const nextState = activeStore.getState();
      const nextKeyVersion = activeStore.getKeyVersion();
      if (
        prevHasKeyRef.current &&
        (!nextState.hasKey || nextKeyVersion !== prevKeyVersionRef.current)
      ) {
        setAssistantSessionEpoch((epoch) => epoch + 1);
      }
      prevHasKeyRef.current = nextState.hasKey;
      prevKeyVersionRef.current = nextKeyVersion;
      setKeyStoreState(nextState);
    };
    window.addEventListener("storage", handleKeyStorageChange);
    return () => {
      window.removeEventListener("storage", handleKeyStorageChange);
    };
  }, [aiKeyStore, defaultKeyStore]);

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
        if (isAssistantOpen) {
          setIsAssistantOpen(false);
          assistantButtonRef.current?.focus();
        } else {
          setIsAssistantOpen(true);
        }
      }
    };
    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [isSettingsOpen, isAssistantOpen]);

  const handleRegisterDraftFlusher = useCallback((flusher: () => void) => {
    activeDraftFlusherRef.current = flusher;
    return () => {
      if (activeDraftFlusherRef.current === flusher) {
        activeDraftFlusherRef.current = null;
      }
    };
  }, []);

  const flushActiveEditorDraft = () => {
    activeDraftFlusherRef.current?.();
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

  const globalSearchResults = useMemo(
    () => (isSearching ? selectGlobalSearchResults(tasks, lists, trimmedSearch) : []),
    [isSearching, lists, tasks, trimmedSearch],
  );

  const starredTasks = useMemo(
    () => (activeView.kind === "starred" ? selectStarredTasks(tasks) : []),
    [activeView.kind, tasks],
  );

  // Keeps the previous result so unchanged items keep their identity and memoized children skip.
  const [selectListGroups] = useState(createStableListGroupsSelector);
  const listGroups = useMemo(
    () => selectListGroups(tasks, activeList),
    [activeList, selectListGroups, tasks],
  );

  const handleSelectView = (view: ActiveView) => {
    setSelectedView(view);
    if (view.kind === "list") {
      setLastVisitedListId(view.listId);
    }
    setExpandedTaskId(null);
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

  const handleUpdateTask = (taskId: string, patch: TaskUpdatePatch) => {
    // A task deleted in another tab wins over the open editor's draft: the draft is
    // reported (and kept copyable) instead of being dropped by the reducer in silence.
    if (rejectEditOfRemotelyDeletedTask(taskId, patch)) {
      return;
    }
    dispatch({
      type: "UPDATE_TASK",
      taskId,
      patch,
      now: Date.now(),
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

  const handleOpenSettings = () => {
    flushActiveEditorDraft();
    setExpandedTaskId(null);
    setIsSidebarOpen(false);
    setSettingsInitialSection(null);
    setIsSettingsOpen(true);
  };

  const handleOpenAiSettings = useCallback(() => {
    activeDraftFlusherRef.current?.();
    setExpandedTaskId(null);
    setIsSidebarOpen(false);
    setSettingsInitialSection("ai");
    setIsSettingsOpen(true);
  }, []);

  const handleCloseSettings = () => {
    setIsSettingsOpen(false);
    setSettingsInitialSection(null);
  };

  const handleToggleAssistant = useCallback(() => {
    setIsAssistantOpen((prev) => !prev);
  }, []);

  const handleCloseAssistant = useCallback(() => {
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
    const dryRun = applyBatchActions(state.snapshot, actions, now);
    if (!dryRun.ok) {
      return { ok: false, reason: dryRun.reason };
    }
    if (dryRun.appliedCount === 0) {
      return { ok: false, reason: "Selected changes produced no effective workspace updates." };
    }
    flushActiveEditorDraft();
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
      keyStore.clearKey();
      keyStore.setMode(DEFAULT_KEY_STORAGE_MODE, { ttl: DEFAULT_LOCAL_KEY_TTL });
      prevHasKeyRef.current = false;
      prevKeyVersionRef.current = keyStore.getKeyVersion();
      setKeyStoreState(keyStore.getState());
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
            <span className="tasks-card-subtitle">
              {globalSearchResults.length} match
              {globalSearchResults.length === 1 ? "" : "es"}
            </span>
          </div>
          {globalSearchResults.length === 0 ? (
            <p className="empty-state">No matching tasks found.</p>
          ) : (
            <TaskList
              tasks={globalSearchResults.map((entry) => entry.task)}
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

    if (activeView.kind === "starred") {
      return (
        <>
          <div className="tasks-card-header">
            <h2>Starred</h2>
            <span className="tasks-card-subtitle">{starredTasks.length} active</span>
          </div>

          <AddTaskForm onAddTask={handleAddStarredTask} placeholder="Add a starred task..." />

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
              aria-label="Sort tasks by"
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

  return (
    <div className="app-shell">
      <Header
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((prev) => !prev)}
        menuButtonRef={menuButtonRef}
        isAssistantOpen={isAssistantOpen}
        onToggleAssistant={handleToggleAssistant}
        assistantButtonRef={assistantButtonRef}
        onOpenSettings={handleOpenSettings}
        settingsButtonRef={settingsButtonRef}
      />

      <div className="workspace-body">
        <Sidebar
          lists={lists}
          tasks={tasks}
          activeView={activeView}
          isOpen={isSidebarOpen}
          onSelectView={handleSelectView}
          onCreateList={handleCreateList}
          onRenameList={handleRenameList}
          onDeleteList={handleDeleteList}
          onCloseMobile={() => setIsSidebarOpen(false)}
          returnFocusRef={menuButtonRef}
        />

        <main className="app-main">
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
                open
                className="assistant-drawer assistant-drawer--loading"
                aria-label="AI Assistant"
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
              isSettingsOpen={isSettingsOpen}
              sessionEpoch={assistantSessionEpoch}
            />
          </Suspense>
        ) : null}
      </div>

      <UndoSnackbar undoEntry={state.undoEntry} onUndo={handleUndo} onDismiss={handleDismissUndo} />

      {isSettingsOpen ? (
        <SettingsModal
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
          returnFocusRef={settingsInitialSection === "ai" ? assistantButtonRef : settingsButtonRef}
          aiSettings={aiSettings}
          onUpdateAiSettings={updateAiSettings}
          keyStore={keyStore}
          keyStoreState={keyStoreState}
          onKeyStoreChange={handleKeyStoreStateSync}
          initialFocusSection={settingsInitialSection ?? undefined}
        />
      ) : null}
    </div>
  );
}

export default App;
