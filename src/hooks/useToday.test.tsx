import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useToday } from "./useToday";

function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
}

describe("useToday", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Local time, 30 seconds before midnight.
    vi.setSystemTime(new Date(2026, 11, 1, 23, 59, 30));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns the local date and rolls over at the next local midnight", () => {
    const { result } = renderHook(() => useToday());
    expect(result.current).toBe("2026-12-01");

    act(() => {
      vi.advanceTimersByTime(29_000);
    });
    expect(result.current).toBe("2026-12-01");

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(result.current).toBe("2026-12-02");

    // Re-armed for the following midnight.
    act(() => {
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    });
    expect(result.current).toBe("2026-12-03");
  });

  it("re-checks on visibilitychange and focus when timers did not run (sleep, frozen tab)", () => {
    const { result } = renderHook(() => useToday());
    expect(result.current).toBe("2026-12-01");

    // Clock jumps while timers are suspended: nothing fires on its own.
    vi.setSystemTime(new Date(2026, 11, 3, 8, 0, 0));
    expect(result.current).toBe("2026-12-01");

    setVisibility("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe("2026-12-01");

    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe("2026-12-03");

    vi.setSystemTime(new Date(2026, 11, 4, 8, 0, 0));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current).toBe("2026-12-04");
  });

  it("shares a single timer between consumers and cleans up after the last unmount", () => {
    expect(vi.getTimerCount()).toBe(0);

    const first = renderHook(() => useToday());
    const second = renderHook(() => useToday());
    expect(vi.getTimerCount()).toBe(1);

    first.unmount();
    expect(vi.getTimerCount()).toBe(1);

    second.unmount();
    expect(vi.getTimerCount()).toBe(0);

    // Listeners are gone too: no re-render work after everything unmounted.
    vi.setSystemTime(new Date(2026, 11, 5, 8, 0, 0));
    expect(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    }).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});
