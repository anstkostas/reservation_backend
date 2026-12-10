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
 * `history` = every non-active status, `all` = no status filter (default, keeps old clients working),
 * `to-resolve` = active and inside the owner's resolve window right now, oldest first (owner list only).
 */
export const RESERVATION_VIEWS = {
  UPCOMING: "upcoming",
  HISTORY: "history",
  ALL: "all",
  TO_RESOLVE: "to-resolve",
} as const;

/** A reservation tab — `"upcoming" | "history" | "all" | "to-resolve"`. */
export type ReservationView = (typeof RESERVATION_VIEWS)[keyof typeof RESERVATION_VIEWS];

/**
 * Wire values of the owner's History status filter (`?status=`). Hyphenated like the DTO —
 * the service maps `no-show` to Prisma's `no_show`. Only valid with `view=history`.
 */
export const HISTORY_STATUS_FILTERS = {
  COMPLETED: "completed",
  NO_SHOW: "no-show",
  CANCELED: "canceled",
} as const;

/** A History status filter value — `"completed" | "no-show" | "canceled"`. */
export type HistoryStatusFilter =
  (typeof HISTORY_STATUS_FILTERS)[keyof typeof HISTORY_STATUS_FILTERS];
