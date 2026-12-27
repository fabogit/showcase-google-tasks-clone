import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { createKeyStore, type KeyStore, type KeyStoreState } from "../ai/keyStore";
import { isGeminiModelId } from "../ai/transport";
import {
  MAX_IMPORT_BYTES,
  exportWorkspaceBackup,
  formatBackupExportFilename,
  importWorkspaceBackup,
} from "../domain/portability";
import { selectPrunableCompletedTasks, type PruningPolicy } from "../domain/pruning";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import {
  DEFAULT_AI_SETTINGS,
  MAX_AI_HISTORY_TURNS,
  MIN_AI_HISTORY_TURNS,
  clampHistoryTurns,
  isApiKeyStorageMode,
  isLocalKeyTtl,
  type AiSettings,
  type AiSettingsPatch,
} from "../hooks/useAiSettings";
import { isThemePreference, type ThemePreference } from "../hooks/useTheme";
import {
  PRUNING_POLICY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  WORKSPACE_V2_STORAGE_KEY,
} from "../storage/storageKeys";
import {
  deleteAllBackups,
  deleteBackupKey,
  inspectStorageUsage,
  readBackupPayload,
  type StorageUsageSnapshot,
} from "../storage/storageMaintenance";
import type { PersistenceStatus } from "../storage/TaskRepository";
import { APP_COMMIT_SHA, APP_VERSION, formatAppVersion } from "../utils/appVersion";
import { CloseIcon, DownloadIcon, TrashIcon } from "./Icons";

export interface SettingsModalProps {
  readonly themePreference: ThemePreference;
  readonly onThemePreferenceChange: (theme: ThemePreference) => void;
  readonly workspaceSnapshot: WorkspaceSnapshotV2;
  readonly persistVersion?: number;
  readonly onImportWorkspace: (snapshot: WorkspaceSnapshotV2) => void;
  readonly pruningPolicy: PruningPolicy;
  readonly onPruningPolicyChange: (policy: PruningPolicy) => void;
  readonly onPruneCompleted: (taskIds: readonly string[]) => void;
  readonly persistence: PersistenceStatus;
  readonly isHydrating: boolean;
  readonly onResetAllData: () => Promise<boolean>;
  readonly onClose: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly aiSettings?: AiSettings;
  readonly onUpdateAiSettings?: (patch: AiSettingsPatch) => void;
  readonly keyStore?: KeyStore;
  readonly keyStoreState?: KeyStoreState;
  readonly onKeyStoreChange?: () => void;
  readonly initialFocusSection?: "ai";
  readonly appVersion?: string;
  readonly appCommitSha?: string | null;
}

interface PendingImportPreview {
  readonly fileName: string;
  readonly snapshot: WorkspaceSnapshotV2;
  readonly warnings: readonly string[];
  readonly exportedAt: string | null;
}

const PRUNING_DAY_PRESETS: readonly number[] = [7, 30, 90, 365];
const PRUNING_GROUP_PRESETS: readonly number[] = [20, 50, 100, 200];
const DEFAULT_PRUNING_DAYS = 30;
const DEFAULT_PRUNING_GROUPS = 50;

const FOCUSABLE_SELECTOR = [
  'button:not(:disabled):not([tabindex="-1"])',
  '[href]:not([tabindex="-1"])',
  'input:not(:disabled):not([tabindex="-1"])',
  'select:not(:disabled):not([tabindex="-1"])',
  'textarea:not(:disabled):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const defaultNow = (): number => Date.now();

function areUsageSnapshotsEqual(a: StorageUsageSnapshot, b: StorageUsageSnapshot): boolean {
  if (
    a.available !== b.available ||
    a.workspaceBytes !== b.workspaceBytes ||
    a.themeBytes !== b.themeBytes ||
    a.pruningPolicyBytes !== b.pruningPolicyBytes ||
    a.totalBackupBytes !== b.totalBackupBytes ||
    a.totalBytes !== b.totalBytes ||
    a.backups.length !== b.backups.length
  ) {
    return false;
  }
  return a.backups.every((entry, index) => {
    const other = b.backups[index];
    return (
      entry.key === other.key &&
      entry.timestamp === other.timestamp &&
      entry.sequence === other.sequence &&
      entry.bytes === other.bytes
    );
  });
}

interface StorageUsageStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => StorageUsageSnapshot;
  readonly refresh: () => void;
  readonly syncVersion: (version: number) => void;
}

/**
 * External store bridging `localStorage` usage inspection with React via `useSyncExternalStore`.
 * Keeps `SettingsModal` free of synchronous `setState` inside `useEffect` (React Compiler friendly).
 */
function createStorageUsageStore(storage?: Storage | null): StorageUsageStore {
  let snapshot = inspectStorageUsage(storage);
  let lastVersion: number | null = null;
  const listeners = new Set<() => void>();

  const emitIfChanged = () => {
    const next = inspectStorageUsage(storage);
    if (!areUsageSnapshotsEqual(snapshot, next)) {
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    }
  };

  const handleStorageEvent = () => {
    emitIfChanged();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1 && typeof window !== "undefined") {
        window.addEventListener("storage", handleStorageEvent);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== "undefined") {
          window.removeEventListener("storage", handleStorageEvent);
        }
      };
    },
    getSnapshot: () => snapshot,
    refresh: () => {
      emitIfChanged();
    },
    syncVersion: (version) => {
      if (lastVersion === version) {
        return;
      }
      lastVersion = version;
      emitIfChanged();
    },
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBackupTimestamp(timestamp: number | null): string {
  if (timestamp === null) {
    return "Unknown date";
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }
  return date.toLocaleString();
}

function formatIsoTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
}

function sanitizeDownloadFilename(backupKey: string): string {
  const safeBase = backupKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safeBase}.json`;
}

/**
 * Triggers a JSON download with automatic object URL cleanup.
 * Kept outside React components because React Compiler does not analyze `try`/`finally` without `catch`.
 */
function downloadJsonFile(filename: string, payload: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof URL.revokeObjectURL !== "function"
  ) {
    return false;
  }

  let objectUrl: string | null = null;
  try {
    const blob = new Blob([payload], { type: "application/json" });
    objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return true;
  } catch {
    return false;
  } finally {
    if (objectUrl !== null) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

async function readFileTextSafe(file: File): Promise<string | null> {
  try {
    return await file.text();
  } catch {
    return null;
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(
    (element) => !element.hasAttribute("hidden") && element.closest("[hidden], [inert]") === null,
  );
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}

function buildPresetOptions(presets: readonly number[], current: number): number[] {
  if (presets.includes(current)) {
    return [...presets];
  }
  return [...presets, current].sort((a, b) => a - b);
}

function formatKeyStatusBadge(state: KeyStoreState): string {
  if (!state.hasKey) {
    return "Not configured";
  }
  if (state.mode === "session") {
    return "Session only";
  }
  if (state.mode === "memory") {
    return "Memory only";
  }
  if (state.expiresAt !== null) {
    return `Saved locally · expires ${formatBackupTimestamp(state.expiresAt)}`;
  }
  return "Saved locally";
}

/**
 * Unified accessible Settings dialog organized in independent sections:
 * Appearance, Data & Backup, Cleanup, AI Assistant, and Storage & Maintenance.
 */
export function SettingsModal({
  themePreference,
  onThemePreferenceChange,
  workspaceSnapshot,
  persistVersion = 0,
  onImportWorkspace,
  pruningPolicy,
  onPruningPolicyChange,
  onPruneCompleted,
  persistence,
  isHydrating,
  onResetAllData,
  onClose,
  returnFocusRef,
  storage,
  now = defaultNow,
  aiSettings,
  onUpdateAiSettings,
  keyStore,
  keyStoreState,
  onKeyStoreChange,
  initialFocusSection,
  appVersion = APP_VERSION,
  appCommitSha = APP_COMMIT_SHA,
}: SettingsModalProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const importTriggerRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pruningModeSelectRef = useRef<HTMLSelectElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const resetTriggerRef = useRef<HTMLButtonElement>(null);
  const shouldRefocusResetTriggerRef = useRef(false);
  const shouldRefocusImportTriggerRef = useRef(false);
  const shouldRecoverFocusRef = useRef(false);
  const shouldFocusCloseRef = useRef(false);
  const isResettingRef = useRef(false);
  const mountedRef = useRef(true);
  const importReadIdRef = useRef(0);

  const usageStore = useMemo(() => createStorageUsageStore(storage), [storage]);
  const usage = useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot);

  const [fallbackKeyStore] = useState<KeyStore | null>(() => (keyStore ? null : createKeyStore()));
  const effectiveKeyStore = keyStore ?? fallbackKeyStore;
  const [fallbackKeyStoreState, setFallbackKeyStoreState] = useState<KeyStoreState | null>(() =>
    keyStoreState ? null : (effectiveKeyStore?.getState() ?? null),
  );
  const [fallbackAiSettings, setFallbackAiSettings] = useState<AiSettings | null>(() =>
    aiSettings ? null : DEFAULT_AI_SETTINGS,
  );
  const effectiveAiSettings = aiSettings ?? fallbackAiSettings ?? DEFAULT_AI_SETTINGS;
  const effectiveKeyState = keyStoreState ??
    fallbackKeyStoreState ?? {
      mode: DEFAULT_AI_SETTINGS.storageMode,
      hasKey: false,
      ttl: DEFAULT_AI_SETTINGS.localTtl,
      expiresAt: null,
    };

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [aiKeyError, setAiKeyError] = useState<string | null>(null);
  const [aiKeyFeedback, setAiKeyFeedback] = useState<string | null>(null);
  const [historyDraft, setHistoryDraft] = useState<string | null>(null);

  const [isConfirmingReset, setIsConfirmingReset] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingImportPreview | null>(null);
  const [previewNow, setPreviewNow] = useState<number>(() => now());

  const isReadOnly = persistence === "disabled";
  const canMutateStorage = usage.available && !isReadOnly && !isResetting;
  const canResetData = canMutateStorage && !isHydrating;
  const canImport = !isReadOnly && !isHydrating && !isResetting;
  const importDisabledReason = isReadOnly
    ? "Applying an import is disabled in read-only storage mode."
    : isHydrating
      ? "Applying an import is disabled while workspace data is still loading."
      : isResetting
        ? "Applying an import is disabled while a reset is in progress."
        : null;
  const canPrune = !isReadOnly && !isHydrating && !isResetting;
  const showResetConfirm = isConfirmingReset && !isHydrating && !isReadOnly && usage.available;

  const pruningPreview = useMemo(
    () => selectPrunableCompletedTasks(workspaceSnapshot.tasks, pruningPolicy, previewNow),
    [workspaceSnapshot.tasks, pruningPolicy, previewNow],
  );

  const closeAndReturnFocus = () => {
    if (isResettingRef.current) {
      return;
    }
    onClose();
    returnFocusRef?.current?.focus();
  };

  useEffect(() => {
    mountedRef.current = true;
    if (initialFocusSection === "ai" && apiKeyInputRef.current) {
      apiKeyInputRef.current.scrollIntoView?.({ block: "center" });
      apiKeyInputRef.current.focus();
    } else {
      closeButtonRef.current?.focus();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [initialFocusSection]);

  useEffect(() => {
    usageStore.syncVersion(persistVersion);
  }, [usageStore, persistVersion]);

  useEffect(() => {
    if (!showResetConfirm && shouldRefocusResetTriggerRef.current) {
      shouldRefocusResetTriggerRef.current = false;
      resetTriggerRef.current?.focus();
    }
  }, [showResetConfirm]);

  useEffect(() => {
    if (pendingImport === null && shouldRefocusImportTriggerRef.current) {
      shouldRefocusImportTriggerRef.current = false;
      importTriggerRef.current?.focus();
    }
  }, [pendingImport]);

  useEffect(() => {
    if (shouldRecoverFocusRef.current) {
      shouldRecoverFocusRef.current = false;
      const dialog = dialogRef.current;
      const active = document.activeElement;
      const isDisabledControl =
        (active instanceof HTMLButtonElement ||
          active instanceof HTMLInputElement ||
          active instanceof HTMLSelectElement ||
          active instanceof HTMLTextAreaElement) &&
        active.disabled;
      if (dialog && (!dialog.contains(active) || isDisabledControl)) {
        closeButtonRef.current?.focus();
      }
    }
  }, [usage.backups]);

  useEffect(() => {
    if (!isResetting && shouldFocusCloseRef.current) {
      shouldFocusCloseRef.current = false;
      closeButtonRef.current?.focus();
    }
  }, [isResetting]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (isResettingRef.current) {
          return;
        }
        if (showResetConfirm) {
          shouldRefocusResetTriggerRef.current = true;
          setIsConfirmingReset(false);
          setActionError(null);
          return;
        }
        if (pendingImport !== null) {
          shouldRefocusImportTriggerRef.current = true;
          setPendingImport(null);
          setDataError(null);
          return;
        }
        onClose();
        returnFocusRef?.current?.focus();
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      const focusable = getFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (!dialog.contains(active) || active === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose, pendingImport, returnFocusRef, showResetConfirm]);

  const handleExportWorkspace = () => {
    setDataError(null);
    let payload: string;
    let filename: string;
    try {
      const timestamp = now();
      payload = exportWorkspaceBackup(workspaceSnapshot, timestamp);
      filename = formatBackupExportFilename(timestamp);
    } catch {
      setDataError("Could not prepare the backup file for export.");
      return;
    }
    const started = downloadJsonFile(filename, payload);
    if (!started) {
      setDataError("Could not download the backup file in this browser.");
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset immediately so selecting the same file again triggers onChange.
    event.target.value = "";
    if (isResettingRef.current) {
      return;
    }
    if (!file) {
      return;
    }

    setDataError(null);
    setActionError(null);
    setIsConfirmingReset(false);
    setPendingImport(null);

    const requestId = importReadIdRef.current + 1;
    importReadIdRef.current = requestId;

    if (file.size === 0) {
      setDataError("Backup file is empty.");
      return;
    }
    if (file.size > MAX_IMPORT_BYTES) {
      setDataError("Backup file exceeds the 4 MB size limit.");
      return;
    }

    void readFileTextSafe(file).then((rawText) => {
      if (!mountedRef.current || importReadIdRef.current !== requestId) {
        return;
      }
      if (rawText === null) {
        setDataError("Could not read the selected backup file.");
        return;
      }
      const result = importWorkspaceBackup(rawText);
      if (!result.ok) {
        setDataError(result.error);
        return;
      }
      setPendingImport({
        fileName: file.name,
        snapshot: result.snapshot,
        warnings: result.warnings,
        exportedAt: result.exportedAt,
      });
    });
  };

  const handleCancelImport = () => {
    shouldRefocusImportTriggerRef.current = true;
    setPendingImport(null);
    setDataError(null);
  };

  const handleConfirmImport = () => {
    if (!canImport || pendingImport === null) {
      return;
    }
    const snapshot = pendingImport.snapshot;
    shouldRefocusImportTriggerRef.current = true;
    setPendingImport(null);
    setDataError(null);
    onImportWorkspace(snapshot);
    usageStore.refresh();
  };

  const handlePruningModeChange = (mode: string) => {
    if (mode === "off") {
      onPruningPolicyChange({ mode: "off" });
    } else if (mode === "olderThanDays") {
      const days =
        pruningPolicy.mode === "olderThanDays" ? pruningPolicy.days : DEFAULT_PRUNING_DAYS;
      onPruningPolicyChange({ mode: "olderThanDays", days });
    } else if (mode === "keepLatest") {
      const maxCompletedGroups =
        pruningPolicy.mode === "keepLatest"
          ? pruningPolicy.maxCompletedGroups
          : DEFAULT_PRUNING_GROUPS;
      onPruningPolicyChange({ mode: "keepLatest", maxCompletedGroups });
    } else {
      return;
    }
    setPreviewNow(now());
    usageStore.refresh();
  };

  const handlePruneNow = () => {
    if (!canPrune || pruningPolicy.mode === "off" || pruningPreview.eligibleTaskIds.length === 0) {
      return;
    }
    // Move focus immediately to the rule selector so focus never lands on a disabled button
    // or drops to document.body after pruning completes.
    pruningModeSelectRef.current?.focus();
    onPruneCompleted(pruningPreview.eligibleTaskIds);
    setPreviewNow(now());
    usageStore.refresh();
  };

  const handleDownloadBackup = (backupKey: string) => {
    setActionError(null);
    const payload = readBackupPayload(backupKey, storage);
    if (payload === null) {
      usageStore.refresh();
      return;
    }
    const started = downloadJsonFile(sanitizeDownloadFilename(backupKey), payload);
    if (!started) {
      setActionError("Could not download the backup file in this browser.");
    }
  };

  const handleDeleteBackup = (backupKey: string) => {
    if (!canMutateStorage) {
      return;
    }
    setActionError(null);
    shouldRecoverFocusRef.current = true;
    deleteBackupKey(backupKey, storage);
    usageStore.refresh();
  };

  const handleDeleteAllBackups = () => {
    if (!canMutateStorage) {
      return;
    }
    setActionError(null);
    // Move focus proactively before the button becomes disabled so neither browsers nor jsdom
    // focusFixup can drop focus to document.body asynchronously.
    closeButtonRef.current?.focus();
    shouldRecoverFocusRef.current = true;
    deleteAllBackups(storage);
    usageStore.refresh();
  };

  const applyAiSettingsPatch = (patch: AiSettingsPatch) => {
    if (onUpdateAiSettings) {
      onUpdateAiSettings(patch);
    } else {
      setFallbackAiSettings((prev) => ({ ...(prev ?? DEFAULT_AI_SETTINGS), ...patch }));
    }
  };

  const notifyKeyStoreChange = () => {
    if (onKeyStoreChange) {
      onKeyStoreChange();
    } else if (effectiveKeyStore) {
      setFallbackKeyStoreState(effectiveKeyStore.getState());
    }
  };

  const handleSaveApiKey = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveKeyStore) {
      return;
    }
    setAiKeyError(null);
    setAiKeyFeedback(null);
    const result = effectiveKeyStore.saveKey(apiKeyDraft, {
      mode: effectiveAiSettings.storageMode,
      ttl: effectiveAiSettings.localTtl,
    });
    if (!result.ok) {
      setAiKeyError(result.reason);
      return;
    }
    setApiKeyDraft("");
    setShowApiKey(false);
    setAiKeyFeedback(
      result.persisted || result.mode === "memory"
        ? "API key saved."
        : "API key kept in memory for this tab because browser storage was unavailable.",
    );
    notifyKeyStoreChange();
  };

  const handleClearApiKey = () => {
    if (!effectiveKeyStore) {
      return;
    }
    setAiKeyError(null);
    // Move focus proactively before the button becomes disabled so neither browsers nor jsdom
    // focusFixup can drop focus to document.body asynchronously.
    apiKeyInputRef.current?.focus();
    effectiveKeyStore.clearKey();
    setApiKeyDraft("");
    setShowApiKey(false);
    setAiKeyFeedback("API key cleared.");
    notifyKeyStoreChange();
  };

  const handleAiStorageModeChange = (rawMode: string) => {
    if (!isApiKeyStorageMode(rawMode) || !effectiveKeyStore) {
      return;
    }
    setAiKeyError(null);
    setAiKeyFeedback(null);
    effectiveKeyStore.setMode(rawMode, { ttl: effectiveAiSettings.localTtl });
    applyAiSettingsPatch({ storageMode: rawMode });
    notifyKeyStoreChange();
  };

  const handleAiLocalTtlChange = (rawTtl: string) => {
    if (!isLocalKeyTtl(rawTtl) || !effectiveKeyStore) {
      return;
    }
    setAiKeyError(null);
    setAiKeyFeedback(null);
    effectiveKeyStore.setMode("local", { ttl: rawTtl });
    applyAiSettingsPatch({ localTtl: rawTtl });
    notifyKeyStoreChange();
  };

  const handleHistoryTurnsChange = (rawValue: string) => {
    setHistoryDraft(rawValue);
    const parsed = Number(rawValue);
    if (rawValue.trim() !== "" && Number.isFinite(parsed)) {
      applyAiSettingsPatch({ maxHistoryTurns: clampHistoryTurns(parsed) });
    }
  };

  const handleHistoryTurnsBlur = () => {
    if (historyDraft === null) {
      return;
    }
    const parsed = Number(historyDraft);
    if (historyDraft.trim() !== "" && Number.isFinite(parsed)) {
      applyAiSettingsPatch({ maxHistoryTurns: clampHistoryTurns(parsed) });
    }
    setHistoryDraft(null);
  };

  const handleConfirmReset = async () => {
    if (!canResetData || isResettingRef.current) {
      return;
    }
    importReadIdRef.current += 1;
    setDataError(null);
    setPendingImport(null);
    setActionError(null);
    isResettingRef.current = true;
    setIsResetting(true);
    let didReset = false;
    try {
      didReset = await onResetAllData();
    } catch {
      didReset = false;
    }
    isResettingRef.current = false;
    setIsResetting(false);
    usageStore.refresh();

    if (didReset) {
      setApiKeyDraft("");
      setShowApiKey(false);
      setAiKeyError(null);
      setAiKeyFeedback(null);
      setHistoryDraft(null);
      shouldFocusCloseRef.current = true;
      setIsConfirmingReset(false);
    } else {
      setActionError(
        "Reset failed. Your existing workspace data, theme preference, pruning policy, AI assistant settings/key, and recovery backups were left untouched.",
      );
    }
  };

  const formattedVersion = formatAppVersion(appVersion, appCommitSha);

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeAndReturnFocus();
        }
      }}
    >
      <dialog
        ref={dialogRef}
        open
        className="settings-modal-dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
      >
        <div className="settings-modal-header">
          <h2 id="settings-modal-title">Settings</h2>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button icon-button-sm"
            onClick={closeAndReturnFocus}
            disabled={isResetting}
            aria-label="Close settings"
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="settings-modal-body">
          <section className="settings-modal-section" aria-labelledby="settings-appearance-heading">
            <h3 id="settings-appearance-heading">Appearance</h3>
            <div className="settings-row">
              <label htmlFor="settings-theme-select">Theme</label>
              <select
                id="settings-theme-select"
                className="settings-select"
                value={themePreference}
                onChange={(event) => {
                  const value = event.target.value;
                  if (isThemePreference(value)) {
                    onThemePreferenceChange(value);
                    usageStore.refresh();
                  }
                }}
              >
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </div>
          </section>

          <section
            className="settings-modal-section"
            aria-labelledby="settings-data-backup-heading"
          >
            <h3 id="settings-data-backup-heading">Data &amp; Backup</h3>
            <p className="settings-section-note">
              Export your workspace as a schema v2 JSON backup, or import a backup file (max 4 MB,
              up to 200 lists and 10,000 tasks; legacy v1 arrays are not supported). Importing
              replaces the current workspace with one-click Undo.
            </p>

            <div className="settings-actions-row">
              <button
                type="button"
                className="btn-secondary"
                onClick={handleExportWorkspace}
                disabled={isResetting}
              >
                Export JSON
              </button>
              <button
                ref={importTriggerRef}
                type="button"
                className="btn-secondary"
                onClick={() => fileInputRef.current?.click()}
                disabled={isResetting}
              >
                Import JSON
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                hidden
                disabled={isResetting}
                aria-label="Import backup JSON file"
                onChange={handleFileChange}
              />
            </div>

            {dataError ? (
              <div className="settings-notice settings-notice--error" role="alert">
                {dataError}
              </div>
            ) : null}

            {pendingImport ? (
              <section className="settings-import-preview" aria-label="Import backup preview">
                <p className="settings-import-summary">
                  {canImport ? "Ready to import" : "Backup preview for"}{" "}
                  <strong>{pendingImport.fileName}</strong>: {pendingImport.snapshot.lists.length}{" "}
                  {pluralize(pendingImport.snapshot.lists.length, "list")} and{" "}
                  {pendingImport.snapshot.tasks.length}{" "}
                  {pluralize(pendingImport.snapshot.tasks.length, "task")}.
                </p>
                {pendingImport.exportedAt ? (
                  <p className="settings-section-note">
                    Exported on {formatIsoTimestamp(pendingImport.exportedAt)}.
                  </p>
                ) : (
                  <p className="settings-section-note">Raw schema v2 snapshot (no export date).</p>
                )}

                {pendingImport.warnings.length > 0 ? (
                  <div className="settings-notice settings-notice--warning">
                    <strong>Adjustments that will be applied:</strong>
                    <ul className="settings-import-warnings">
                      {pendingImport.warnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {importDisabledReason ? (
                  <p id="settings-import-disabled-note" className="settings-protected-note">
                    {importDisabledReason}
                  </p>
                ) : null}

                <div className="settings-confirm-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleCancelImport}
                    disabled={isResetting}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={handleConfirmImport}
                    disabled={!canImport}
                    aria-describedby={
                      importDisabledReason ? "settings-import-disabled-note" : undefined
                    }
                  >
                    Confirm import
                  </button>
                </div>
              </section>
            ) : null}
          </section>

          <section className="settings-modal-section" aria-labelledby="settings-cleanup-heading">
            <h3 id="settings-cleanup-heading">Cleanup</h3>
            <p className="settings-section-note">
              Assist-only pruning for completed task groups across all lists. Tasks are never
              removed automatically, and pruning supports one-click Undo.
            </p>

            <div className="settings-row">
              <label htmlFor="settings-pruning-mode-select">Pruning rule</label>
              <select
                ref={pruningModeSelectRef}
                id="settings-pruning-mode-select"
                className="settings-select"
                value={pruningPolicy.mode}
                onChange={(event) => handlePruningModeChange(event.target.value)}
              >
                <option value="off">Off</option>
                <option value="olderThanDays">Older than N days</option>
                <option value="keepLatest">Keep latest N completed groups</option>
              </select>
            </div>

            {pruningPolicy.mode === "olderThanDays" ? (
              <div className="settings-row">
                <label htmlFor="settings-pruning-days-select">Age threshold</label>
                <select
                  id="settings-pruning-days-select"
                  className="settings-select"
                  value={pruningPolicy.days}
                  onChange={(event) => {
                    const days = Number(event.target.value);
                    onPruningPolicyChange({ mode: "olderThanDays", days });
                    setPreviewNow(now());
                    usageStore.refresh();
                  }}
                >
                  {buildPresetOptions(PRUNING_DAY_PRESETS, pruningPolicy.days).map((days) => (
                    <option key={days} value={days}>
                      {days} {pluralize(days, "day")}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {pruningPolicy.mode === "keepLatest" ? (
              <div className="settings-row">
                <label htmlFor="settings-pruning-groups-select">Groups to keep</label>
                <select
                  id="settings-pruning-groups-select"
                  className="settings-select"
                  value={pruningPolicy.maxCompletedGroups}
                  onChange={(event) => {
                    const maxCompletedGroups = Number(event.target.value);
                    onPruningPolicyChange({ mode: "keepLatest", maxCompletedGroups });
                    setPreviewNow(now());
                    usageStore.refresh();
                  }}
                >
                  {buildPresetOptions(PRUNING_GROUP_PRESETS, pruningPolicy.maxCompletedGroups).map(
                    (groups) => (
                      <option key={groups} value={groups}>
                        {groups} {pluralize(groups, "group")}
                      </option>
                    ),
                  )}
                </select>
              </div>
            ) : null}

            <div className="settings-cleanup-preview">
              <p className="settings-section-note">
                {pruningPolicy.mode === "off"
                  ? "Choose a pruning rule above to preview completed tasks eligible for removal."
                  : pruningPreview.eligibleTaskCount === 0
                    ? "No completed tasks match the current cleanup rule."
                    : `${pruningPreview.eligibleGroupCount} completed ${pluralize(pruningPreview.eligibleGroupCount, "group")} (${pruningPreview.eligibleTaskCount} ${pluralize(pruningPreview.eligibleTaskCount, "task")}) eligible for pruning.`}
              </p>
              {pruningPreview.protectedSubtaskCount > 0 ? (
                <p className="settings-protected-note">
                  {pruningPreview.protectedSubtaskCount} completed{" "}
                  {pluralize(pruningPreview.protectedSubtaskCount, "subtask")} under active parents
                  or protected groups will not be pruned.
                </p>
              ) : null}
              <div>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handlePruneNow}
                  disabled={
                    pruningPolicy.mode === "off" ||
                    pruningPreview.eligibleTaskCount === 0 ||
                    !canPrune
                  }
                >
                  Prune now
                </button>
              </div>
            </div>
          </section>

          <section className="settings-modal-section" aria-labelledby="settings-ai-heading">
            <div className="settings-subsection-header">
              <h3 id="settings-ai-heading">AI Assistant</h3>
              <span
                className={`settings-ai-status ${effectiveKeyState.hasKey ? "settings-ai-status--configured" : ""}`}
              >
                {formatKeyStatusBadge(effectiveKeyState)}
              </span>
            </div>

            <p className="settings-section-note">
              Requests are sent directly from your browser to{" "}
              <code>generativelanguage.googleapis.com</code> with <code>store: false</code> (no
              server-side conversation retention). Bring your own free-tier Gemini API key from{" "}
              <a href="https://aistudio.google.com" target="_blank" rel="noreferrer">
                aistudio.google.com
              </a>
              .
            </p>

            <form className="settings-ai-key-form" onSubmit={handleSaveApiKey}>
              <label htmlFor="settings-ai-api-key" className="settings-ai-label">
                Gemini API key
              </label>
              <div className="settings-ai-key-row">
                <input
                  ref={apiKeyInputRef}
                  id="settings-ai-api-key"
                  type={showApiKey ? "text" : "password"}
                  className="settings-ai-input"
                  value={apiKeyDraft}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Enter your Gemini API key"
                  onChange={(event) => setApiKeyDraft(event.target.value)}
                />
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label={showApiKey ? "Hide API key" : "Show API key"}
                  aria-pressed={showApiKey}
                  onClick={() => setShowApiKey((prev) => !prev)}
                >
                  {showApiKey ? "Hide" : "Show"}
                </button>
              </div>

              <div className="settings-actions-row">
                <button type="submit" className="btn-primary">
                  Save key
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handleClearApiKey}
                  disabled={!effectiveKeyState.hasKey}
                >
                  Clear key now
                </button>
              </div>
            </form>

            {aiKeyError ? (
              <div className="settings-notice settings-notice--error" role="alert">
                {aiKeyError}
              </div>
            ) : null}

            {aiKeyFeedback ? (
              <output className="settings-ai-feedback">{aiKeyFeedback}</output>
            ) : null}

            <div className="settings-row">
              <label htmlFor="settings-ai-model-select">Model</label>
              <select
                id="settings-ai-model-select"
                className="settings-select"
                value={effectiveAiSettings.model}
                onChange={(event) => {
                  const value = event.target.value;
                  if (isGeminiModelId(value)) {
                    applyAiSettingsPatch({ model: value });
                  }
                }}
              >
                <option value="gemini-helium">Gemini Helium (Default · Free Tier)</option>
                <option value="gemini-3.5-flash-lite">
                  Gemini 3.5 Flash-Lite (Fast · Free Tier)
                </option>
              </select>
            </div>

            <div className="settings-row">
              <label htmlFor="settings-ai-storage-mode-select">Key storage mode</label>
              <select
                id="settings-ai-storage-mode-select"
                className="settings-select"
                value={effectiveAiSettings.storageMode}
                onChange={(event) => handleAiStorageModeChange(event.target.value)}
              >
                <option value="session">Session (cleared on tab close)</option>
                <option value="memory">Memory only (RAM)</option>
                <option value="local">Local storage (persistent, opt-in)</option>
              </select>
            </div>

            {effectiveAiSettings.storageMode === "local" ? (
              <>
                <div className="settings-row">
                  <label htmlFor="settings-ai-local-ttl-select">Local key TTL</label>
                  <select
                    id="settings-ai-local-ttl-select"
                    className="settings-select"
                    value={effectiveAiSettings.localTtl}
                    onChange={(event) => handleAiLocalTtlChange(event.target.value)}
                  >
                    <option value="24h">24 hours</option>
                    <option value="7d">7 days</option>
                    <option value="30d">30 days</option>
                  </select>
                </div>
                <output className="settings-notice settings-notice--warning">
                  Security note: Client-side TTL is operational hygiene to limit accidental
                  persistence on shared machines, not protection against XSS attacks.
                </output>
              </>
            ) : null}

            <div className="settings-row">
              <label htmlFor="settings-ai-history-turns">History turn limit</label>
              <input
                id="settings-ai-history-turns"
                type="number"
                className="settings-ai-number-input"
                min={MIN_AI_HISTORY_TURNS}
                max={MAX_AI_HISTORY_TURNS}
                step={1}
                value={historyDraft ?? String(effectiveAiSettings.maxHistoryTurns)}
                onChange={(event) => handleHistoryTurnsChange(event.target.value)}
                onBlur={handleHistoryTurnsBlur}
              />
            </div>
          </section>

          <section className="settings-modal-section" aria-labelledby="settings-storage-heading">
            <h3 id="settings-storage-heading">Storage &amp; Maintenance</h3>
            <p className="settings-section-note">
              Approximate UTF-8 value sizes stored in browser <code>localStorage</code> (excludes
              browser HTTP cache).
            </p>

            {isReadOnly && usage.available ? (
              <output className="settings-notice settings-notice--warning">
                Storage is in read-only mode for this session. You can still export or inspect JSON
                backups and download existing recovery backups, but applying imports, pruning,
                deleting backups, and resetting data are disabled.
              </output>
            ) : null}

            {!usage.available ? (
              <output className="settings-notice settings-notice--warning">
                Browser local storage is unavailable or blocked. Storage inspection and maintenance
                actions are disabled.
              </output>
            ) : null}

            {actionError ? (
              <div className="settings-notice settings-notice--error" role="alert">
                {actionError}
              </div>
            ) : null}

            {usage.available ? (
              <>
                <dl className="settings-usage-list">
                  <div className="settings-usage-item">
                    <dt>
                      Workspace <code>{WORKSPACE_V2_STORAGE_KEY}</code>
                    </dt>
                    <dd>{formatBytes(usage.workspaceBytes)}</dd>
                  </div>
                  <div className="settings-usage-item">
                    <dt>
                      Theme <code>{THEME_STORAGE_KEY}</code>
                    </dt>
                    <dd>{formatBytes(usage.themeBytes)}</dd>
                  </div>
                  <div className="settings-usage-item">
                    <dt>
                      Pruning policy <code>{PRUNING_POLICY_STORAGE_KEY}</code>
                    </dt>
                    <dd>{formatBytes(usage.pruningPolicyBytes)}</dd>
                  </div>
                  <div className="settings-usage-item">
                    <dt>Recovery backups ({usage.backups.length})</dt>
                    <dd>{formatBytes(usage.totalBackupBytes)}</dd>
                  </div>
                  <div className="settings-usage-item settings-usage-total">
                    <dt>Total (approximate)</dt>
                    <dd>{formatBytes(usage.totalBytes)}</dd>
                  </div>
                </dl>

                <div className="settings-subsection">
                  <div className="settings-subsection-header">
                    <h4>Recovery backups</h4>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleDeleteAllBackups}
                      disabled={usage.backups.length === 0 || !canMutateStorage}
                    >
                      Delete all backups
                    </button>
                  </div>

                  {usage.backups.length === 0 ? (
                    <p className="settings-empty-note">No recovery backups stored.</p>
                  ) : (
                    <ul className="settings-backup-list">
                      {usage.backups.map((backup) => (
                        <li key={backup.key} className="settings-backup-row">
                          <div className="settings-backup-meta">
                            <span className="settings-backup-date">
                              {formatBackupTimestamp(backup.timestamp)}
                            </span>
                            <span className="settings-backup-detail">
                              {formatBytes(backup.bytes)}
                            </span>
                          </div>
                          <div className="settings-backup-actions">
                            <button
                              type="button"
                              className="icon-button icon-button-sm"
                              onClick={() => handleDownloadBackup(backup.key)}
                              aria-label={`Download backup from ${formatBackupTimestamp(backup.timestamp)}`}
                              title="Download backup"
                            >
                              <DownloadIcon />
                            </button>
                            <button
                              type="button"
                              className="icon-button icon-button-sm delete-icon-button"
                              onClick={() => handleDeleteBackup(backup.key)}
                              disabled={!canMutateStorage}
                              aria-label={`Delete backup from ${formatBackupTimestamp(backup.timestamp)}`}
                              title="Delete backup"
                            >
                              <TrashIcon />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : null}

            <div className="settings-danger-zone">
              <h4>Danger zone</h4>
              <p className="settings-section-note">
                Permanently erase all tasks, lists, recovery backups, theme preference, pruning
                policy, and AI assistant settings and API key.
              </p>

              {showResetConfirm ? (
                <section className="settings-confirm-panel" aria-label="Confirm reset">
                  <p className="settings-confirm-text">
                    This action is irreversible and removes your data across all open tabs. Download
                    any recovery backups you want to keep before continuing.
                  </p>
                  <div className="settings-confirm-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        shouldRefocusResetTriggerRef.current = true;
                        setIsConfirmingReset(false);
                        setActionError(null);
                      }}
                      disabled={isResetting}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn-danger"
                      onClick={() => void handleConfirmReset()}
                      disabled={isResetting}
                    >
                      {isResetting ? "Resetting..." : "Confirm reset"}
                    </button>
                  </div>
                </section>
              ) : (
                <button
                  ref={resetTriggerRef}
                  type="button"
                  className="btn-danger"
                  onClick={() => {
                    importReadIdRef.current += 1;
                    setActionError(null);
                    setDataError(null);
                    setPendingImport(null);
                    setIsConfirmingReset(true);
                  }}
                  disabled={!canResetData}
                >
                  Reset all data
                </button>
              )}
            </div>
          </section>
        </div>
        <footer className="settings-footer">
          <span className="settings-version">Version {formattedVersion}</span>
        </footer>
      </dialog>
    </div>
  );
}
