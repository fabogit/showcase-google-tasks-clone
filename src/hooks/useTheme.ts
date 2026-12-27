import { useCallback, useEffect, useState } from "react";
import { THEME_STORAGE_KEY } from "../storage/storageKeys";
import { clearThemePreference } from "../storage/storageMaintenance";

export { THEME_STORAGE_KEY } from "../storage/storageKeys";

export type ThemePreference = "light" | "dark" | "system";

export type AppliedTheme = "light" | "dark";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

function getSystemTheme(): AppliedTheme {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function readStoredThemePreference(): ThemePreference {
  try {
    const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(storedTheme) ? storedTheme : "system";
  } catch {
    return "system";
  }
}

function writeStoredThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Ignore storage write errors in restricted browsing contexts.
  }
}

const THEME_COLOR_BY_MODE: Record<AppliedTheme, string> = {
  light: "#f0f4f9",
  dark: "#131314",
};

function applyTheme(theme: AppliedTheme): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(theme);
  root.style.setProperty("color-scheme", theme);

  const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.setAttribute("content", THEME_COLOR_BY_MODE[theme]);
  }
}

/**
 * Manages the application's tri-state theme (`light` | `dark` | `system`),
 * safely persisting preferences and syncing across OS changes and browser tabs.
 */
export const useTheme = (): [ThemePreference, (theme: ThemePreference) => void, () => void] => {
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(readStoredThemePreference);

  const setThemePreference = useCallback((theme: ThemePreference) => {
    writeStoredThemePreference(theme);
    setThemePreferenceState(theme);
  }, []);

  const resetThemePreference = useCallback(() => {
    clearThemePreference();
    setThemePreferenceState("system");
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === null || (event.key === THEME_STORAGE_KEY && event.newValue === null)) {
        setThemePreferenceState("system");
        return;
      }
      if (event.key === THEME_STORAGE_KEY && isThemePreference(event.newValue)) {
        setThemePreferenceState(event.newValue);
      }
    };

    window.addEventListener("storage", handleStorageChange);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);

  useEffect(() => {
    const actualTheme: AppliedTheme =
      themePreference === "system" ? getSystemTheme() : themePreference;

    applyTheme(actualTheme);

    if (themePreference !== "system") {
      return;
    }

    const mediaQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    if (!mediaQuery) {
      return;
    }

    const handleSystemChange = (event: MediaQueryListEvent) => {
      applyTheme(event.matches ? "dark" : "light");
    };

    mediaQuery.addEventListener("change", handleSystemChange);
    return () => {
      mediaQuery.removeEventListener("change", handleSystemChange);
    };
  }, [themePreference]);

  return [themePreference, setThemePreference, resetThemePreference];
};
