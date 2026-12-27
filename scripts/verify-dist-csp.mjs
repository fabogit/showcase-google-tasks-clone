import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function hasSrcAttribute(attributes) {
  // Strip quoted attribute values so text like data-note="foo src=bar" is not mistaken for src=.
  const stripped = attributes.replace(/"[^"]*"|'[^']*'/g, "");
  return /(?:^|\s)src(?:\s*=|\s|$)/i.test(stripped);
}

/**
 * Extracts inline `<script>` bodies (those without a `src` attribute) from an HTML document,
 * matching how browsers compute CSP SHA-256 hashes.
 */
export function extractInlineScripts(html) {
  const scripts = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1] ?? "";
    if (!hasSrcAttribute(attributes)) {
      scripts.push(match[2] ?? "");
    }
  }
  return scripts;
}

/**
 * Computes a CSP `'sha256-...'` source expression for the given inline script content.
 */
export function computeSha256Source(content) {
  const hash = createHash("sha256").update(content, "utf8").digest("base64");
  return `'sha256-${hash}'`;
}

function parseHeaderSections(headersContent) {
  const sections = new Map();
  let currentPath = null;
  for (const rawLine of headersContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("/")) {
      currentPath = trimmed;
      if (!sections.has(currentPath)) {
        sections.set(currentPath, []);
      }
      continue;
    }
    if (currentPath !== null) {
      sections.get(currentPath).push(trimmed);
    }
  }
  return sections;
}

function readHeaderValue(headersContent, name, path = "/*") {
  const lines = parseHeaderSections(headersContent).get(path) ?? [];
  const prefix = `${name.toLowerCase()}:`;
  const line = lines.find((entry) => entry.toLowerCase().startsWith(prefix));
  if (line === undefined) {
    return null;
  }
  return line.slice(prefix.length).trim();
}

function parseScriptSrc(cspValue) {
  const directives = cspValue
    .split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name !== undefined && name !== "");
  const scriptSrc = directives.find(([name]) => name === "script-src");
  return scriptSrc ? scriptSrc.slice(1) : null;
}

/**
 * Verifies that `headersContent`'s CSP `script-src` directive contains the exact SHA-256 hash
 * of every inline script present in `htmlContent`.
 */
export function verifyDistCspContents(htmlContent, headersContent) {
  const scripts = extractInlineScripts(htmlContent);
  if (scripts.length !== 1) {
    return {
      ok: false,
      error: `Expected exactly 1 inline <script> in dist/index.html, found ${scripts.length}.`,
    };
  }

  const csp = readHeaderValue(headersContent, "Content-Security-Policy");
  if (csp === null) {
    return {
      ok: false,
      error: "Content-Security-Policy header is missing from dist/_headers.",
    };
  }

  const scriptSrc = parseScriptSrc(csp);
  if (scriptSrc === null) {
    return {
      ok: false,
      error: "script-src directive is missing from Content-Security-Policy in dist/_headers.",
    };
  }

  const expectedHash = computeSha256Source(scripts[0]);
  if (!scriptSrc.includes(expectedHash)) {
    return {
      ok: false,
      error: `dist/_headers script-src is missing expected inline script hash ${expectedHash}.`,
    };
  }

  return { ok: true, hash: expectedHash };
}

function main() {
  const distDir = resolve(process.cwd(), "dist");
  const htmlPath = resolve(distDir, "index.html");
  const headersPath = resolve(distDir, "_headers");

  const htmlContent = readFileSync(htmlPath, "utf8");
  const headersContent = readFileSync(headersPath, "utf8");
  const result = verifyDistCspContents(htmlContent, headersContent);

  if (!result.ok) {
    console.error(`CSP verification failed: ${result.error}`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `CSP verification passed: dist/_headers matches dist/index.html (${result.hash}).\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
