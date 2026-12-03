import { z } from "zod";
import { PAGINATION, RESERVATION_VIEWS, type ReservationView } from "@/constants/index.js";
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

const reservationCursorSchema = z.object({
  view: z.enum([RESERVATION_VIEWS.UPCOMING, RESERVATION_VIEWS.HISTORY, RESERVATION_VIEWS.ALL]),
  scheduledAt: z.iso.datetime().transform((iso) => new Date(iso)),
  id: z.uuid(),
});

export const listRestaurantsQuerySchema = z.object({
  limit: limitParam,
  cursor: cursorParam(restaurantCursorSchema).optional(),
});

const reservationViewParam = z
  .enum([RESERVATION_VIEWS.UPCOMING, RESERVATION_VIEWS.HISTORY, RESERVATION_VIEWS.ALL])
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

export const listCustomerReservationsQuerySchema = z
  .object({
    view: reservationViewParam,
    limit: limitParam,
    cursor: cursorParam(reservationCursorSchema).optional(),
  })
  .superRefine(cursorMatchesView);

export const listOwnerReservationsQuerySchema = z
  .object({
    view: reservationViewParam,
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
  })
  .superRefine(cursorMatchesView);

export type ListRestaurantsQuery = z.infer<typeof listRestaurantsQuerySchema>;
export type ListCustomerReservationsQuery = z.infer<typeof listCustomerReservationsQuerySchema>;
export type ListOwnerReservationsQuery = z.infer<typeof listOwnerReservationsQuerySchema>;
