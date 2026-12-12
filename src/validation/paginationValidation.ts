import { z } from "zod";
import {
  HISTORY_STATUS_FILTERS,
  PAGINATION,
  RESERVATION_VIEWS,
  type HistoryStatusFilter,
  type ReservationView,
} from "@/constants/index.js";
import { decodeCursor } from "@/utils/index.js";

// query strings arrive as text — coerce, then bound to 1..MAX_LIMIT
const limitParam = z.coerce
  .number()
  .int()
  .min(1)
  .max(PAGINATION.MAX_LIMIT)
  .default(PAGINATION.DEFAULT_LIMIT);

/** Decodes an opaque cursor and narrows it with [payloadSchema]; any failure becomes a 400 on `cursor`. */
function cursorParam<T extends z.ZodTypeAny>(
  payloadSchema: T
): z.ZodPipe<z.ZodString, z.ZodTransform<z.infer<T>, string>> {
  return z
    .string()
    .max(PAGINATION.MAX_CURSOR_LENGTH)
    .transform((raw, ctx): z.infer<T> => {
      const parsed = payloadSchema.safeParse(decodeCursor(raw));
      if (!parsed.success) {
        ctx.addIssue({ code: "custom", message: "cursor is invalid" });
        return z.NEVER;
      }
      return parsed.data;
    });
}

const restaurantCursorSchema = z.object({
  sort: z.literal("name"),
  name: z.string(),
  id: z.uuid(),
});

// ISO datetime string → Date (used by cursors and the owner's from/to range)
const isoDateParam = z.iso.datetime().transform((iso) => new Date(iso));

const reservationCursorSchema = z.object({
  view: z.enum([
    RESERVATION_VIEWS.UPCOMING,
    RESERVATION_VIEWS.HISTORY,
    RESERVATION_VIEWS.ALL,
    RESERVATION_VIEWS.TO_RESOLVE,
  ]),
  scheduledAt: isoDateParam,
  id: z.uuid(),
});

export const listRestaurantsQuerySchema = z.object({
  limit: limitParam,
  cursor: cursorParam(restaurantCursorSchema).optional(),
});

const customerViewParam = z
  .enum([RESERVATION_VIEWS.UPCOMING, RESERVATION_VIEWS.HISTORY, RESERVATION_VIEWS.ALL])
  .default(RESERVATION_VIEWS.ALL);

// to-resolve is an owner-only view: customers cannot resolve reservations
const ownerViewParam = z
  .enum([
    RESERVATION_VIEWS.UPCOMING,
    RESERVATION_VIEWS.HISTORY,
    RESERVATION_VIEWS.ALL,
    RESERVATION_VIEWS.TO_RESOLVE,
  ])
  .default(RESERVATION_VIEWS.ALL);

const cursorMatchesView = (
  query: { view: ReservationView; cursor?: { view: ReservationView } },
  ctx: z.RefinementCtx
): void => {
  // a cursor from one tab's sort order would silently skip or repeat rows in another
  if (query.cursor && query.cursor.view !== query.view) {
    ctx.addIssue({ code: "custom", path: ["cursor"], message: "cursor does not match view" });
  }
};

const ownerFiltersAreConsistent = (
  query: { view: ReservationView; from?: Date; to?: Date; status?: HistoryStatusFilter },
  ctx: z.RefinementCtx
): void => {
  if (query.from && query.to && query.from.getTime() >= query.to.getTime()) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "to must be after from" });
  }
  // to-resolve already defines its own time window; a user range on top would be ambiguous
  if (query.view === RESERVATION_VIEWS.TO_RESOLVE) {
    const message = "from/to cannot be combined with view to-resolve";
    if (query.from) ctx.addIssue({ code: "custom", path: ["from"], message });
    if (query.to) ctx.addIssue({ code: "custom", path: ["to"], message });
  }
  // every specific status is non-active, so it only makes sense inside the History tab
  if (query.status && query.view !== RESERVATION_VIEWS.HISTORY) {
    ctx.addIssue({
      code: "custom",
      path: ["status"],
      message: "status is only allowed with view history",
    });
  }
};

export const listCustomerReservationsQuerySchema = z
  .object({
    view: customerViewParam,
    limit: limitParam,
    cursor: cursorParam(reservationCursorSchema).optional(),
    /** Only this restaurant's bookings; a restaurant never booked gives an empty page. */
    restaurantId: z.uuid("restaurantId must be a valid UUID").optional(),
  })
  .superRefine(cursorMatchesView);

export const listOwnerReservationsQuerySchema = z
  .object({
    view: ownerViewParam,
    limit: limitParam,
    cursor: cursorParam(reservationCursorSchema).optional(),
    search: z
      .string()
      .trim()
      .max(PAGINATION.MAX_SEARCH_LENGTH)
      // whitespace-only search is the same as no search
      .transform((term) => term || undefined)
      // outermost, so Zod 4 infers an optional key (`search?:`), not a required `string | undefined`
      .optional(),
    /** Inclusive lower bound on scheduledAt. */
    from: isoDateParam.optional(),
    /** Exclusive upper bound on scheduledAt. */
    to: isoDateParam.optional(),
    status: z
      .enum([
        HISTORY_STATUS_FILTERS.COMPLETED,
        HISTORY_STATUS_FILTERS.NO_SHOW,
        HISTORY_STATUS_FILTERS.CANCELED,
      ])
      .optional(),
  })
  .superRefine(cursorMatchesView)
  .superRefine(ownerFiltersAreConsistent);

export type ListRestaurantsQuery = z.infer<typeof listRestaurantsQuerySchema>;
export type ListCustomerReservationsQuery = z.infer<typeof listCustomerReservationsQuerySchema>;
export type ListOwnerReservationsQuery = z.infer<typeof listOwnerReservationsQuerySchema>;
