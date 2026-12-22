import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PRUNING_POLICY_STORAGE_KEY } from "../storage/storageKeys";
import { usePruningPolicy } from "./usePruningPolicy";

describe("usePruningPolicy", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to off without writing to localStorage on mount", () => {
    const { result } = renderHook(() => usePruningPolicy());
    expect(result.current[0]).toEqual({ mode: "off" });
    expect(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBeNull();
  });

  it("persists explicit changes including off, and resets by removing the key", () => {
    const { result } = renderHook(() => usePruningPolicy());

    act(() => {
      result.current[1]({ mode: "olderThanDays", days: 30 });
    });
    expect(result.current[0]).toEqual({ mode: "olderThanDays", days: 30 });
    expect(JSON.parse(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY) ?? "null")).toEqual({
      mode: "olderThanDays",
      days: 30,
    });

    act(() => {
      result.current[1]({ mode: "keepLatest", maxCompletedGroups: 50 });
    });
    expect(result.current[0]).toEqual({ mode: "keepLatest", maxCompletedGroups: 50 });

    act(() => {
      result.current[1]({ mode: "off" });
    });
    expect(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBe('{"mode":"off"}');

    act(() => {
      result.current[2]();
    });
    expect(result.current[0]).toEqual({ mode: "off" });
    expect(localStorage.getItem(PRUNING_POLICY_STORAGE_KEY)).toBeNull();
  });

  it("ignores invalid policy updates and falls back to off on corrupt stored data", () => {
    localStorage.setItem(PRUNING_POLICY_STORAGE_KEY, "{not-json");
    const { result } = renderHook(() => usePruningPolicy());
    expect(result.current[0]).toEqual({ mode: "off" });

    act(() => {
      result.current[1]({ mode: "olderThanDays", days: 0 });
    });
    expect(result.current[0]).toEqual({ mode: "off" });
  });

  it("survives localStorage SecurityError without crashing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    const { result } = renderHook(() => usePruningPolicy());
    expect(result.current[0]).toEqual({ mode: "off" });

    act(() => {
      result.current[1]({ mode: "keepLatest", maxCompletedGroups: 20 });
    });
    expect(result.current[0]).toEqual({ mode: "keepLatest", maxCompletedGroups: 20 });
  });

  it("syncs across tabs via storage events, handles null/clear/invalid payloads, and cleans up", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { result, unmount } = renderHook(() => usePruningPolicy());

    expect(addSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PRUNING_POLICY_STORAGE_KEY,
          newValue: JSON.stringify({ mode: "olderThanDays", days: 90 }),
        }),
      );
    });
    expect(result.current[0]).toEqual({ mode: "olderThanDays", days: 90 });

    // Unrelated key is ignored.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "otherKey", newValue: '{"mode":"off"}' }),
      );
    });
    expect(result.current[0]).toEqual({ mode: "olderThanDays", days: 90 });

    // Malformed payload resets to default off.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: PRUNING_POLICY_STORAGE_KEY, newValue: "{broken" }),
      );
    });
    expect(result.current[0]).toEqual({ mode: "off" });

    // Explicit removal (newValue === null) resets to default off.
    act(() => {
      result.current[1]({ mode: "keepLatest", maxCompletedGroups: 100 });
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: PRUNING_POLICY_STORAGE_KEY, newValue: null }),
      );
    });
    expect(result.current[0]).toEqual({ mode: "off" });

    // localStorage.clear() (key === null) resets to default off.
    act(() => {
      result.current[1]({ mode: "olderThanDays", days: 7 });
    });
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });
    expect(result.current[0]).toEqual({ mode: "off" });

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("storage", expect.any(Function));
  });
});
