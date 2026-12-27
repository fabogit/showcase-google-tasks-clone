import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { createKeyStore, type KeyStore, type KeyStoreState } from "../ai/keyStore";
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
  clampHistoryTurns,
  isApiKeyStorageMode,
  isLocalKeyTtl,
  type AiSettings,
  type AiSettingsPatch,
} from "../hooks/useAiSettings";
import { useStorageUsage } from "../hooks/useStorageUsage";
import type { ThemePreference } from "../hooks/useTheme";
import {
  deleteAllBackups,
  deleteBackupKey,
  readBackupPayload,
} from "../storage/storageMaintenance";
import type { PersistenceStatus } from "../storage/TaskRepository";
import { APP_COMMIT_SHA, APP_VERSION, formatAppVersion } from "../utils/appVersion";
import { CloseIcon } from "./Icons";
import { AiAssistantSection } from "./settings/AiAssistantSection";
import { AppearanceSection } from "./settings/AppearanceSection";
import { CleanupSection } from "./settings/CleanupSection";
import { DataBackupSection } from "./settings/DataBackupSection";
import { StorageUsageSection } from "./settings/StorageUsageSection";
import {
  DEFAULT_PRUNING_DAYS,
  DEFAULT_PRUNING_GROUPS,
  downloadJsonFile,
  readFileTextSafe,
  sanitizeDownloadFilename,
  type PendingImportPreview,
} from "./settings/shared";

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

const FOCUSABLE_SELECTOR = [
  'button:not(:disabled):not([tabindex="-1"])',
  '[href]:not([tabindex="-1"])',
  'input:not(:disabled):not([tabindex="-1"])',
  'select:not(:disabled):not([tabindex="-1"])',
  'textarea:not(:disabled):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const defaultNow = (): number => Date.now();

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(
    (element) => !element.hasAttribute("hidden") && element.closest("[hidden], [inert]") === null,
  );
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

  const { usage, refreshUsage } = useStorageUsage(storage, persistVersion);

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
    refreshUsage();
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
    refreshUsage();
  };

  const handlePruningDaysChange = (days: number) => {
    onPruningPolicyChange({ mode: "olderThanDays", days });
    setPreviewNow(now());
    refreshUsage();
  };

  const handlePruningGroupsChange = (maxCompletedGroups: number) => {
    onPruningPolicyChange({ mode: "keepLatest", maxCompletedGroups });
    setPreviewNow(now());
    refreshUsage();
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
    refreshUsage();
  };

  const handleDownloadBackup = (backupKey: string) => {
    setActionError(null);
    const payload = readBackupPayload(backupKey, storage);
    if (payload === null) {
      refreshUsage();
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
    refreshUsage();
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
    refreshUsage();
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

  const handleOpenResetConfirm = () => {
    importReadIdRef.current += 1;
    setActionError(null);
    setDataError(null);
    setPendingImport(null);
    setIsConfirmingReset(true);
  };

  const handleCancelResetConfirm = () => {
    shouldRefocusResetTriggerRef.current = true;
    setIsConfirmingReset(false);
    setActionError(null);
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
    if (!mountedRef.current) {
      return;
    }
    setIsResetting(false);
    refreshUsage();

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
          <AppearanceSection
            themePreference={themePreference}
            onThemePreferenceChange={onThemePreferenceChange}
            onRefreshUsage={refreshUsage}
          />

          <DataBackupSection
            isResetting={isResetting}
            canImport={canImport}
            importDisabledReason={importDisabledReason}
            dataError={dataError}
            pendingImport={pendingImport}
            importTriggerRef={importTriggerRef}
            fileInputRef={fileInputRef}
            onExportWorkspace={handleExportWorkspace}
            onFileChange={handleFileChange}
            onCancelImport={handleCancelImport}
            onConfirmImport={handleConfirmImport}
          />

          <CleanupSection
            pruningPolicy={pruningPolicy}
            pruningPreview={pruningPreview}
            canPrune={canPrune}
            pruningModeSelectRef={pruningModeSelectRef}
            onPruningModeChange={handlePruningModeChange}
            onPruningDaysChange={handlePruningDaysChange}
            onPruningGroupsChange={handlePruningGroupsChange}
            onPruneNow={handlePruneNow}
          />

          <AiAssistantSection
            effectiveAiSettings={effectiveAiSettings}
            effectiveKeyState={effectiveKeyState}
            apiKeyInputRef={apiKeyInputRef}
            apiKeyDraft={apiKeyDraft}
            showApiKey={showApiKey}
            aiKeyError={aiKeyError}
            aiKeyFeedback={aiKeyFeedback}
            historyDraft={historyDraft}
            onApiKeyDraftChange={setApiKeyDraft}
            onToggleShowApiKey={() => setShowApiKey((prev) => !prev)}
            onSaveApiKey={handleSaveApiKey}
            onClearApiKey={handleClearApiKey}
            onApplyAiSettingsPatch={applyAiSettingsPatch}
            onStorageModeChange={handleAiStorageModeChange}
            onLocalTtlChange={handleAiLocalTtlChange}
            onHistoryTurnsChange={handleHistoryTurnsChange}
            onHistoryTurnsBlur={handleHistoryTurnsBlur}
          />

          <StorageUsageSection
            usage={usage}
            isReadOnly={isReadOnly}
            canMutateStorage={canMutateStorage}
            canResetData={canResetData}
            isResetting={isResetting}
            showResetConfirm={showResetConfirm}
            actionError={actionError}
            resetTriggerRef={resetTriggerRef}
            onDeleteAllBackups={handleDeleteAllBackups}
            onDownloadBackup={handleDownloadBackup}
            onDeleteBackup={handleDeleteBackup}
            onOpenResetConfirm={handleOpenResetConfirm}
            onCancelResetConfirm={handleCancelResetConfirm}
            onConfirmReset={() => void handleConfirmReset()}
          />
        </div>
        <footer className="settings-footer">
          <span className="settings-version">Version {formattedVersion}</span>
        </footer>
      </dialog>
    </div>
  );
}

export default SettingsModal;
