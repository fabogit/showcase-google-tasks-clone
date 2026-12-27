import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_MAX_HISTORY_TURNS } from "../ai/constants";
import {
  DEFAULT_KEY_STORAGE_MODE,
  DEFAULT_LOCAL_KEY_TTL,
  isLocalKeyTtl,
  type ApiKeyStorageMode,
  type LocalKeyTtl,
} from "../ai/keyStore";
import { DEFAULT_GEMINI_MODEL, isGeminiModelId, type GeminiModelId } from "../ai/transport";
import { AI_SETTINGS_STORAGE_KEY } from "../storage/storageKeys";
import { isRecord } from "../utils/isRecord";

export { isLocalKeyTtl };

export const MIN_AI_HISTORY_TURNS = 1;
export const MAX_AI_HISTORY_TURNS = 20;
export const DEFAULT_AI_HISTORY_TURNS = DEFAULT_MAX_HISTORY_TURNS;

export interface AiSettings {
  readonly model: GeminiModelId;
  readonly storageMode: ApiKeyStorageMode;
  readonly localTtl: LocalKeyTtl;
  readonly maxHistoryTurns: number;
}

export type AiSettingsPatch = Partial<AiSettings>;

export const DEFAULT_AI_SETTINGS: AiSettings = {
  model: DEFAULT_GEMINI_MODEL,
  storageMode: DEFAULT_KEY_STORAGE_MODE,
  localTtl: DEFAULT_LOCAL_KEY_TTL,
  maxHistoryTurns: DEFAULT_AI_HISTORY_TURNS,
};

export function isApiKeyStorageMode(value: unknown): value is ApiKeyStorageMode {
  return value === "session" || value === "memory" || value === "local";
}

export function clampHistoryTurns(value: number): number {
  const truncated = Math.trunc(value);
  return Math.min(MAX_AI_HISTORY_TURNS, Math.max(MIN_AI_HISTORY_TURNS, truncated));
}

function parseAiSettingsPayload(raw: string | null): AiSettings {
  if (raw === null) {
    return DEFAULT_AI_SETTINGS;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_AI_SETTINGS;
  }

  if (!isRecord(parsed)) {
    return DEFAULT_AI_SETTINGS;
  }

  const model = isGeminiModelId(parsed.model) ? parsed.model : DEFAULT_AI_SETTINGS.model;
  const storageMode = isApiKeyStorageMode(parsed.storageMode)
    ? parsed.storageMode
    : DEFAULT_AI_SETTINGS.storageMode;
  const localTtl = isLocalKeyTtl(parsed.localTtl) ? parsed.localTtl : DEFAULT_AI_SETTINGS.localTtl;
  const maxHistoryTurns =
    typeof parsed.maxHistoryTurns === "number" && Number.isFinite(parsed.maxHistoryTurns)
      ? clampHistoryTurns(parsed.maxHistoryTurns)
      : DEFAULT_AI_SETTINGS.maxHistoryTurns;

  return {
    model,
    storageMode,
    localTtl,
    maxHistoryTurns,
  };
}

export function readStoredAiSettings(): AiSettings {
  try {
    if (typeof localStorage === "undefined") {
      return DEFAULT_AI_SETTINGS;
    }
    return parseAiSettingsPayload(localStorage.getItem(AI_SETTINGS_STORAGE_KEY));
  } catch {
    return DEFAULT_AI_SETTINGS;
  }
}

function writeStoredAiSettings(settings: AiSettings): void {
  try {
    if (typeof localStorage === "undefined") {
      return;
    }
    localStorage.setItem(AI_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage write errors in restricted browsing contexts.
  }
}

function clearStoredAiSettings(): void {
  try {
    if (typeof localStorage === "undefined") {
      return;
    }
    localStorage.removeItem(AI_SETTINGS_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted browsing contexts.
  }
}

function mergeAiSettingsPatch(current: AiSettings, patch: AiSettingsPatch): AiSettings | null {
  let changed = false;
  let model = current.model;
  let storageMode = current.storageMode;
  let localTtl = current.localTtl;
  let maxHistoryTurns = current.maxHistoryTurns;

  if (patch.model !== undefined && isGeminiModelId(patch.model) && patch.model !== current.model) {
    model = patch.model;
    changed = true;
  }

  if (
    patch.storageMode !== undefined &&
    isApiKeyStorageMode(patch.storageMode) &&
    patch.storageMode !== current.storageMode
  ) {
    storageMode = patch.storageMode;
    changed = true;
  }

  if (
    patch.localTtl !== undefined &&
    isLocalKeyTtl(patch.localTtl) &&
    patch.localTtl !== current.localTtl
  ) {
    localTtl = patch.localTtl;
    changed = true;
  }

  if (typeof patch.maxHistoryTurns === "number" && Number.isFinite(patch.maxHistoryTurns)) {
    const clamped = clampHistoryTurns(patch.maxHistoryTurns);
    if (clamped !== current.maxHistoryTurns) {
      maxHistoryTurns = clamped;
      changed = true;
    }
  }

  if (!changed) {
    return null;
  }

  return {
    model,
    storageMode,
    localTtl,
    maxHistoryTurns,
  };
}

function areAiSettingsEqual(a: AiSettings, b: AiSettings): boolean {
  return (
    a.model === b.model &&
    a.storageMode === b.storageMode &&
    a.localTtl === b.localTtl &&
    a.maxHistoryTurns === b.maxHistoryTurns
  );
}

/**
 * Manages non-secret AI assistant preferences persisted under `AI_SETTINGS_STORAGE_KEY`
 * with cross-tab `storage` event synchronization and resilient fallback handling.
 */
export function useAiSettings(): [AiSettings, (patch: AiSettingsPatch) => void, () => void] {
  const [aiSettings, setAiSettingsState] = useState<AiSettings>(() => readStoredAiSettings());
  const latestSettingsRef = useRef<AiSettings>(aiSettings);

  useLayoutEffect(() => {
    latestSettingsRef.current = aiSettings;
  }, [aiSettings]);

  const updateAiSettings = useCallback((patch: AiSettingsPatch) => {
    const next = mergeAiSettingsPatch(latestSettingsRef.current, patch);
    if (next === null) {
      return;
    }
    latestSettingsRef.current = next;
    writeStoredAiSettings(next);
    setAiSettingsState(next);
  }, []);

  const resetAiSettings = useCallback(() => {
    latestSettingsRef.current = DEFAULT_AI_SETTINGS;
    clearStoredAiSettings();
    setAiSettingsState(DEFAULT_AI_SETTINGS);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== null && event.key !== AI_SETTINGS_STORAGE_KEY) {
        return;
      }
      const next =
        event.key === null ? DEFAULT_AI_SETTINGS : parseAiSettingsPayload(event.newValue);
      if (areAiSettingsEqual(next, latestSettingsRef.current)) {
        return;
      }
      latestSettingsRef.current = next;
      setAiSettingsState(next);
    };

    window.addEventListener("storage", handleStorageChange);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);

  return [aiSettings, updateAiSettings, resetAiSettings];
}
