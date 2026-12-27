import { describe, expect, it } from "vite-plus/test";
import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
} from "../storage/storageKeys";
import { createKeyStore, LOCAL_KEY_TTL_MS } from "./keyStore";

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

function createThrowingStorage(): Storage {
  const fail = (): never => {
    throw new DOMException("Storage access denied", "SecurityError");
  };
  return {
    get length(): number {
      return fail();
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

describe("createKeyStore", () => {
  it("defaults to session mode, trims valid keys, and rejects empty or whitespace keys", () => {
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    const store = createKeyStore({ sessionStorage: session, localStorage: local });

    expect(store.getMode()).toBe("session");
    expect(store.getKey()).toBeNull();
    expect(store.getState()).toEqual({
      mode: "session",
      hasKey: false,
      ttl: "7d",
      expiresAt: null,
    });

    const emptyResult = store.saveKey("   ");
    expect(emptyResult.ok).toBe(false);
    expect(store.getKey()).toBeNull();

    const saved = store.saveKey("  AIzaTestKeyValue1234567890  ");
    if (!saved.ok) {
      throw new Error(`Expected saveKey to succeed, got: ${saved.reason}`);
    }
    expect(saved.mode).toBe("session");
    expect(saved.persisted).toBe(true);
    expect(saved.expiresAt).toBeNull();
    expect(store.getKey()).toBe("AIzaTestKeyValue1234567890");
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).not.toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();

    const rejectedOverwrite = store.saveKey("");
    expect(rejectedOverwrite.ok).toBe(false);
    expect(store.getKey()).toBe("AIzaTestKeyValue1234567890");
  });

  it("keeps keys strictly in RAM when using memory mode", () => {
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    const store = createKeyStore({
      sessionStorage: session,
      localStorage: local,
      initialMode: "memory",
    });

    const saved = store.saveKey("mem-only-key");
    if (!saved.ok) {
      throw new Error(`Expected saveKey to succeed, got: ${saved.reason}`);
    }
    expect(saved.mode).toBe("memory");
    expect(saved.persisted).toBe(false);
    expect(store.getKey()).toBe("mem-only-key");
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();
  });

  it("enforces 24h, 7d, and 30d TTL expiry in local mode and deletes expired records on read", () => {
    for (const ttl of ["24h", "7d", "30d"] as const) {
      let currentTime = 1_700_000_000_000;
      const session = new MemoryStorage();
      const local = new MemoryStorage();
      const store = createKeyStore({
        sessionStorage: session,
        localStorage: local,
        now: () => currentTime,
      });

      const saved = store.saveKey("local-key", { mode: "local", ttl });
      if (!saved.ok) {
        throw new Error(`Expected saveKey to succeed for ${ttl}, got: ${saved.reason}`);
      }
      expect(saved.expiresAt).toBe(currentTime + LOCAL_KEY_TTL_MS[ttl]);
      expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).not.toBeNull();
      expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();

      currentTime += LOCAL_KEY_TTL_MS[ttl] - 1;
      expect(store.getKey()).toBe("local-key");

      currentTime += 1;
      expect(store.getKey()).toBeNull();
      expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();
      expect(store.getState().hasKey).toBe(false);
    }
  });

  it("wipes keys from all other storage tiers immediately when switching modes", () => {
    let currentTime = 1_000_000;
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    const store = createKeyStore({
      sessionStorage: session,
      localStorage: local,
      now: () => currentTime,
    });

    store.saveKey("rotating-key", { mode: "session" });
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).not.toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();

    const localState = store.setMode("local", { ttl: "24h" });
    expect(localState.mode).toBe("local");
    expect(localState.hasKey).toBe(true);
    expect(localState.expiresAt).toBe(currentTime + LOCAL_KEY_TTL_MS["24h"]);
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).not.toBeNull();

    const memState = store.setMode("memory");
    expect(memState.mode).toBe("memory");
    expect(memState.hasKey).toBe(true);
    expect(memState.expiresAt).toBeNull();
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();

    // Switching mode with no key present still wipes stale records in other tiers.
    store.clearKey();
    session.setItem(AI_API_KEY_SESSION_STORAGE_KEY, JSON.stringify({ v: 1, apiKey: "stale" }));
    local.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        apiKey: "stale-local",
        savedAt: currentTime,
        expiresAt: currentTime + 10_000,
        ttl: "24h",
      }),
    );
    store.setMode("session");
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();
  });

  it("fails closed and deletes malformed or corrupted records without throwing", () => {
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    session.setItem(AI_API_KEY_SESSION_STORAGE_KEY, "{not-valid-json");
    local.setItem(
      AI_API_KEY_LOCAL_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey: "abc", savedAt: 10, expiresAt: 5, ttl: "7d" }),
    );

    const store = createKeyStore({ sessionStorage: session, localStorage: local });
    expect(store.getKey()).toBeNull();
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();

    // External corruption after saving also fails closed immediately on next read.
    store.saveKey("valid-key", { mode: "session" });
    expect(store.getKey()).toBe("valid-key");
    session.setItem(AI_API_KEY_SESSION_STORAGE_KEY, JSON.stringify({ v: 2, apiKey: "bad" }));
    expect(store.getKey()).toBeNull();
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
  });

  it("clearKey wipes memory, sessionStorage, and localStorage", () => {
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    const store = createKeyStore({ sessionStorage: session, localStorage: local });

    store.saveKey("my-key", { mode: "local", ttl: "30d" });
    session.setItem(AI_API_KEY_SESSION_STORAGE_KEY, JSON.stringify({ v: 1, apiKey: "residual" }));

    store.clearKey();
    expect(store.getKey()).toBeNull();
    expect(store.getState().hasKey).toBe(false);
    expect(session.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(AI_API_KEY_LOCAL_STORAGE_KEY)).toBeNull();
  });

  it("handles unavailable storage and SecurityError gracefully without throwing", () => {
    let currentTime = 10_000;
    const nullStore = createKeyStore({
      sessionStorage: null,
      localStorage: null,
      now: () => currentTime,
    });

    const saved = nullStore.saveKey("ram-fallback-key", { mode: "local", ttl: "24h" });
    if (!saved.ok) {
      throw new Error(`Expected saveKey to succeed, got: ${saved.reason}`);
    }
    expect(saved.persisted).toBe(false);
    expect(nullStore.getKey()).toBe("ram-fallback-key");

    // In-memory TTL still enforces expiration when localStorage is absent.
    currentTime += LOCAL_KEY_TTL_MS["24h"];
    expect(nullStore.getKey()).toBeNull();

    const throwingStore = createKeyStore({
      sessionStorage: createThrowingStorage(),
      localStorage: createThrowingStorage(),
    });
    const throwingSave = throwingStore.saveKey("safe-in-ram", { mode: "session" });
    if (!throwingSave.ok) {
      throw new Error(`Expected saveKey to succeed, got: ${throwingSave.reason}`);
    }
    expect(throwingSave.persisted).toBe(false);
    expect(throwingStore.getKey()).toBe("safe-in-ram");
    expect(() => throwingStore.setMode("local")).not.toThrow();
    expect(() => throwingStore.clearKey()).not.toThrow();
    expect(throwingStore.getKey()).toBeNull();
  });

  it("wipes stale persisted keys when overwriting fails with QuotaExceededError", () => {
    for (const mode of ["session", "local"] as const) {
      const keyName =
        mode === "session" ? AI_API_KEY_SESSION_STORAGE_KEY : AI_API_KEY_LOCAL_STORAGE_KEY;
      const backing = new MemoryStorage();
      let failWrites = false;
      const flakyStorage: Storage = {
        get length(): number {
          return backing.length;
        },
        clear: () => backing.clear(),
        getItem: (key) => backing.getItem(key),
        key: (index) => backing.key(index),
        removeItem: (key) => backing.removeItem(key),
        setItem: (key, value) => {
          if (failWrites) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          backing.setItem(key, value);
        },
      };

      const store = createKeyStore({
        sessionStorage: mode === "session" ? flakyStorage : new MemoryStorage(),
        localStorage: mode === "local" ? flakyStorage : new MemoryStorage(),
      });

      const first = store.saveKey("old-key", { mode });
      if (!first.ok) {
        throw new Error(`Expected initial save to succeed, got: ${first.reason}`);
      }
      expect(backing.getItem(keyName)).not.toBeNull();

      failWrites = true;
      const second = store.saveKey("new-ram-key", { mode });
      if (!second.ok) {
        throw new Error(`Expected fallback RAM save to succeed, got: ${second.reason}`);
      }
      expect(second.persisted).toBe(false);
      expect(backing.getItem(keyName)).toBeNull();
      expect(store.getKey()).toBe("new-ram-key");
    }
  });

  it("wipes orphaned sessionStorage keys when initialized in memory or local mode", () => {
    const sessionForMemory = new MemoryStorage();
    sessionForMemory.setItem(
      AI_API_KEY_SESSION_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey: "orphaned-memory" }),
    );
    const memoryStore = createKeyStore({
      sessionStorage: sessionForMemory,
      localStorage: new MemoryStorage(),
      initialMode: "memory",
    });
    expect(memoryStore.getKey()).toBeNull();
    expect(sessionForMemory.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();

    // Re-initializing later in session mode must not resurrect the orphaned key.
    const resurrectedFromMemory = createKeyStore({
      sessionStorage: sessionForMemory,
      localStorage: new MemoryStorage(),
      initialMode: "session",
    });
    expect(resurrectedFromMemory.getKey()).toBeNull();

    const sessionForLocal = new MemoryStorage();
    sessionForLocal.setItem(
      AI_API_KEY_SESSION_STORAGE_KEY,
      JSON.stringify({ v: 1, apiKey: "orphaned-local" }),
    );
    const localStore = createKeyStore({
      sessionStorage: sessionForLocal,
      localStorage: new MemoryStorage(),
      initialMode: "local",
    });
    expect(localStore.getKey()).toBeNull();
    expect(sessionForLocal.getItem(AI_API_KEY_SESSION_STORAGE_KEY)).toBeNull();
  });

  it("increments getKeyVersion on save, overwrite, non-empty clear, and expiry eviction", () => {
    let currentTime = 1_000;
    const store = createKeyStore({
      sessionStorage: new MemoryStorage(),
      localStorage: new MemoryStorage(),
      now: () => currentTime,
    });

    expect(store.getKeyVersion()).toBe(0);
    store.clearKey();
    expect(store.getKeyVersion()).toBe(0);

    store.saveKey("key-one", { mode: "local", ttl: "24h" });
    expect(store.getKeyVersion()).toBe(1);

    // Overwriting an active key increments version even though hasKey stays true.
    store.saveKey("key-two", { mode: "local", ttl: "24h" });
    expect(store.getKeyVersion()).toBe(2);

    store.clearKey();
    expect(store.getKeyVersion()).toBe(3);

    // Saving again and letting TTL expire increments version on eviction.
    store.saveKey("key-three", { mode: "local", ttl: "24h" });
    expect(store.getKeyVersion()).toBe(4);
    currentTime += 24 * 60 * 60 * 1000 + 1;
    expect(store.getKey()).toBeNull();
    expect(store.getKeyVersion()).toBe(5);
  });
});
