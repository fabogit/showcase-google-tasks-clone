import { DEFAULT_PRUNING_POLICY, isPruningPolicy, type PruningPolicy } from "../domain/pruning";
import {
  PRUNING_POLICY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "./storageKeys";

export const MAX_BACKUP_COUNT = 3;

const BACKUP_SUFFIX_PATTERN = /^(0|[1-9]\d*)(?:-([1-9]\d*))?$/;
const utf8Encoder = new TextEncoder();

export interface ParsedBackupKey {
  readonly timestamp: number | null;
  readonly sequence: number;
}

export interface BackupEntry {
  readonly key: string;
  readonly timestamp: number | null;
  readonly sequence: number;
  readonly bytes: number;
}

export interface StorageUsageSnapshot {
  readonly available: boolean;
  readonly workspaceBytes: number;
  readonly themeBytes: number;
  readonly pruningPolicyBytes: number;
  readonly backups: readonly BackupEntry[];
  readonly totalBackupBytes: number;
  readonly totalBytes: number;
}

const UNAVAILABLE_USAGE: StorageUsageSnapshot = {
  available: false,
  workspaceBytes: 0,
  themeBytes: 0,
  pruningPolicyBytes: 0,
  backups: [],
  totalBackupBytes: 0,
  totalBytes: 0,
};

/** Approximate UTF-8 byte length of a stored string value. */
function measureUtf8Bytes(value: string | null): number {
  return value === null ? 0 : utf8Encoder.encode(value).byteLength;
}

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) {
    return storage;
  }
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function collectBackupKeys(storage: Storage): string[] {
  const keys: string[] = [];
  const length = storage.length;
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index);
    if (key !== null && key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Parses a backup storage key into its numeric timestamp and collision sequence.
 * Returns `null` when `key` does not share `WORKSPACE_V2_BACKUP_KEY_PREFIX`.
 * Malformed keys sharing the prefix never throw and return `{ timestamp: null, sequence: 0 }`.
 */
export function parseBackupKey(key: string): ParsedBackupKey | null {
  if (!key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
    return null;
  }

  const suffix = key.slice(WORKSPACE_V2_BACKUP_KEY_PREFIX.length);
  const match = BACKUP_SUFFIX_PATTERN.exec(suffix);
  if (!match) {
    return { timestamp: null, sequence: 0 };
  }

  const timestamp = Number(match[1]);
  const sequence = match[2] !== undefined ? Number(match[2]) : 0;
  if (!Number.isSafeInteger(timestamp) || !Number.isSafeInteger(sequence)) {
    return { timestamp: null, sequence: 0 };
  }

  return { timestamp, sequence };
}

/**
 * Orders backup keys newest-first numerically.
 * Valid timestamped keys strictly precede malformed (`timestamp: null`) keys.
 */
export function compareBackupKeysNewestFirst(a: string, b: string): number {
  const parsedA = parseBackupKey(a);
  const parsedB = parseBackupKey(b);
  const tsA = parsedA?.timestamp ?? null;
  const tsB = parsedB?.timestamp ?? null;

  if ((tsA !== null) !== (tsB !== null)) {
    return tsA !== null ? -1 : 1;
  }
  if (tsA !== null && tsB !== null && tsA !== tsB) {
    return tsB - tsA;
  }

  const seqA = parsedA?.sequence ?? 0;
  const seqB = parsedB?.sequence ?? 0;
  if (seqA !== seqB) {
    return seqB - seqA;
  }

  return a < b ? 1 : a > b ? -1 : 0;
}

/**
 * Removes older backup keys so at most `maxCount` remain.
 * When `preserveKey` is present, it is always kept even if its timestamp is older than others.
 */
export function pruneBackupKeys(
  storage: Storage,
  options?: { readonly maxCount?: number; readonly preserveKey?: string },
): number {
  const maxCount = Math.max(0, options?.maxCount ?? MAX_BACKUP_COUNT);
  const preserveKey = options?.preserveKey;
  const allKeys = collectBackupKeys(storage);

  let keysToDelete: string[];
  if (preserveKey !== undefined && allKeys.includes(preserveKey)) {
    const others = allKeys.filter((key) => key !== preserveKey).sort(compareBackupKeysNewestFirst);
    const keepOthers = Math.max(0, maxCount - 1);
    keysToDelete = others.slice(keepOthers);
  } else {
    keysToDelete = allKeys.sort(compareBackupKeysNewestFirst).slice(maxCount);
  }

  let deleted = 0;
  for (const key of keysToDelete) {
    storage.removeItem(key);
    deleted += 1;
  }
  return deleted;
}

/**
 * Inspects approximate UTF-8 value byte usage for workspace, theme, and recovery backup keys.
 * Returns `available: false` when storage is missing or throws (e.g. `SecurityError`).
 */
export function inspectStorageUsage(storage?: Storage | null): StorageUsageSnapshot {
  const target = resolveStorage(storage);
  if (!target) {
    return UNAVAILABLE_USAGE;
  }

  try {
    const workspaceBytes = measureUtf8Bytes(target.getItem(WORKSPACE_V2_STORAGE_KEY));
    const themeBytes = measureUtf8Bytes(target.getItem(THEME_STORAGE_KEY));
    const pruningPolicyBytes = measureUtf8Bytes(target.getItem(PRUNING_POLICY_STORAGE_KEY));
    const backupKeys = collectBackupKeys(target).sort(compareBackupKeysNewestFirst);

    let totalBackupBytes = 0;
    const backups: BackupEntry[] = backupKeys.map((key) => {
      const parsed = parseBackupKey(key);
      const bytes = measureUtf8Bytes(target.getItem(key));
      totalBackupBytes += bytes;
      return {
        key,
        timestamp: parsed?.timestamp ?? null,
        sequence: parsed?.sequence ?? 0,
        bytes,
      };
    });

    return {
      available: true,
      workspaceBytes,
      themeBytes,
      pruningPolicyBytes,
      backups,
      totalBackupBytes,
      totalBytes: workspaceBytes + themeBytes + pruningPolicyBytes + totalBackupBytes,
    };
  } catch {
    return UNAVAILABLE_USAGE;
  }
}

/** Reads the raw payload of a backup key after validating its prefix. */
export function readBackupPayload(key: string, storage?: Storage | null): string | null {
  if (!key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
    return null;
  }
  const target = resolveStorage(storage);
  if (!target) {
    return null;
  }
  try {
    return target.getItem(key);
  } catch {
    return null;
  }
}

/** Deletes a single backup key after validating its prefix. Returns `true` when deleted. */
export function deleteBackupKey(key: string, storage?: Storage | null): boolean {
  if (!key.startsWith(WORKSPACE_V2_BACKUP_KEY_PREFIX)) {
    return false;
  }
  const target = resolveStorage(storage);
  if (!target) {
    return false;
  }
  try {
    if (target.getItem(key) === null) {
      return false;
    }
    target.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Deletes all recovery backup keys and returns how many were removed. */
export function deleteAllBackups(storage?: Storage | null): number {
  const target = resolveStorage(storage);
  if (!target) {
    return 0;
  }
  try {
    const keys = collectBackupKeys(target);
    for (const key of keys) {
      target.removeItem(key);
    }
    return keys.length;
  } catch {
    return 0;
  }
}

/** Removes the persisted theme preference key safely. */
export function clearThemePreference(storage?: Storage | null): boolean {
  const target = resolveStorage(storage);
  if (!target) {
    return false;
  }
  try {
    target.removeItem(THEME_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** Reads and validates the persisted pruning policy, falling back to `DEFAULT_PRUNING_POLICY`. */
export function readPruningPolicy(storage?: Storage | null): PruningPolicy {
  const target = resolveStorage(storage);
  if (!target) {
    return DEFAULT_PRUNING_POLICY;
  }
  try {
    const raw = target.getItem(PRUNING_POLICY_STORAGE_KEY);
    if (raw === null) {
      return DEFAULT_PRUNING_POLICY;
    }
    const parsed: unknown = JSON.parse(raw);
    return isPruningPolicy(parsed) ? parsed : DEFAULT_PRUNING_POLICY;
  } catch {
    return DEFAULT_PRUNING_POLICY;
  }
}

/** Validates and persists the pruning policy safely (explicitly writing `{ mode: "off" }`). */
export function writePruningPolicy(policy: PruningPolicy, storage?: Storage | null): boolean {
  if (!isPruningPolicy(policy)) {
    return false;
  }
  const target = resolveStorage(storage);
  if (!target) {
    return false;
  }
  try {
    target.setItem(PRUNING_POLICY_STORAGE_KEY, JSON.stringify(policy));
    return true;
  } catch {
    return false;
  }
}

/** Removes the persisted pruning policy key safely. */
export function clearPruningPolicy(storage?: Storage | null): boolean {
  const target = resolveStorage(storage);
  if (!target) {
    return false;
  }
  try {
    target.removeItem(PRUNING_POLICY_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
