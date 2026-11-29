/**
 * Limits for cursor-paginated list endpoints.
 *
 * `MAX_CURSOR_LENGTH` caps the opaque cursor string before it is decoded, so a
 * client cannot make the server base64-decode and JSON-parse an arbitrarily large input.
 */
export const PAGINATION = {
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
  MAX_CURSOR_LENGTH: 512,
  MAX_SEARCH_LENGTH: 100,
} as const;

/**
 * Server-side reservation tabs.
 * `upcoming` = status active (includes past active reservations the owner has not resolved),
 * `history` = every non-active status, `all` = no status filter (default, keeps old clients working).
 */
export const RESERVATION_VIEWS = {
  UPCOMING: "upcoming",
  HISTORY: "history",
  ALL: "all",
} as const;

/** A reservation tab — `"upcoming" | "history" | "all"`. */
export type ReservationView = (typeof RESERVATION_VIEWS)[keyof typeof RESERVATION_VIEWS];
