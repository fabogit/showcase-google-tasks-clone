import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
} from "../storage/storageKeys";
import { isRecord } from "../utils/isRecord";

export type ApiKeyStorageMode = "session" | "memory" | "local";

export type LocalKeyTtl = "24h" | "7d" | "30d";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const LOCAL_KEY_TTL_MS: Readonly<Record<LocalKeyTtl, number>> = {
  "24h": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
};

export const DEFAULT_KEY_STORAGE_MODE: ApiKeyStorageMode = "session";
export const DEFAULT_LOCAL_KEY_TTL: LocalKeyTtl = "7d";

export type KeySaveResult =
  | {
      readonly ok: true;
      readonly mode: ApiKeyStorageMode;
      readonly expiresAt: number | null;
      readonly persisted: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface KeyStoreState {
  readonly mode: ApiKeyStorageMode;
  readonly hasKey: boolean;
  readonly ttl: LocalKeyTtl;
  readonly expiresAt: number | null;
}

export interface SaveKeyOptions {
  readonly mode?: ApiKeyStorageMode;
  readonly ttl?: LocalKeyTtl;
}

export interface SetModeOptions {
  readonly ttl?: LocalKeyTtl;
}

export interface KeyStore {
  getKey(): string | null;
  saveKey(rawKey: string, options?: SaveKeyOptions): KeySaveResult;
  setMode(mode: ApiKeyStorageMode, options?: SetModeOptions): KeyStoreState;
  clearKey(): void;
  getMode(): ApiKeyStorageMode;
  getKeyVersion(): number;
  getState(): KeyStoreState;
}

export interface KeyStoreOptions {
  readonly sessionStorage?: Storage | null;
  readonly localStorage?: Storage | null;
  readonly now?: () => number;
  readonly initialMode?: ApiKeyStorageMode;
  readonly initialTtl?: LocalKeyTtl;
}

interface ParsedSessionRecord {
  readonly apiKey: string;
}

interface ParsedLocalRecord {
  readonly apiKey: string;
  readonly savedAt: number;
  readonly expiresAt: number;
  readonly ttl: LocalKeyTtl;
}

export function isLocalKeyTtl(value: unknown): value is LocalKeyTtl {
  return value === "24h" || value === "7d" || value === "30d";
}

function resolveDefaultStorage(getter: () => Storage | undefined): Storage | null {
  try {
    const storage = getter();
    return storage ?? null;
  } catch {
    return null;
  }
}

function safeGetItem(storage: Storage | null, key: string): string | null {
  if (!storage) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(storage: Storage | null, key: string, value: string): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveItem(storage: Storage | null, key: string): void {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage SecurityError or unavailable quota failures during cleanup.
  }
}

function parseSessionRecord(raw: string): ParsedSessionRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.apiKey !== "string") {
    return null;
  }

  const trimmed = parsed.apiKey.trim();
  if (trimmed.length === 0) {
    return null;
  }

  return { apiKey: trimmed };
}

function parseLocalRecord(raw: string): ParsedLocalRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.apiKey !== "string" ||
    typeof parsed.savedAt !== "number" ||
    !Number.isFinite(parsed.savedAt) ||
    typeof parsed.expiresAt !== "number" ||
    !Number.isFinite(parsed.expiresAt) ||
    parsed.expiresAt <= parsed.savedAt ||
    !isLocalKeyTtl(parsed.ttl)
  ) {
    return null;
  }

  const trimmed = parsed.apiKey.trim();
  if (trimmed.length === 0) {
    return null;
  }

  return {
    apiKey: trimmed,
    savedAt: parsed.savedAt,
    expiresAt: parsed.expiresAt,
    ttl: parsed.ttl,
  };
}

/**
 * Creates a client-side BYOK API key store supporting three storage modes:
 * - `"session"` (default): RAM mirror backed by `sessionStorage`.
 * - `"memory"`: RAM only; never written to Web Storage.
 * - `"local"`: opt-in `localStorage` persistence with a bounded TTL (`"24h" | "7d" | "30d"`).
 *
 * Security note: Client-side TTL in `localStorage` is operational hygiene to limit accidental
 * persistence on shared machines. It is NOT protection against XSS attacks; any script executing
 * in the page origin can read Web Storage and RAM.
 */
export function createKeyStore(options: KeyStoreOptions = {}): KeyStore {
  const sessionStorageRef =
    options.sessionStorage !== undefined
      ? options.sessionStorage
      : resolveDefaultStorage(() => globalThis.sessionStorage);
  const localStorageRef =
    options.localStorage !== undefined
      ? options.localStorage
      : resolveDefaultStorage(() => globalThis.localStorage);
  const now = options.now ?? Date.now;

  let mode: ApiKeyStorageMode = options.initialMode ?? DEFAULT_KEY_STORAGE_MODE;
  let ttl: LocalKeyTtl = options.initialTtl ?? DEFAULT_LOCAL_KEY_TTL;
  let memoryKey: string | null = null;
  let memoryExpiresAt: number | null = null;
  let persistedInActiveTier = false;
  let keyVersion = 0;

  function wipeSession(): void {
    safeRemoveItem(sessionStorageRef, AI_API_KEY_SESSION_STORAGE_KEY);
  }

  function wipeLocal(): void {
    safeRemoveItem(localStorageRef, AI_API_KEY_LOCAL_STORAGE_KEY);
  }

  type ReadOutcome<T> =
    | { readonly status: "hit"; readonly record: T }
    | { readonly status: "missing" }
    | { readonly status: "invalid" };

  function readSessionRecord(): ReadOutcome<ParsedSessionRecord> {
    const raw = safeGetItem(sessionStorageRef, AI_API_KEY_SESSION_STORAGE_KEY);
    if (raw === null) {
      return { status: "missing" };
    }
    const parsed = parseSessionRecord(raw);
    if (!parsed) {
      wipeSession();
      return { status: "invalid" };
    }
    return { status: "hit", record: parsed };
  }

  function readLocalRecord(): ReadOutcome<ParsedLocalRecord> {
    const raw = safeGetItem(localStorageRef, AI_API_KEY_LOCAL_STORAGE_KEY);
    if (raw === null) {
      return { status: "missing" };
    }
    const parsed = parseLocalRecord(raw);
    if (!parsed) {
      wipeLocal();
      return { status: "invalid" };
    }
    if (now() >= parsed.expiresAt) {
      wipeLocal();
      return { status: "invalid" };
    }
    return { status: "hit", record: parsed };
  }

  function writeSessionRecord(apiKey: string): boolean {
    return safeSetItem(
      sessionStorageRef,
      AI_API_KEY_SESSION_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey }),
    );
  }

  function writeLocalRecord(
    apiKey: string,
    selectedTtl: LocalKeyTtl,
  ): {
    readonly expiresAt: number;
    readonly persisted: boolean;
  } {
    const savedAt = now();
    const expiresAt = savedAt + LOCAL_KEY_TTL_MS[selectedTtl];
    const persisted = safeSetItem(
      localStorageRef,
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey, savedAt, expiresAt, ttl: selectedTtl }),
    );
    return { expiresAt, persisted };
  }

  function initialize(): void {
    const sessionOutcome = readSessionRecord();
    const localOutcome = readLocalRecord();
    const sessionRecord = sessionOutcome.status === "hit" ? sessionOutcome.record : null;
    const localRecord = localOutcome.status === "hit" ? localOutcome.record : null;

    if (options.initialMode === "memory") {
      mode = "memory";
      memoryKey = null;
      memoryExpiresAt = null;
      persistedInActiveTier = false;
      wipeSession();
      return;
    }

    if (options.initialMode === "session") {
      mode = "session";
      if (sessionRecord) {
        memoryKey = sessionRecord.apiKey;
        memoryExpiresAt = null;
        persistedInActiveTier = true;
      }
      return;
    }

    if (options.initialMode === "local") {
      mode = "local";
      wipeSession();
      if (localRecord) {
        memoryKey = localRecord.apiKey;
        memoryExpiresAt = localRecord.expiresAt;
        ttl = localRecord.ttl;
        persistedInActiveTier = true;
      }
      return;
    }

    if (sessionRecord) {
      mode = "session";
      memoryKey = sessionRecord.apiKey;
      memoryExpiresAt = null;
      persistedInActiveTier = true;
      return;
    }

    if (localRecord) {
      mode = "local";
      memoryKey = localRecord.apiKey;
      memoryExpiresAt = localRecord.expiresAt;
      ttl = localRecord.ttl;
      persistedInActiveTier = true;
    }
  }

  initialize();

  function getKey(): string | null {
    if (mode === "memory") {
      return memoryKey;
    }

    if (mode === "session") {
      const outcome = readSessionRecord();
      if (outcome.status === "hit") {
        if (memoryKey !== null && memoryKey !== outcome.record.apiKey) {
          keyVersion += 1;
        }
        memoryKey = outcome.record.apiKey;
        memoryExpiresAt = null;
        persistedInActiveTier = true;
        return outcome.record.apiKey;
      }
      if (outcome.status === "invalid" || persistedInActiveTier) {
        if (memoryKey !== null) {
          keyVersion += 1;
        }
        memoryKey = null;
        memoryExpiresAt = null;
        persistedInActiveTier = false;
        return null;
      }
      return memoryKey;
    }

    const outcome = readLocalRecord();
    if (outcome.status === "hit") {
      if (memoryKey !== null && memoryKey !== outcome.record.apiKey) {
        keyVersion += 1;
      }
      memoryKey = outcome.record.apiKey;
      memoryExpiresAt = outcome.record.expiresAt;
      ttl = outcome.record.ttl;
      persistedInActiveTier = true;
      return outcome.record.apiKey;
    }

    if (outcome.status === "invalid" || persistedInActiveTier) {
      if (memoryKey !== null) {
        keyVersion += 1;
      }
      memoryKey = null;
      memoryExpiresAt = null;
      persistedInActiveTier = false;
      return null;
    }

    if (memoryExpiresAt !== null && now() >= memoryExpiresAt) {
      if (memoryKey !== null) {
        keyVersion += 1;
      }
      memoryKey = null;
      memoryExpiresAt = null;
      return null;
    }

    return memoryKey;
  }

  function saveKey(rawKey: string, saveOptions?: SaveKeyOptions): KeySaveResult {
    const trimmed = rawKey.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: "API key cannot be empty." };
    }

    const nextMode = saveOptions?.mode ?? mode;
    const nextTtl = saveOptions?.ttl ?? ttl;

    mode = nextMode;
    ttl = nextTtl;
    memoryKey = trimmed;
    keyVersion += 1;

    if (nextMode === "memory") {
      memoryExpiresAt = null;
      persistedInActiveTier = false;
      wipeSession();
      wipeLocal();
      return { ok: true, mode: nextMode, expiresAt: null, persisted: false };
    }

    if (nextMode === "session") {
      memoryExpiresAt = null;
      wipeLocal();
      const persisted = writeSessionRecord(trimmed);
      if (!persisted) {
        // Prevent a stale persisted key from shadowing the new RAM key on the next read.
        wipeSession();
      }
      persistedInActiveTier = persisted;
      return { ok: true, mode: nextMode, expiresAt: null, persisted };
    }

    wipeSession();
    const { expiresAt, persisted } = writeLocalRecord(trimmed, nextTtl);
    if (!persisted) {
      wipeLocal();
    }
    memoryExpiresAt = expiresAt;
    persistedInActiveTier = persisted;
    return { ok: true, mode: nextMode, expiresAt, persisted };
  }

  function setMode(nextMode: ApiKeyStorageMode, modeOptions?: SetModeOptions): KeyStoreState {
    const currentKey = getKey();
    const nextTtl = modeOptions?.ttl ?? ttl;

    mode = nextMode;
    ttl = nextTtl;

    if (nextMode === "memory") {
      memoryExpiresAt = null;
      persistedInActiveTier = false;
      wipeSession();
      wipeLocal();
      return getState();
    }

    if (nextMode === "session") {
      memoryExpiresAt = null;
      wipeLocal();
      if (currentKey !== null) {
        const persisted = writeSessionRecord(currentKey);
        if (!persisted) {
          wipeSession();
        }
        persistedInActiveTier = persisted;
      } else {
        persistedInActiveTier = false;
        wipeSession();
      }
      return getState();
    }

    wipeSession();
    if (currentKey !== null) {
      const { expiresAt, persisted } = writeLocalRecord(currentKey, nextTtl);
      if (!persisted) {
        wipeLocal();
      }
      memoryExpiresAt = expiresAt;
      persistedInActiveTier = persisted;
    } else {
      memoryExpiresAt = null;
      persistedInActiveTier = false;
      wipeLocal();
    }

    return getState();
  }

  function clearKey(): void {
    const hadKey =
      memoryKey !== null ||
      readSessionRecord().status === "hit" ||
      readLocalRecord().status === "hit";
    if (hadKey) {
      keyVersion += 1;
    }
    memoryKey = null;
    memoryExpiresAt = null;
    persistedInActiveTier = false;
    wipeSession();
    wipeLocal();
  }

  function getMode(): ApiKeyStorageMode {
    return mode;
  }

  function getKeyVersion(): number {
    return keyVersion;
  }

  function getState(): KeyStoreState {
    const activeKey = getKey();
    return {
      mode,
      hasKey: activeKey !== null,
      ttl,
      expiresAt: mode === "local" && activeKey !== null ? memoryExpiresAt : null,
    };
  }

  return {
    getKey,
    saveKey,
    setMode,
    clearKey,
    getMode,
    getKeyVersion,
    getState,
  };
}
