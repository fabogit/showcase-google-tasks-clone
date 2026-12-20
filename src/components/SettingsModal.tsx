import { useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { THEME_STORAGE_KEY, isThemePreference, type ThemePreference } from "../hooks/useTheme";
import { WORKSPACE_V2_STORAGE_KEY } from "../storage/storageKeys";
import {
  deleteAllBackups,
  deleteBackupKey,
  inspectStorageUsage,
  readBackupPayload,
  type StorageUsageSnapshot,
} from "../storage/storageMaintenance";
import type { PersistenceStatus } from "../storage/TaskRepository";
import { CloseIcon, DownloadIcon, TrashIcon } from "./Icons";

export interface SettingsModalProps {
  readonly themePreference: ThemePreference;
  readonly onThemePreferenceChange: (theme: ThemePreference) => void;
  readonly persistence: PersistenceStatus;
  readonly isHydrating: boolean;
  readonly onResetAllData: () => Promise<boolean>;
  readonly onClose: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly storage?: Storage | null;
}

const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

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

function sanitizeDownloadFilename(backupKey: string): string {
  const safeBase = backupKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safeBase}.json`;
}

/**
 * Triggers a JSON download for a recovery backup payload.
 * Kept outside React components because React Compiler does not analyze `try`/`finally` without `catch`.
 */
function downloadBackupFile(backupKey: string, payload: string): boolean {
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
    link.download = sanitizeDownloadFilename(backupKey);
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

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(
    (element) => !element.hasAttribute("hidden") && element.closest("[hidden], [inert]") === null,
  );
}

/**
 * Unified accessible Settings dialog organized in independent sections
 * so future features (e.g. Data & Backup, Cleanup) can be added cleanly.
 */
export function SettingsModal({
  themePreference,
  onThemePreferenceChange,
  persistence,
  isHydrating,
  onResetAllData,
  onClose,
  returnFocusRef,
  storage,
}: SettingsModalProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const resetTriggerRef = useRef<HTMLButtonElement>(null);
  const shouldRefocusResetTriggerRef = useRef(false);
  const shouldRecoverFocusRef = useRef(false);
  const shouldFocusCloseRef = useRef(false);
  const isResettingRef = useRef(false);

  const [usage, setUsage] = useState<StorageUsageSnapshot>(() => inspectStorageUsage(storage));
  const [isConfirmingReset, setIsConfirmingReset] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isReadOnly = persistence === "disabled";
  const canMutateStorage = usage.available && !isReadOnly && !isResetting;
  const canResetData = canMutateStorage && !isHydrating;
  const showResetConfirm = isConfirmingReset && !isHydrating && !isReadOnly && usage.available;

  const refreshUsage = () => {
    setUsage(inspectStorageUsage(storage));
  };

  const closeAndReturnFocus = () => {
    if (isResettingRef.current) {
      return;
    }
    onClose();
    returnFocusRef?.current?.focus();
  };

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!showResetConfirm && shouldRefocusResetTriggerRef.current) {
      shouldRefocusResetTriggerRef.current = false;
      resetTriggerRef.current?.focus();
    }
  }, [showResetConfirm]);

  useEffect(() => {
    if (shouldRecoverFocusRef.current) {
      shouldRecoverFocusRef.current = false;
      const dialog = dialogRef.current;
      if (dialog && !dialog.contains(document.activeElement)) {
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
    const handleStorage = () => {
      setUsage(inspectStorageUsage(storage));
    };
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("storage", handleStorage);
    };
  }, [storage]);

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
  }, [onClose, returnFocusRef, showResetConfirm]);

  const handleDownloadBackup = (backupKey: string) => {
    setActionError(null);
    const payload = readBackupPayload(backupKey, storage);
    if (payload === null) {
      refreshUsage();
      return;
    }
    const started = downloadBackupFile(backupKey, payload);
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
    shouldRecoverFocusRef.current = true;
    deleteAllBackups(storage);
    refreshUsage();
  };

  const handleConfirmReset = async () => {
    if (!canResetData || isResettingRef.current) {
      return;
    }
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
    refreshUsage();

    if (didReset) {
      shouldFocusCloseRef.current = true;
      setIsConfirmingReset(false);
    } else {
      setActionError(
        "Reset failed. Your existing workspace data, theme preference, and recovery backups were left untouched.",
      );
    }
  };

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
                    refreshUsage();
                  }
                }}
              >
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </div>
          </section>

          <section className="settings-modal-section" aria-labelledby="settings-storage-heading">
            <h3 id="settings-storage-heading">Storage &amp; Maintenance</h3>
            <p className="settings-section-note">
              Approximate UTF-8 value sizes stored in browser <code>localStorage</code> (excludes
              browser HTTP cache).
            </p>

            {isReadOnly ? (
              <output className="settings-notice settings-notice--warning">
                Storage is in read-only mode for this session. You can still download existing
                recovery backups, but deleting backups and resetting data are disabled.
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
                Permanently erase all tasks, lists, recovery backups, and theme preference.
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
                    setActionError(null);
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
      </dialog>
    </div>
  );
}
