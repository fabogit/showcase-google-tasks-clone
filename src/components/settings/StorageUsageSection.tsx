import type { ReactElement, RefObject } from "react";
import {
  PRUNING_POLICY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  WORKSPACE_V2_STORAGE_KEY,
} from "../../storage/storageKeys";
import type { StorageUsageSnapshot } from "../../storage/storageMaintenance";
import { DownloadIcon, TrashIcon } from "../Icons";
import { formatBackupTimestamp, formatBytes } from "./shared";

export interface StorageUsageSectionProps {
  readonly usage: StorageUsageSnapshot;
  readonly isReadOnly: boolean;
  readonly canMutateStorage: boolean;
  readonly canResetData: boolean;
  readonly isResetting: boolean;
  readonly showResetConfirm: boolean;
  readonly actionError: string | null;
  readonly resetTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onDeleteAllBackups: () => void;
  readonly onDownloadBackup: (backupKey: string) => void;
  readonly onDeleteBackup: (backupKey: string) => void;
  readonly onOpenResetConfirm: () => void;
  readonly onCancelResetConfirm: () => void;
  readonly onConfirmReset: () => void;
}

export function StorageUsageSection({
  usage,
  isReadOnly,
  canMutateStorage,
  canResetData,
  isResetting,
  showResetConfirm,
  actionError,
  resetTriggerRef,
  onDeleteAllBackups,
  onDownloadBackup,
  onDeleteBackup,
  onOpenResetConfirm,
  onCancelResetConfirm,
  onConfirmReset,
}: StorageUsageSectionProps): ReactElement {
  return (
    <section className="settings-modal-section" aria-labelledby="settings-storage-heading">
      <h3 id="settings-storage-heading">Storage &amp; Maintenance</h3>
      <p className="settings-section-note">
        Approximate UTF-8 value sizes stored in browser <code>localStorage</code> (excludes browser
        HTTP cache).
      </p>

      {isReadOnly && usage.available ? (
        <p className="settings-notice settings-notice--warning" role="note">
          Storage is in read-only mode for this session. You can still export or inspect JSON
          backups and download existing recovery backups, but applying imports, pruning, deleting
          backups, and resetting data are disabled.
        </p>
      ) : null}

      {!usage.available ? (
        <p className="settings-notice settings-notice--warning" role="note">
          Browser local storage is unavailable or blocked. Storage inspection and maintenance
          actions are disabled.
        </p>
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
                onClick={onDeleteAllBackups}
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
                      <span className="settings-backup-detail">{formatBytes(backup.bytes)}</span>
                    </div>
                    <div className="settings-backup-actions">
                      <button
                        type="button"
                        className="icon-button icon-button-sm"
                        onClick={() => onDownloadBackup(backup.key)}
                        aria-label={`Download backup from ${formatBackupTimestamp(backup.timestamp)}`}
                        title="Download backup"
                      >
                        <DownloadIcon />
                      </button>
                      <button
                        type="button"
                        className="icon-button icon-button-sm delete-icon-button"
                        onClick={() => onDeleteBackup(backup.key)}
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
          Permanently erase all tasks, lists, recovery backups, theme preference, pruning policy,
          and AI assistant settings and API key.
        </p>

        {showResetConfirm ? (
          <section className="settings-confirm-panel" aria-label="Confirm reset">
            <p className="settings-confirm-text">
              This action is irreversible and removes your data across all open tabs. Download any
              recovery backups you want to keep before continuing.
            </p>
            <div className="settings-confirm-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={onCancelResetConfirm}
                disabled={isResetting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={onConfirmReset}
                disabled={isResetting}
              >
                {isResetting ? "Resetting…" : "Confirm reset"}
              </button>
            </div>
          </section>
        ) : (
          <button
            ref={resetTriggerRef}
            type="button"
            className="btn-danger"
            onClick={onOpenResetConfirm}
            disabled={!canResetData}
          >
            Reset all data
          </button>
        )}
      </div>
    </section>
  );
}
