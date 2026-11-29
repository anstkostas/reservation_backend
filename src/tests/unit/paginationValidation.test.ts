/**
 * Unit tests for validation/paginationValidation — the three list query schemas.
 * Type: unit (pure Zod schemas; real encodeCursor builds valid cursors).
 * Oracle: plan API contract — limit integer 1–100, default 20; view upcoming|history|all, default all;
 *   search trimmed, max 100, empty → ignored; cursor opaque, invalid (bad base64/JSON, wrong shape, or a
 *   reservation cursor whose view ≠ request view) → issue on field "cursor"; unknown keys stripped.
 * Covers: defaults, limit bounds/type, valid cursor decoded to its payload (scheduledAt → Date), tampered
 *   and wrong-shape cursors, mismatched view, over-long cursor, search trim/blank/max, extra keys stripped.
 */
import { describe, it, expect } from "vitest";
import {
  listRestaurantsQuerySchema,
  listCustomerReservationsQuerySchema,
  listOwnerReservationsQuerySchema,
} from "@/validation/index.js";
import { encodeCursor } from "@/utils/index.js";

const RESTAURANT_ID = "0b9d7a8e-1f3c-4d2a-9b6e-5c4f3a2b1d0e";
const RESERVATION_ID = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const SCHEDULED_AT = "2026-12-01T19:00:00.000Z";

/** Field names (path[0]) of every issue — what the validate middleware reports to clients. */
function issueFields(result: {
  success: boolean;
  error?: { issues: { path: PropertyKey[] }[] };
}): string[] {
  return (result.error?.issues ?? []).map((issue) => String(issue.path[0]));
}

describe("listRestaurantsQuerySchema", () => {
  it("defaults limit to 20 and leaves cursor undefined", () => {
    expect(listRestaurantsQuerySchema.parse({})).toEqual({ limit: 20 });
  });

  it("coerces a numeric string limit", () => {
    expect(listRestaurantsQuerySchema.parse({ limit: "24" }).limit).toBe(24);
  });

  it.each(["0", "101", "abc", "2.5"])("rejects limit=%s on field limit", (limit) => {
    const result = listRestaurantsQuerySchema.safeParse({ limit });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["limit"]);
  });

  it("accepts limit at both bounds (1 and 100)", () => {
    expect(listRestaurantsQuerySchema.parse({ limit: "1" }).limit).toBe(1);
    expect(listRestaurantsQuerySchema.parse({ limit: "100" }).limit).toBe(100);
  });

  it("decodes a valid restaurant cursor to its payload", () => {
    const payload = { sort: "name", name: "Bistro", id: RESTAURANT_ID };

    const parsed = listRestaurantsQuerySchema.parse({ cursor: encodeCursor(payload) });

    expect(parsed.cursor).toEqual(payload);
  });

  it.each([
    ["garbage", "not-a-cursor!!"],
    ["valid base64 of non-JSON", Buffer.from("hello", "utf8").toString("base64url")],
    ["wrong sort tag", encodeCursor({ sort: "rating", name: "Bistro", id: RESTAURANT_ID })],
    ["non-uuid id", encodeCursor({ sort: "name", name: "Bistro", id: "42" })],
    ["missing name", encodeCursor({ sort: "name", id: RESTAURANT_ID })],
  ])("rejects a tampered cursor (%s) on field cursor", (_label, cursor) => {
    const result = listRestaurantsQuerySchema.safeParse({ cursor });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it("rejects a cursor longer than 512 characters on field cursor", () => {
    const result = listRestaurantsQuerySchema.safeParse({ cursor: "a".repeat(513) });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it("strips unknown query keys", () => {
    expect(listRestaurantsQuerySchema.parse({ limit: "5", sort: "rating", page: "2" })).toEqual({
      limit: 5,
    });
  });
});

describe("listCustomerReservationsQuerySchema", () => {
  it("defaults view to all and limit to 20", () => {
    expect(listCustomerReservationsQuerySchema.parse({})).toEqual({ view: "all", limit: 20 });
  });

  it.each(["upcoming", "history", "all"])("accepts view=%s", (view) => {
    expect(listCustomerReservationsQuerySchema.parse({ view }).view).toBe(view);
  });

  it("rejects an unknown view on field view", () => {
    const result = listCustomerReservationsQuerySchema.safeParse({ view: "past" });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["view"]);
  });

  it("decodes a cursor whose view matches the request — scheduledAt becomes a Date", () => {
    const cursor = encodeCursor({ view: "history", scheduledAt: SCHEDULED_AT, id: RESERVATION_ID });

    const parsed = listCustomerReservationsQuerySchema.parse({ view: "history", cursor });

    expect(parsed.cursor).toEqual({
      view: "history",
      scheduledAt: new Date(SCHEDULED_AT),
      id: RESERVATION_ID,
    });
  });

  it("rejects a cursor from a different view on field cursor", () => {
    const cursor = encodeCursor({
      view: "upcoming",
      scheduledAt: SCHEDULED_AT,
      id: RESERVATION_ID,
    });

    const result = listCustomerReservationsQuerySchema.safeParse({ view: "history", cursor });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it("rejects a cursor from a different view when view is left to default (all)", () => {
    const cursor = encodeCursor({
      view: "upcoming",
      scheduledAt: SCHEDULED_AT,
      id: RESERVATION_ID,
    });

    const result = listCustomerReservationsQuerySchema.safeParse({ cursor });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it.each([
    [
      "non-ISO scheduledAt",
      encodeCursor({ view: "all", scheduledAt: "yesterday", id: RESERVATION_ID }),
    ],
    ["unknown view", encodeCursor({ view: "past", scheduledAt: SCHEDULED_AT, id: RESERVATION_ID })],
    [
      "restaurant-shaped payload",
      encodeCursor({ sort: "name", name: "Bistro", id: RESTAURANT_ID }),
    ],
  ])("rejects a wrong-shape cursor (%s) on field cursor", (_label, cursor) => {
    const result = listCustomerReservationsQuerySchema.safeParse({ cursor });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it("strips search (customer endpoint ignores it) and other unknown keys", () => {
    expect(listCustomerReservationsQuerySchema.parse({ search: "john", foo: "bar" })).toEqual({
      view: "all",
      limit: 20,
    });
  });
});

describe("listOwnerReservationsQuerySchema", () => {
  it("defaults view to all, limit to 20, and search to undefined", () => {
    const parsed = listOwnerReservationsQuerySchema.parse({});

    expect(parsed.view).toBe("all");
    expect(parsed.limit).toBe(20);
    expect(parsed.search).toBeUndefined();
  });

  it("trims the search term", () => {
    expect(listOwnerReservationsQuerySchema.parse({ search: "  john smi  " }).search).toBe(
      "john smi"
    );
  });

  it("treats a whitespace-only search as no search", () => {
    expect(listOwnerReservationsQuerySchema.parse({ search: "   " }).search).toBeUndefined();
  });

  it("treats an empty search as no search", () => {
    expect(listOwnerReservationsQuerySchema.parse({ search: "" }).search).toBeUndefined();
  });

  it("accepts a 100-character search and rejects 101 on field search", () => {
    expect(listOwnerReservationsQuerySchema.safeParse({ search: "a".repeat(100) }).success).toBe(
      true
    );

    const result = listOwnerReservationsQuerySchema.safeParse({ search: "a".repeat(101) });
    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["search"]);
  });

  it("rejects a cursor from a different view on field cursor", () => {
    const cursor = encodeCursor({ view: "history", scheduledAt: SCHEDULED_AT, id: RESERVATION_ID });

    const result = listOwnerReservationsQuerySchema.safeParse({ view: "upcoming", cursor });

    expect(result.success).toBe(false);
    expect(issueFields(result)).toEqual(["cursor"]);
  });

  it("strips unknown query keys", () => {
    const parsed = listOwnerReservationsQuerySchema.parse({
      view: "upcoming",
      restaurantId: RESTAURANT_ID,
    });

    expect(parsed).not.toHaveProperty("restaurantId");
  });
});
