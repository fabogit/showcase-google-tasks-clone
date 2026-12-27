import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createKeyStore } from "../ai/keyStore";
import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
  AI_SETTINGS_STORAGE_KEY,
} from "../storage/storageKeys";
import { DEFAULT_AI_SETTINGS } from "./useAiSettings";
import { useKeyStore } from "./useKeyStore";

function createIsolatedStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("useKeyStore", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("invalidates the session when an active key is overwritten or cleared", () => {
    const onSessionInvalidated = vi.fn<() => void>();
    const injected = createKeyStore({
      sessionStorage: createIsolatedStorage(),
      localStorage: createIsolatedStorage(),
    });
    injected.saveKey("AIzaInitialKey123456", { mode: "session" });

    const { result } = renderHook(() =>
      useKeyStore({
        aiKeyStore: injected,
        initialSettings: DEFAULT_AI_SETTINGS,
        onSessionInvalidated,
      }),
    );

    expect(result.current.keyStoreState.hasKey).toBe(true);
    injected.saveKey("AIzaReplacementKey999", { mode: "session" });
    act(() => {
      result.current.syncKeyStoreState();
    });
    expect(onSessionInvalidated).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.resetKeyStore();
    });
    expect(injected.getKey()).toBeNull();
    expect(result.current.keyStoreState.hasKey).toBe(false);
  });

  it("wipes orphaned sessionStorage and clears injected aiKeyStore on cross-tab reset", () => {
    const onSessionInvalidated = vi.fn<() => void>();
    const injected = createKeyStore({
      sessionStorage: createIsolatedStorage(),
      localStorage: createIsolatedStorage(),
    });
    injected.saveKey("AIzaEmbeddedKey123456", { mode: "memory" });
    sessionStorage.setItem(
      AI_API_KEY_SESSION_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey: "AIzaOrphanedKey" }),
    );

    renderHook(() =>
      useKeyStore({
        aiKeyStore: injected,
        initialSettings: DEFAULT_AI_SETTINGS,
        onSessionInvalidated,
      }),
    );

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: AI_SETTINGS_STORAGE_KEY, newValue: null }),
      );
    });

    expect(sessionStorage.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(injected.getKey()).toBeNull();
    expect(onSessionInvalidated).toHaveBeenCalledTimes(1);
  });

  it("protects an active tab-local memory key from non-reset cross-tab settings updates", () => {
    const onSessionInvalidated = vi.fn<() => void>();
    const { result } = renderHook(() =>
      useKeyStore({
        initialSettings: { ...DEFAULT_AI_SETTINGS, storageMode: "memory" },
        onSessionInvalidated,
      }),
    );

    act(() => {
      result.current.keyStore.saveKey("AIzaTabLocalMemoryKey1", { mode: "memory" });
      result.current.syncKeyStoreState();
    });
    expect(result.current.keyStoreState.mode).toBe("memory");
    expect(result.current.keyStoreState.hasKey).toBe(true);

    const remoteSettings = JSON.stringify({
      ...DEFAULT_AI_SETTINGS,
      storageMode: "local",
      localTtl: "30d",
    });
    act(() => {
      localStorage.setItem(AI_SETTINGS_STORAGE_KEY, remoteSettings);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: remoteSettings,
        }),
      );
    });

    expect(result.current.keyStore.getKey()).toBe("AIzaTabLocalMemoryKey1");
    expect(result.current.keyStoreState.mode).toBe("memory");
    expect(onSessionInvalidated).not.toHaveBeenCalled();

    // Unrelated local key events do not wipe memory key either.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: AI_API_KEY_LOCAL_STORAGE_KEY, newValue: null }),
      );
    });
    expect(result.current.keyStore.getKey()).toBe("AIzaTabLocalMemoryKey1");
  });

  it("increments keyVersion on cross-tab key overwrite inside getKey()", () => {
    const futureExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const initialLocalKey = JSON.stringify({
      v: 1,
      apiKey: "AIzaLocalKeyOriginal123",
      savedAt: Date.now(),
      expiresAt: futureExpiry,
      ttl: "7d",
    });
    const rotatedLocalKey = JSON.stringify({
      v: 1,
      apiKey: "AIzaLocalKeyRotated9876",
      savedAt: Date.now(),
      expiresAt: futureExpiry,
      ttl: "7d",
    });
    localStorage.setItem(AI_API_KEY_LOCAL_STORAGE_KEY, initialLocalKey);

    const onSessionInvalidated = vi.fn<() => void>();
    const { result } = renderHook(() =>
      useKeyStore({
        initialSettings: { ...DEFAULT_AI_SETTINGS, storageMode: "local", localTtl: "7d" },
        onSessionInvalidated,
      }),
    );

    const initialVersion = result.current.keyStore.getKeyVersion();
    expect(result.current.keyStore.getKey()).toBe("AIzaLocalKeyOriginal123");

    localStorage.setItem(AI_API_KEY_LOCAL_STORAGE_KEY, rotatedLocalKey);
    expect(result.current.keyStore.getKey()).toBe("AIzaLocalKeyRotated9876");
    expect(result.current.keyStore.getKeyVersion()).toBe(initialVersion + 1);
  });

  it("invalidates session on cross-tab TTL change with rotated local key without pre-reading getKey()", () => {
    const futureExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    localStorage.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        apiKey: "KEY_OLD",
        savedAt: Date.now(),
        expiresAt: futureExpiry,
        ttl: "7d",
      }),
    );

    const onSessionInvalidated = vi.fn<() => void>();
    const { result } = renderHook(() =>
      useKeyStore({
        initialSettings: { ...DEFAULT_AI_SETTINGS, storageMode: "local", localTtl: "7d" },
        onSessionInvalidated,
      }),
    );

    expect(result.current.keyStoreState.hasKey).toBe(true);
    expect(result.current.keyStoreState.ttl).toBe("7d");

    // Simulate another tab rotating the local key (keeping ttl: "7d" on the key record)
    // while updating AI_SETTINGS_STORAGE_KEY to localTtl: "30d".
    localStorage.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        apiKey: "KEY_NEW",
        savedAt: Date.now(),
        expiresAt: futureExpiry,
        ttl: "7d",
      }),
    );
    const nextSettings = JSON.stringify({
      ...DEFAULT_AI_SETTINGS,
      storageMode: "local",
      localTtl: "30d",
    });
    localStorage.setItem(AI_SETTINGS_STORAGE_KEY, nextSettings);

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: nextSettings,
        }),
      );
    });

    expect(onSessionInvalidated).toHaveBeenCalledTimes(1);
    expect(result.current.keyStore.getKey()).toBe("KEY_NEW");
  });

  it("invalidates session on cross-tab local-to-session mode switch when both tiers rotate to KEY_NEW", () => {
    const futureExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    localStorage.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        apiKey: "KEY_OLD",
        savedAt: Date.now(),
        expiresAt: futureExpiry,
        ttl: "7d",
      }),
    );

    const onSessionInvalidated = vi.fn<() => void>();
    const { result } = renderHook(() =>
      useKeyStore({
        initialSettings: { ...DEFAULT_AI_SETTINGS, storageMode: "local", localTtl: "7d" },
        onSessionInvalidated,
      }),
    );

    expect(result.current.keyStoreState.mode).toBe("local");
    expect(result.current.keyStoreState.hasKey).toBe(true);

    // Rotate both localStorage and sessionStorage to KEY_NEW before the settings event fires.
    localStorage.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        apiKey: "KEY_NEW",
        savedAt: Date.now(),
        expiresAt: futureExpiry,
        ttl: "7d",
      }),
    );
    sessionStorage.setItem(
      AI_API_KEY_SESSION_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey: "KEY_NEW" }),
    );
    const nextSettings = JSON.stringify({
      ...DEFAULT_AI_SETTINGS,
      storageMode: "session",
      localTtl: "7d",
    });
    localStorage.setItem(AI_SETTINGS_STORAGE_KEY, nextSettings);

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: nextSettings,
        }),
      );
    });

    expect(onSessionInvalidated).toHaveBeenCalledTimes(1);
    expect(result.current.keyStoreState.mode).toBe("session");
    expect(result.current.keyStore.getKey()).toBe("KEY_NEW");
  });
});
