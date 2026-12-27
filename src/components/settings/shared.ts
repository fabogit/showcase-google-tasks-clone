import type { KeyStoreState } from "../../ai/keyStore";
import type { WorkspaceSnapshotV2 } from "../../domain/types";

export interface PendingImportPreview {
  readonly fileName: string;
  readonly snapshot: WorkspaceSnapshotV2;
  readonly warnings: readonly string[];
  readonly exportedAt: string | null;
}

export const PRUNING_DAY_PRESETS: readonly number[] = [7, 30, 90, 365];
export const PRUNING_GROUP_PRESETS: readonly number[] = [20, 50, 100, 200];
export const DEFAULT_PRUNING_DAYS = 30;
export const DEFAULT_PRUNING_GROUPS = 50;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatBackupTimestamp(timestamp: number | null): string {
  if (timestamp === null) {
    return "Unknown date";
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }
  return date.toLocaleString();
}

export function formatIsoTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
}

export function sanitizeDownloadFilename(backupKey: string): string {
  const safeBase = backupKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safeBase}.json`;
}

/**
 * Triggers a JSON download with automatic object URL cleanup.
 * Kept outside React components because React Compiler does not analyze `try`/`finally` without `catch`.
 */
export function downloadJsonFile(filename: string, payload: string): boolean {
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

export async function readFileTextSafe(file: File): Promise<string | null> {
  try {
    return await file.text();
  } catch {
    return null;
  }
}

export function buildPresetOptions(presets: readonly number[], current: number): number[] {
  if (presets.includes(current)) {
    return [...presets];
  }
  return [...presets, current].sort((a, b) => a - b);
}

export function formatKeyStatusBadge(state: KeyStoreState): string {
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
