const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

export const APP_VERSION: string = __APP_VERSION__;
export const APP_COMMIT_SHA: string | null = __APP_COMMIT_SHA__;

export function normalizeCommitSha(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return COMMIT_SHA_PATTERN.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : null;
}

export function formatAppVersion(version: string, commitSha: string | null = null): string {
  const stripped = version.trim().replace(/^v/i, "");
  const versionLabel = stripped.length === 0 ? "dev" : `v${stripped}`;
  const normalizedSha = normalizeCommitSha(commitSha);
  return normalizedSha ? `${versionLabel} · ${normalizedSha}` : versionLabel;
}
