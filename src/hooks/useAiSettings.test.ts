import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AI_SETTINGS_STORAGE_KEY } from "../storage/storageKeys";
import {
  DEFAULT_AI_SETTINGS,
  clampHistoryTurns,
  useAiSettings,
  type AiSettings,
} from "./useAiSettings";

describe("useAiSettings", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults cleanly without writing to localStorage on mount", () => {
    const { result } = renderHook(() => useAiSettings());
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);
    expect(localStorage.getItem(AI_SETTINGS_STORAGE_KEY)).toBeNull();
  });

  it("persists partial updates, clamps maxHistoryTurns to 1..20, and resets by removing the key", () => {
    const { result } = renderHook(() => useAiSettings());

    act(() => {
      result.current[1]({ model: "gemini-3.5-flash-lite" });
    });
    expect(result.current[0]).toEqual({
      model: "gemini-3.5-flash-lite",
      storageMode: "session",
      localTtl: "7d",
      maxHistoryTurns: 10,
    });

    act(() => {
      result.current[1]({ storageMode: "local", localTtl: "30d", maxHistoryTurns: 99 });
    });
    expect(result.current[0]).toEqual({
      model: "gemini-3.5-flash-lite",
      storageMode: "local",
      localTtl: "30d",
      maxHistoryTurns: 20,
    });

    act(() => {
      result.current[1]({ maxHistoryTurns: 0 });
    });
    expect(result.current[0].maxHistoryTurns).toBe(1);

    act(() => {
      result.current[1]({ maxHistoryTurns: 4.9 });
    });
    expect(result.current[0].maxHistoryTurns).toBe(4);

    expect(JSON.parse(localStorage.getItem(AI_SETTINGS_STORAGE_KEY) ?? "null")).toEqual({
      model: "gemini-3.5-flash-lite",
      storageMode: "local",
      localTtl: "30d",
      maxHistoryTurns: 4,
    });

    act(() => {
      result.current[2]();
    });
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);
    expect(localStorage.getItem(AI_SETTINGS_STORAGE_KEY)).toBeNull();
  });

  it("clamps history turn helper values accurately", () => {
    expect(clampHistoryTurns(-5)).toBe(1);
    expect(clampHistoryTurns(0)).toBe(1);
    expect(clampHistoryTurns(1)).toBe(1);
    expect(clampHistoryTurns(12.8)).toBe(12);
    expect(clampHistoryTurns(20)).toBe(20);
    expect(clampHistoryTurns(100)).toBe(20);
  });

  it("ignores invalid patch fields and falls back cleanly on corrupt stored data", () => {
    localStorage.setItem(AI_SETTINGS_STORAGE_KEY, "{not-valid-json");
    const { result } = renderHook(() => useAiSettings());
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    act(() => {
      result.current[1]({
        model: "unknown-model" as AiSettings["model"],
        storageMode: "cookie" as AiSettings["storageMode"],
        localTtl: "99d" as AiSettings["localTtl"],
        maxHistoryTurns: Number.NaN,
      });
    });

    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it("sanitizes partially valid stored JSON payloads on mount", () => {
    localStorage.setItem(
      AI_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        model: "invalid",
        storageMode: "memory",
        localTtl: "24h",
        maxHistoryTurns: 250,
      }),
    );

    const { result } = renderHook(() => useAiSettings());
    expect(result.current[0]).toEqual({
      model: "gemini-helium",
      storageMode: "memory",
      localTtl: "24h",
      maxHistoryTurns: 20,
    });
  });

  it("survives localStorage SecurityError on read, write, and remove", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    const { result } = renderHook(() => useAiSettings());
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);

    act(() => {
      result.current[1]({ model: "gemini-3.5-flash-lite", storageMode: "memory" });
    });
    expect(result.current[0]).toEqual({
      model: "gemini-3.5-flash-lite",
      storageMode: "memory",
      localTtl: "7d",
      maxHistoryTurns: 10,
    });

    act(() => {
      result.current[2]();
    });
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);
  });

  it("syncs across tabs via storage events, handles null/clear/malformed JSON, and cleans up", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { result, unmount } = renderHook(() => useAiSettings());

    expect(addSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: JSON.stringify({
            model: "gemini-3.5-flash-lite",
            storageMode: "local",
            localTtl: "24h",
            maxHistoryTurns: 15,
          }),
        }),
      );
    });
    expect(result.current[0]).toEqual({
      model: "gemini-3.5-flash-lite",
      storageMode: "local",
      localTtl: "24h",
      maxHistoryTurns: 15,
    });

    // Unrelated key is ignored.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "unrelatedKey",
          newValue: JSON.stringify({ model: "gemini-helium" }),
        }),
      );
    });
    expect(result.current[0].model).toBe("gemini-3.5-flash-lite");

    // Malformed payload resets to defaults.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: "{broken",
        }),
      );
    });
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);

    // Removal (newValue === null) resets to defaults.
    act(() => {
      result.current[1]({ storageMode: "memory" });
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: null,
        }),
      );
    });
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);

    // Clear (key === null) resets to defaults.
    act(() => {
      result.current[1]({ maxHistoryTurns: 3 });
    });
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });
    expect(result.current[0]).toEqual(DEFAULT_AI_SETTINGS);

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("storage", expect.any(Function));
  });

  it("skips localStorage writes and preserves state identity on no-op patches", () => {
    const { result } = renderHook(() => useAiSettings());
    const initial = result.current[0];
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    act(() => {
      result.current[1]({
        model: initial.model,
        storageMode: initial.storageMode,
        localTtl: initial.localTtl,
        maxHistoryTurns: initial.maxHistoryTurns,
      });
    });

    expect(result.current[0]).toBe(initial);
    expect(setItemSpy).not.toHaveBeenCalled();

    // Update to max bound, then send another value that clamps to the same bound.
    act(() => {
      result.current[1]({ maxHistoryTurns: 20 });
    });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    const atMax = result.current[0];
    setItemSpy.mockClear();

    act(() => {
      result.current[1]({ maxHistoryTurns: 99 });
    });
    expect(result.current[0]).toBe(atMax);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it("preserves state identity on identical cross-tab storage payloads", () => {
    const { result } = renderHook(() => useAiSettings());
    const initial = result.current[0];

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: AI_SETTINGS_STORAGE_KEY,
          newValue: JSON.stringify(initial),
        }),
      );
    });

    expect(result.current[0]).toBe(initial);

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });

    expect(result.current[0]).toBe(initial);
  });
});
