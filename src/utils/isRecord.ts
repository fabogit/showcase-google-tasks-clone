/** Narrows to a plain object-like value (non-null, non-array) so properties can be read safely. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
