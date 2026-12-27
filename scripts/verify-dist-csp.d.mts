export function extractInlineScripts(html: string): string[];
export function computeSha256Source(content: string): string;
export function verifyDistCspContents(
  htmlContent: string,
  headersContent: string,
): { readonly ok: true; readonly hash: string } | { readonly ok: false; readonly error: string };
