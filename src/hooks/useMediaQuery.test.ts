import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MOBILE_DRAWER_MEDIA_QUERY } from "../utils/breakpoints";
import { useMediaQuery } from "./useMediaQuery";

describe("useMediaQuery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns false safely when matchMedia is unavailable", () => {
    vi.stubGlobal("matchMedia", undefined);
    const { result } = renderHook(() => useMediaQuery(MOBILE_DRAWER_MEDIA_QUERY));
    expect(result.current).toBe(false);
  });

  it("returns false safely without throwing when window.matchMedia is replaced", () => {
    const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === MOBILE_DRAWER_MEDIA_QUERY,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
      removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    const { result } = renderHook(() => useMediaQuery(MOBILE_DRAWER_MEDIA_QUERY));
    expect(result.current).toBe(true);
    spy.mockRestore();
  });
});
