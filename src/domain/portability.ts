import { isRecord } from "../utils/isRecord";
import { isCalendarDate, toCalendarDate } from "./calendarDate";
import {
  isNewerSchemaVersion,
  parseWorkspaceSnapshotV2,
  parseWorkspaceSnapshotV2WithDiagnostics,
} from "./schema";
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceSnapshotV2 } from "./types";

export const BACKUP_ENVELOPE_FORMAT = "google-tasks-clone-backup" as const;
export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
export const MAX_IMPORT_LISTS = 200;
export const MAX_IMPORT_TASKS = 10_000;

const STRICT_ISO_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const utf8Encoder = new TextEncoder();

export interface WorkspaceBackupEnvelope {
  readonly format: typeof BACKUP_ENVELOPE_FORMAT;
  readonly schemaVersion: typeof WORKSPACE_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly workspace: WorkspaceSnapshotV2;
}

export type ImportWorkspaceResult =
  | {
      readonly ok: true;
      readonly snapshot: WorkspaceSnapshotV2;
      readonly warnings: readonly string[];
      readonly exportedAt: string | null;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

function resolveValidDate(exportedAtMs: number): Date {
  if (typeof exportedAtMs !== "number" || !Number.isFinite(exportedAtMs)) {
    throw new Error("Export timestamp must be a finite number.");
  }
  const date = new Date(exportedAtMs);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Export timestamp is outside the valid Date range.");
  }
  return date;
}

function isValidIsoDateTime(value: unknown): value is string {
  if (typeof value !== "string" || !STRICT_ISO_DATETIME_PATTERN.test(value)) {
    return false;
  }
  const datePrefix = value.slice(0, 10);
  if (!isCalendarDate(datePrefix)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

/**
 * Formats a timezone-safe local filename (`google-tasks-clone-backup-YYYY-MM-DD.json`)
 * after guarding against non-finite or out-of-range timestamps.
 */
export function formatBackupExportFilename(exportedAtMs: number = Date.now()): string {
  const date = resolveValidDate(exportedAtMs);
  return `${BACKUP_ENVELOPE_FORMAT}-${toCalendarDate(date)}.json`;
}

/**
 * Serializes a v2 workspace snapshot inside a versioned backup envelope JSON string.
 */
export function exportWorkspaceBackup(
  workspace: WorkspaceSnapshotV2,
  exportedAtMs: number = Date.now(),
): string {
  const date = resolveValidDate(exportedAtMs);
  const envelope: WorkspaceBackupEnvelope = {
    format: BACKUP_ENVELOPE_FORMAT,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    exportedAt: date.toISOString(),
    workspace,
  };
  return JSON.stringify(envelope, null, 2);
}

/**
 * Validates and imports a backup JSON string (either a versioned backup envelope or a raw
 * `WorkspaceSnapshotV2`). Legacy v1 arrays and newer schema versions are strictly rejected.
 * Never drops, promotes, reopens, or clamps entries silently: every repair is returned in `warnings`.
 */
export function importWorkspaceBackup(rawText: string): ImportWorkspaceResult {
  // Two-stage size guard: reject oversized strings before trimming or allocating a UTF-8 buffer,
  // then verify exact UTF-8 byte length for multi-byte input.
  if (rawText.length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Backup file exceeds the 4 MB size limit." };
  }
  if (rawText.trim().length === 0) {
    return { ok: false, error: "Backup file is empty." };
  }
  if (utf8Encoder.encode(rawText).byteLength > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Backup file exceeds the 4 MB size limit." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "Backup file contains invalid JSON." };
  }

  if (Array.isArray(parsed)) {
    return {
      ok: false,
      error: "Legacy v1 array backups are not supported. Please provide a schema v2 backup.",
    };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: "Backup file must contain a JSON object." };
  }

  let workspaceCandidate: unknown;
  let exportedAt: string | null = null;

  if ("format" in parsed) {
    if (parsed.format !== BACKUP_ENVELOPE_FORMAT) {
      return { ok: false, error: "Unrecognized backup file format." };
    }
    if (isNewerSchemaVersion(parsed)) {
      return {
        ok: false,
        error: "Backup was created by a newer version of the app and cannot be imported.",
      };
    }
    if (parsed.schemaVersion !== WORKSPACE_SCHEMA_VERSION) {
      return {
        ok: false,
        error: `Unsupported backup schema version. Expected schema version ${WORKSPACE_SCHEMA_VERSION}.`,
      };
    }
    if (!isValidIsoDateTime(parsed.exportedAt)) {
      return { ok: false, error: "Backup metadata contains an invalid export timestamp." };
    }
    workspaceCandidate = parsed.workspace;
    exportedAt = parsed.exportedAt;
  } else {
    if (isNewerSchemaVersion(parsed)) {
      return {
        ok: false,
        error: "Backup was created by a newer version of the app and cannot be imported.",
      };
    }
    workspaceCandidate = parsed;
  }

  if (isNewerSchemaVersion(workspaceCandidate)) {
    return {
      ok: false,
      error: "Backup was created by a newer version of the app and cannot be imported.",
    };
  }

  if (isRecord(workspaceCandidate)) {
    if (
      Array.isArray(workspaceCandidate.lists) &&
      workspaceCandidate.lists.length > MAX_IMPORT_LISTS
    ) {
      return {
        ok: false,
        error: `Backup exceeds the maximum of ${MAX_IMPORT_LISTS} lists (received ${workspaceCandidate.lists.length}).`,
      };
    }
    if (
      Array.isArray(workspaceCandidate.tasks) &&
      workspaceCandidate.tasks.length > MAX_IMPORT_TASKS
    ) {
      return {
        ok: false,
        error: `Backup exceeds the maximum of ${MAX_IMPORT_TASKS} tasks (received ${workspaceCandidate.tasks.length}).`,
      };
    }
  }

  const diagnostics = parseWorkspaceSnapshotV2WithDiagnostics(workspaceCandidate, {
    enforceLengthLimits: true,
  });

  if (diagnostics.snapshot === null || diagnostics.snapshot.lists.length === 0) {
    const detail = diagnostics.warnings.length > 0 ? ` (${diagnostics.warnings.join(" ")})` : "";
    return {
      ok: false,
      error: `Backup does not contain a valid schema v2 workspace with at least one list.${detail}`,
    };
  }

  const verified = parseWorkspaceSnapshotV2(diagnostics.snapshot);
  if (verified === null || verified.lists.length === 0) {
    return {
      ok: false,
      error: "Backup failed schema v2 validation after sanitization.",
    };
  }

  return {
    ok: true,
    snapshot: verified,
    warnings: diagnostics.warnings,
    exportedAt,
  };
}
