import { describe, expect, it } from "vite-plus/test";
import {
  addCalendarDays,
  calendarDate,
  classifyDueDate,
  compareCalendarDates,
  compareNullableDueDates,
  formatDueDateLabel,
  isCalendarDate,
  toCalendarDate,
  todayCalendarDate,
  type CalendarDate,
} from "./calendarDate";

describe("calendarDate", () => {
  it("validates real calendar dates and rejects impossible dates", () => {
    expect(isCalendarDate("2026-11-26")).toBe(true);
    expect(isCalendarDate("2024-02-29")).toBe(true); // leap year
    expect(isCalendarDate("2025-02-29")).toBe(false); // non-leap year
    expect(isCalendarDate("2026-02-30")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-00-10")).toBe(false);
    expect(isCalendarDate("2026-11-6")).toBe(false);
    expect(isCalendarDate("not-a-date")).toBe(false);
    expect(isCalendarDate(null)).toBe(false);
    expect(isCalendarDate(20261126)).toBe(false);
  });

  it("constructs a CalendarDate only from a valid date string", () => {
    expect(calendarDate("2026-11-26")).toBe("2026-11-26");
    expect(() => calendarDate("2026-02-30")).toThrow('Invalid CalendarDate: "2026-02-30"');
    expect(() => calendarDate("2026-11-6")).toThrow("Invalid CalendarDate");
    expect(() => calendarDate("")).toThrow("Invalid CalendarDate");
  });

  it("does not accept raw strings where a CalendarDate is required", () => {
    // @ts-expect-error a plain string is not a CalendarDate
    const raw: CalendarDate = "2026-11-26";
    expect(raw).toBe("2026-11-26");
    // @ts-expect-error a plain string is not a CalendarDate argument
    expect(addCalendarDays("2026-11-26", 1)).toBe("2026-11-27");
  });

  it("formats local Date components without UTC shifting", () => {
    const localLateNight = new Date(2026, 10, 26, 23, 59, 59);
    expect(toCalendarDate(localLateNight)).toBe("2026-11-26");
    expect(todayCalendarDate(localLateNight)).toBe("2026-11-26");
  });

  it("adds calendar days across month and year boundaries", () => {
    expect(addCalendarDays(calendarDate("2026-01-31"), 1)).toBe("2026-02-01");
    expect(addCalendarDays(calendarDate("2026-12-31"), 1)).toBe("2027-01-01");
    expect(addCalendarDays(calendarDate("2026-03-01"), -1)).toBe("2026-02-28");
    expect(addCalendarDays(calendarDate("2024-03-01"), -1)).toBe("2024-02-29");
  });

  it("compares calendar dates lexicographically", () => {
    expect(compareCalendarDates(calendarDate("2026-11-25"), calendarDate("2026-11-26"))).toBe(-1);
    expect(compareCalendarDates(calendarDate("2026-11-26"), calendarDate("2026-11-26"))).toBe(0);
    expect(compareCalendarDates(calendarDate("2026-11-27"), calendarDate("2026-11-26"))).toBe(1);
  });

  it("orders optional due dates ascending with undated entries last", () => {
    expect(compareNullableDueDates(calendarDate("2026-11-25"), calendarDate("2026-11-26"))).toBe(
      -1,
    );
    expect(compareNullableDueDates(calendarDate("2026-11-27"), calendarDate("2026-11-26"))).toBe(1);
    expect(compareNullableDueDates(calendarDate("2026-11-26"), calendarDate("2026-11-26"))).toBe(0);
    expect(compareNullableDueDates(calendarDate("2026-11-26"), null)).toBe(-1);
    expect(compareNullableDueDates(null, calendarDate("2026-11-26"))).toBe(1);
    expect(compareNullableDueDates(null, null)).toBe(0);
  });

  it("classifies overdue, today, tomorrow, and upcoming due dates", () => {
    const today = calendarDate("2026-11-26");
    expect(classifyDueDate(calendarDate("2026-11-25"), today)).toBe("overdue");
    expect(classifyDueDate(calendarDate("2026-11-26"), today)).toBe("today");
    expect(classifyDueDate(calendarDate("2026-11-27"), today)).toBe("tomorrow");
    expect(classifyDueDate(calendarDate("2026-12-05"), today)).toBe("upcoming");
  });

  it("formats relative and absolute due date labels", () => {
    const today = calendarDate("2026-11-26");
    expect(formatDueDateLabel(calendarDate("2026-11-26"), today)).toBe("Today");
    expect(formatDueDateLabel(calendarDate("2026-11-27"), today)).toBe("Tomorrow");
    expect(formatDueDateLabel(calendarDate("2026-11-25"), today)).toBe("Yesterday");
    expect(formatDueDateLabel(calendarDate("2026-12-15"), today)).toBe("Dec 15");
    expect(formatDueDateLabel(calendarDate("2027-01-05"), today)).toBe("Jan 5, 2027");
  });
});
