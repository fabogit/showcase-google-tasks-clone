import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_KEY_STORAGE_MODE,
  DEFAULT_LOCAL_KEY_TTL,
  createKeyStore,
  type KeyStore,
  type KeyStoreState,
} from "../ai/keyStore";
import {
  AI_API_KEY_LOCAL_STORAGE_KEY,
  AI_API_KEY_SESSION_STORAGE_KEY,
  AI_SETTINGS_STORAGE_KEY,
} from "../storage/storageKeys";
import { readStoredAiSettings, type AiSettings } from "./useAiSettings";

export function safeWipeSessionApiKey(): void {
  try {
    window.sessionStorage.removeItem(AI_API_KEY_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage SecurityError when sessionStorage is unavailable.
  }
}

export interface UseKeyStoreOptions {
  readonly aiKeyStore?: KeyStore;
  readonly initialSettings: AiSettings;
  readonly onSessionInvalidated: () => void;
}

export interface UseKeyStoreResult {
  readonly keyStore: KeyStore;
  readonly keyStoreState: KeyStoreState;
  readonly syncKeyStoreState: () => void;
  readonly resetKeyStore: () => void;
}

/**
 * Manages the active BYOK `KeyStore` lifecycle, monotonic key-version tracking,
 * cross-tab `storage` synchronization, tab-local memory key isolation, and
 * session-invalidation callbacks when an active key is lost, overwritten, or reset.
 */
export function useKeyStore({
  aiKeyStore,
  initialSettings,
  onSessionInvalidated,
}: UseKeyStoreOptions): UseKeyStoreResult {
  const [defaultKeyStore, setDefaultKeyStore] = useState<KeyStore>(() =>
    createKeyStore({
      initialMode: initialSettings.storageMode,
      initialTtl: initialSettings.localTtl,
    }),
  );
  const keyStore = aiKeyStore ?? defaultKeyStore;
  const [keyStoreState, setKeyStoreState] = useState<KeyStoreState>(() => keyStore.getState());
  const prevHasKeyRef = useRef<boolean>(keyStoreState.hasKey);
  const prevKeyVersionRef = useRef<number>(keyStore.getKeyVersion());

  const syncKeyStoreState = useCallback(() => {
    const nextState = keyStore.getState();
    const nextKeyVersion = keyStore.getKeyVersion();
    if (
      prevHasKeyRef.current &&
      (!nextState.hasKey || nextKeyVersion !== prevKeyVersionRef.current)
    ) {
      onSessionInvalidated();
    }
    prevHasKeyRef.current = nextState.hasKey;
    prevKeyVersionRef.current = nextKeyVersion;
    setKeyStoreState(nextState);
  }, [keyStore, onSessionInvalidated]);

  const resetKeyStore = useCallback(() => {
    keyStore.clearKey();
    keyStore.setMode(DEFAULT_KEY_STORAGE_MODE, { ttl: DEFAULT_LOCAL_KEY_TTL });
    prevHasKeyRef.current = false;
    prevKeyVersionRef.current = keyStore.getKeyVersion();
    setKeyStoreState(keyStore.getState());
  }, [keyStore]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleKeyStorageChange = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== AI_API_KEY_LOCAL_STORAGE_KEY &&
        event.key !== AI_SETTINGS_STORAGE_KEY
      ) {
        return;
      }

      const isCrossTabReset =
        event.key === null || (event.key === AI_SETTINGS_STORAGE_KEY && event.newValue === null);

      if (isCrossTabReset) {
        safeWipeSessionApiKey();
        if (aiKeyStore === undefined) {
          const nextSettings = readStoredAiSettings();
          const nextStore = createKeyStore({
            initialMode: nextSettings.storageMode,
            initialTtl: nextSettings.localTtl,
          });
          const nextState = nextStore.getState();
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = nextStore.getKeyVersion();
          setDefaultKeyStore(nextStore);
          setKeyStoreState(nextState);
        } else {
          aiKeyStore.clearKey();
          const nextState = aiKeyStore.getState();
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = aiKeyStore.getKeyVersion();
          setKeyStoreState(nextState);
        }
        onSessionInvalidated();
        return;
      }

      if (aiKeyStore === undefined && event.key === AI_SETTINGS_STORAGE_KEY) {
        const currentState = defaultKeyStore.getState();
        const didActiveStoreVersionChange =
          defaultKeyStore.getKeyVersion() !== prevKeyVersionRef.current;
        // Protect an active tab-local RAM key from unrelated settings changes in another tab.
        if (currentState.mode === "memory" && currentState.hasKey) {
          return;
        }
        const nextSettings = readStoredAiSettings();
        if (
          currentState.mode !== nextSettings.storageMode ||
          currentState.ttl !== nextSettings.localTtl
        ) {
          // Construct a fresh KeyStore initialized from storage rather than calling setMode(),
          // so another tab's persisted local key is never wiped or rewritten during sync.
          const previousKey = defaultKeyStore.getKey();
          const nextStore = createKeyStore({
            initialMode: nextSettings.storageMode,
            initialTtl: nextSettings.localTtl,
          });
          const nextState = nextStore.getState();
          const nextKey = nextStore.getKey();
          if (
            prevHasKeyRef.current &&
            (!nextState.hasKey || didActiveStoreVersionChange || previousKey !== nextKey)
          ) {
            onSessionInvalidated();
          }
          prevHasKeyRef.current = nextState.hasKey;
          prevKeyVersionRef.current = nextStore.getKeyVersion();
          setDefaultKeyStore(nextStore);
          setKeyStoreState(nextState);
          return;
        }
      }

      const activeStore = aiKeyStore ?? defaultKeyStore;
      const nextState = activeStore.getState();
      const nextKeyVersion = activeStore.getKeyVersion();
      if (
        prevHasKeyRef.current &&
        (!nextState.hasKey || nextKeyVersion !== prevKeyVersionRef.current)
      ) {
        onSessionInvalidated();
      }
      prevHasKeyRef.current = nextState.hasKey;
      prevKeyVersionRef.current = nextKeyVersion;
      setKeyStoreState(nextState);
    };
    window.addEventListener("storage", handleKeyStorageChange);
    return () => {
      window.removeEventListener("storage", handleKeyStorageChange);
    };
  }, [aiKeyStore, defaultKeyStore, onSessionInvalidated]);

  return {
    keyStore,
    keyStoreState,
    syncKeyStoreState,
    resetKeyStore,
  };
}
