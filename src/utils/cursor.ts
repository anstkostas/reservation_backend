/**
 * Encodes a cursor payload as an opaque base64url string.
 * Clients pass the string back unread — they never parse it.
 *
 * @param {Record<string, unknown>} payload - Sort tag/view plus the last row's sort-key values
 * @returns {string} base64url-encoded JSON
 */
export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decodes an opaque cursor string back into its raw JSON value.
 * Returns `unknown` on purpose — callers must narrow the shape with a Zod schema.
 *
 * @param {string} cursor - base64url string from a previous response's `meta.nextCursor`
 * @returns {unknown} The parsed JSON value, or `null` if the string is not valid base64url JSON
 */
export function decodeCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    // malformed base64/JSON is a client error — the schema turns null into a 400
    return null;
  }
}
