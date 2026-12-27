import { describe, expect, it } from "vite-plus/test";

import indexHtml from "../../index.html?raw";
import headersFile from "../../public/_headers?raw";

/** Inline `<script>` bodies (those without `src`), exactly as the browser hashes them. */
function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1] ?? "",
  );
}

async function sha256Source(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`;
}

function headerValue(name: string): string {
  const prefix = `${name.toLowerCase()}:`;
  const line = headersFile
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.toLowerCase().startsWith(prefix));
  if (line === undefined) {
    throw new Error(`Header "${name}" is missing from public/_headers`);
  }
  return line.slice(prefix.length).trim();
}

function parseCsp(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(";")
      .map((directive) => directive.trim().split(/\s+/))
      .filter(([name]) => name !== undefined && name !== "")
      .map(([name, ...sources]) => [name as string, sources]),
  );
}

describe("public/_headers", () => {
  // The hash is computed from the source index.html. Vite copies the inline script to
  // dist/index.html unchanged (verified when this test was written); if a future build step
  // minifies or rewrites it, this test must be pointed at the built file instead.
  it("allows the inline theme script in script-src by its current sha256 hash", async () => {
    const scripts = inlineScripts(indexHtml);
    expect(scripts, "index.html must contain exactly one inline script").toHaveLength(1);

    const expected = await sha256Source(scripts[0] as string);
    const scriptSrc = parseCsp(headerValue("Content-Security-Policy")).get("script-src");

    expect(
      scriptSrc,
      `Inline script changed: replace the sha256 in script-src of public/_headers with ${expected}`,
    ).toContain(expected);
  });

  it("does not weaken script-src with unsafe-inline or unsafe-eval", () => {
    const scriptSrc = parseCsp(headerValue("Content-Security-Policy")).get("script-src") ?? [];

    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
  });

  it("restricts connect-src to self and the Gemini API endpoint", () => {
    const connectSrc = parseCsp(headerValue("Content-Security-Policy")).get("connect-src");

    expect(connectSrc).toEqual(["'self'", "https://generativelanguage.googleapis.com"]);
  });

  it("locks down the remaining CSP directives", () => {
    const csp = parseCsp(headerValue("Content-Security-Policy"));

    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("frame-src")).toEqual(["'none'"]);
    expect(csp.get("worker-src")).toEqual(["'none'"]);
    expect(csp.get("form-action")).toEqual(["'none'"]);
  });

  it("sets Cross-Origin-Opener-Policy to same-origin", () => {
    expect(headerValue("Cross-Origin-Opener-Policy")).toBe("same-origin");
  });

  it("sends HSTS for one year without includeSubDomains or preload", () => {
    expect(headerValue("Strict-Transport-Security")).toBe("max-age=31536000");
  });
});
