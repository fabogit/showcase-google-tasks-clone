import type { ChangeEvent, ReactElement, RefObject } from "react";
import { pluralize } from "../../utils/pluralize";
import { formatIsoTimestamp, type PendingImportPreview } from "./shared";

export interface DataBackupSectionProps {
  readonly isResetting: boolean;
  readonly canImport: boolean;
  readonly importDisabledReason: string | null;
  readonly dataError: string | null;
  readonly pendingImport: PendingImportPreview | null;
  readonly importTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly onExportWorkspace: () => void;
  readonly onFileChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly onCancelImport: () => void;
  readonly onConfirmImport: () => void;
}

export function DataBackupSection({
  isResetting,
  canImport,
  importDisabledReason,
  dataError,
  pendingImport,
  importTriggerRef,
  fileInputRef,
  onExportWorkspace,
  onFileChange,
  onCancelImport,
  onConfirmImport,
}: DataBackupSectionProps): ReactElement {
  return (
    <section className="settings-modal-section" aria-labelledby="settings-data-backup-heading">
      <h3 id="settings-data-backup-heading">Data &amp; Backup</h3>
      <p className="settings-section-note">
        Export your workspace as a schema v2 JSON backup, or import a backup file (max 4 MB, up to
        200 lists and 10,000 tasks; legacy v1 arrays are not supported). Importing replaces the
        current workspace with one-click Undo.
      </p>

      <div className="settings-actions-row">
        <button
          type="button"
          className="btn-secondary"
          onClick={onExportWorkspace}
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
          onChange={onFileChange}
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
              onClick={onCancelImport}
              disabled={isResetting}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={onConfirmImport}
              disabled={!canImport}
              aria-describedby={importDisabledReason ? "settings-import-disabled-note" : undefined}
            >
              Confirm import
            </button>
          </div>
        </section>
      ) : null}
    </section>
  );
}
