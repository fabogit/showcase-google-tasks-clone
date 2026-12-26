import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_KEY_STORAGE_MODE,
  DEFAULT_LOCAL_KEY_TTL,
  type ApiKeyStorageMode,
  type LocalKeyTtl,
} from "../ai/keyStore";
import { DEFAULT_GEMINI_MODEL, isGeminiModelId, type GeminiModelId } from "../ai/transport";
import { AI_SETTINGS_STORAGE_KEY } from "../storage/storageKeys";
import { isRecord } from "../utils/isRecord";

export const MIN_AI_HISTORY_TURNS = 1;
export const MAX_AI_HISTORY_TURNS = 20;
export const DEFAULT_AI_HISTORY_TURNS = 10;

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

export function isLocalKeyTtl(value: unknown): value is LocalKeyTtl {
  return value === "24h" || value === "7d" || value === "30d";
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

  if (patch.model !== undefined && isGeminiModelId(patch.model)) {
    model = patch.model;
    changed = true;
  }

  if (patch.storageMode !== undefined && isApiKeyStorageMode(patch.storageMode)) {
    storageMode = patch.storageMode;
    changed = true;
  }

  if (patch.localTtl !== undefined && isLocalKeyTtl(patch.localTtl)) {
    localTtl = patch.localTtl;
    changed = true;
  }

  if (typeof patch.maxHistoryTurns === "number" && Number.isFinite(patch.maxHistoryTurns)) {
    maxHistoryTurns = clampHistoryTurns(patch.maxHistoryTurns);
    changed = true;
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

/**
 * Manages non-secret AI assistant preferences persisted under `AI_SETTINGS_STORAGE_KEY`
 * with cross-tab `storage` event synchronization and resilient fallback handling.
 */
export function useAiSettings(): [AiSettings, (patch: AiSettingsPatch) => void, () => void] {
  const [aiSettings, setAiSettingsState] = useState<AiSettings>(() => readStoredAiSettings());

  const updateAiSettings = useCallback((patch: AiSettingsPatch) => {
    setAiSettingsState((prev) => {
      const next = mergeAiSettingsPatch(prev, patch);
      if (next === null) {
        return prev;
      }
      writeStoredAiSettings(next);
      return next;
    });
  }, []);

  const resetAiSettings = useCallback(() => {
    clearStoredAiSettings();
    setAiSettingsState(DEFAULT_AI_SETTINGS);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === null) {
        setAiSettingsState(DEFAULT_AI_SETTINGS);
        return;
      }
      if (event.key !== AI_SETTINGS_STORAGE_KEY) {
        return;
      }
      setAiSettingsState(parseAiSettingsPayload(event.newValue));
    };

    window.addEventListener("storage", handleStorageChange);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);

  return [aiSettings, updateAiSettings, resetAiSettings];
}
