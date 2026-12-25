import { describe, expect, it } from "vite-plus/test";
import { APP_VERSION, formatAppVersion, normalizeCommitSha } from "./appVersion";

describe("normalizeCommitSha", () => {
  it("normalizes valid 7-char, 10-char, and 40-char hex SHAs to 7 lowercase chars", () => {
    expect(normalizeCommitSha("abc1234")).toBe("abc1234");
    expect(normalizeCommitSha("1A2B3C4D5E")).toBe("1a2b3c4");
    expect(normalizeCommitSha("ABCDEF0123456789ABCDEF0123456789ABCDEF01")).toBe("abcdef0");
  });

  it("trims surrounding whitespace around valid SHAs", () => {
    expect(normalizeCommitSha("  A1b2C3d4e5 \n")).toBe("a1b2c3d");
  });

  it("returns null for null, undefined, empty, whitespace, non-hex, too-short, or too-long inputs", () => {
    expect(normalizeCommitSha(null)).toBeNull();
    expect(normalizeCommitSha(undefined)).toBeNull();
    expect(normalizeCommitSha("")).toBeNull();
    expect(normalizeCommitSha("   ")).toBeNull();
    expect(normalizeCommitSha("abc123g")).toBeNull();
    expect(normalizeCommitSha("not-a-sha")).toBeNull();
    expect(normalizeCommitSha("abc123")).toBeNull();
    expect(normalizeCommitSha("a".repeat(41))).toBeNull();
  });
});

describe("formatAppVersion", () => {
  it("formats a version with a normalized 7-char commit SHA", () => {
    expect(formatAppVersion("0.7.0", "1A2B3C4D5E")).toBe("v0.7.0 · 1a2b3c4");
  });

  it("omits the separator and SHA when commitSha is null or omitted", () => {
    expect(formatAppVersion("0.7.0", null)).toBe("v0.7.0");
    expect(formatAppVersion("0.7.0")).toBe("v0.7.0");
  });

  it("does not double-prefix versions that already start with v or V", () => {
    expect(formatAppVersion("v0.7.0")).toBe("v0.7.0");
    expect(formatAppVersion("V0.7.0")).toBe("v0.7.0");
    expect(formatAppVersion("v0.7.0", "abcdef1")).toBe("v0.7.0 · abcdef1");
  });

  it("omits invalid SHAs cleanly without separator", () => {
    expect(formatAppVersion("0.7.0", "")).toBe("v0.7.0");
    expect(formatAppVersion("0.7.0", "   ")).toBe("v0.7.0");
    expect(formatAppVersion("0.7.0", "abc123")).toBe("v0.7.0");
    expect(formatAppVersion("0.7.0", "not-a-sha")).toBe("v0.7.0");
    expect(formatAppVersion("0.7.0", "f".repeat(41))).toBe("v0.7.0");
  });

  it("falls back to dev for empty or whitespace versions without prefixing v", () => {
    expect(formatAppVersion("")).toBe("dev");
    expect(formatAppVersion("   ")).toBe("dev");
    expect(formatAppVersion("   ", "1234567")).toBe("dev · 1234567");
  });
});

describe("APP_VERSION", () => {
  it("matches the injected release version", () => {
    expect(APP_VERSION).toBe("0.7.0");
  });
});
