/**
 * Plain-language message for a failed server call, for display in the
 * UI. Server errors carry a machine code prefix ("RESTORE_BLOCKED: …",
 * "INVALID_STATUS: …", "NOT_FOUND: …") — the code is not user
 * language, so it is stripped and only the human-readable reason is
 * shown. Anything that is not an Error gets a generic message.
 */
export function displayServerError(err: unknown): string {
  if (err instanceof Error) {
    const message = err.message.trim();
    if (!message) return "Something went wrong. Please try again.";
    const stripped = message.replace(/^[A-Z][A-Z0-9_]*: /, "");
    return stripped || "Something went wrong. Please try again.";
  }
  return "Something went wrong. Please try again.";
}
