import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { THEME_STORAGE_KEY, useTheme } from "./useTheme";

describe("useTheme", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.style.removeProperty("color-scheme");
  });

  it("defaults to system preference and applies resolved OS theme", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query === "(prefers-color-scheme: dark)",
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
      removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("system");
    expect(document.documentElement).toHaveClass("dark");
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");
  });

  it("falls back to system when stored value is invalid", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "neon-purple");
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("system");
  });

  it("survives localStorage SecurityError without crashing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("system");

    act(() => {
      result.current[1]("dark");
    });
    expect(result.current[0]).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("updates applied theme on OS color-scheme changes while in system mode", () => {
    let changeHandler: ((event: MediaQueryListEvent) => void) | undefined;

    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<
        (_type: string, listener: EventListenerOrEventListenerObject | null) => void
      >((_type, listener) => {
        if (typeof listener === "function") {
          changeHandler = listener as (event: MediaQueryListEvent) => void;
        }
      }),
      removeEventListener: vi.fn<
        (_type: string, listener: EventListenerOrEventListenerObject | null) => void
      >((_type, listener) => {
        if (listener === changeHandler) {
          changeHandler = undefined;
        }
      }),
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    renderHook(() => useTheme());
    expect(document.documentElement).toHaveClass("light");

    act(() => {
      changeHandler?.({ matches: true } as MediaQueryListEvent);
    });
    expect(document.documentElement).toHaveClass("dark");
  });

  it("synchronizes theme preference across tabs via storage events", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("system");

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: THEME_STORAGE_KEY,
          newValue: "dark",
        }),
      );
    });

    expect(result.current[0]).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("ignores OS color-scheme changes once an explicit theme is chosen", () => {
    let changeHandler: ((event: MediaQueryListEvent) => void) | undefined;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<
        (_type: string, listener: EventListenerOrEventListenerObject | null) => void
      >((_type, listener) => {
        if (typeof listener === "function") {
          changeHandler = listener as (event: MediaQueryListEvent) => void;
        }
      }),
      removeEventListener: vi.fn<
        (_type: string, listener: EventListenerOrEventListenerObject | null) => void
      >((_type, listener) => {
        if (listener === changeHandler) {
          changeHandler = undefined;
        }
      }),
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });

    act(() => {
      changeHandler?.({ matches: true } as MediaQueryListEvent);
    });

    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("ignores storage events for other keys and invalid theme values", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "dark" }));
      window.dispatchEvent(
        new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "neon-purple" }),
      );
    });

    expect(result.current[0]).toBe("light");
    expect(document.documentElement).toHaveClass("light");
  });

  it("does not write themePreference on initial mount when absent", () => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    const { result } = renderHook(() => useTheme());

    expect(result.current[0]).toBe("system");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("resetThemePreference removes the key, applies the OS theme, and does not re-write it", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query === "(prefers-color-scheme: dark)",
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
      removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement).toHaveClass("light");

    act(() => {
      result.current[2]();
    });

    expect(result.current[0]).toBe("system");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(document.documentElement).toHaveClass("dark");
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");
  });

  it("resets to system when another tab removes themePreference or clears storage", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("dark");
    });
    localStorage.removeItem(THEME_STORAGE_KEY);

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: null }));
    });
    expect(result.current[0]).toBe("system");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();

    act(() => {
      result.current[1]("dark");
    });
    localStorage.removeItem(THEME_STORAGE_KEY);

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });
    expect(result.current[0]).toBe("system");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("persists the chosen preference and replaces the previous theme class", () => {
    const { result } = renderHook(() => useTheme());

    act(() => {
      result.current[1]("dark");
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    act(() => {
      result.current[1]("light");
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("light");
  });

  it("syncs meta[name='theme-color'] content between light and dark themes", () => {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#f0f4f9";
    document.head.append(meta);

    try {
      const { result } = renderHook(() => useTheme());
      act(() => {
        result.current[1]("dark");
      });
      expect(meta.getAttribute("content")).toBe("#131314");

      act(() => {
        result.current[1]("light");
      });
      expect(meta.getAttribute("content")).toBe("#f0f4f9");
    } finally {
      meta.remove();
    }
  });

  it("removes its storage listener on unmount", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderHook(() => useTheme());

    unmount();

    expect(removeSpy).toHaveBeenCalledWith("storage", expect.any(Function));
  });

  it("subscribes to matchMedia only in system mode without rebinding the storage listener", () => {
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const addMediaListener = vi.fn<MediaQueryList["addEventListener"]>();
    const removeMediaListener = vi.fn<MediaQueryList["removeEventListener"]>();
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: addMediaListener,
      removeEventListener: removeMediaListener,
      dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
    }));

    const { result, unmount } = renderHook(() => useTheme());
    expect(addWindowListener).toHaveBeenCalledTimes(1);
    expect(addMediaListener).toHaveBeenCalledTimes(1);

    act(() => {
      result.current[1]("dark");
    });
    expect(removeMediaListener).toHaveBeenCalledTimes(1);
    expect(addMediaListener).toHaveBeenCalledTimes(1);
    expect(addWindowListener).toHaveBeenCalledTimes(1);

    act(() => {
      result.current[1]("light");
    });
    expect(addMediaListener).toHaveBeenCalledTimes(1);
    expect(addWindowListener).toHaveBeenCalledTimes(1);

    act(() => {
      result.current[1]("system");
    });
    expect(addMediaListener).toHaveBeenCalledTimes(2);
    expect(addWindowListener).toHaveBeenCalledTimes(1);

    unmount();
    expect(removeMediaListener).toHaveBeenCalledTimes(2);
  });
});
