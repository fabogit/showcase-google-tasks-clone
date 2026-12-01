import { useSyncExternalStore } from "react";
import { todayCalendarDate, type CalendarDate } from "../domain/calendarDate";

/**
 * Shared "today" clock: one midnight timer and one set of window listeners for
 * every subscribed component, started with the first subscriber and stopped
 * with the last one.
 */
const listeners = new Set<() => void>();
let midnightTimerId: number | undefined;

function msUntilNextLocalMidnight(now: Date = new Date()): number {
  // Built from local components so DST days (23h/25h) are handled by the platform.
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return nextMidnight.getTime() - now.getTime();
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function scheduleMidnightTick(): void {
  window.clearTimeout(midnightTimerId);
  midnightTimerId = window.setTimeout(() => {
    notifyListeners();
    scheduleMidnightTick();
  }, msUntilNextLocalMidnight());
}

/** Timers do not run while a laptop sleeps or a mobile tab is frozen: re-check on return. */
function handleWake(): void {
  if (document.visibilityState === "hidden") {
    return;
  }
  notifyListeners();
  scheduleMidnightTick();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    scheduleMidnightTick();
    document.addEventListener("visibilitychange", handleWake);
    window.addEventListener("focus", handleWake);
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearTimeout(midnightTimerId);
      midnightTimerId = undefined;
      document.removeEventListener("visibilitychange", handleWake);
      window.removeEventListener("focus", handleWake);
    }
  };
}

/**
 * Today's local calendar date, kept fresh across midnight and after the page
 * regains visibility or focus. Re-renders its consumers only when the date changes.
 */
export function useToday(): CalendarDate {
  return useSyncExternalStore(subscribe, todayCalendarDate);
}
