/**
 * Integration tests for restaurant routes.
 * GET /api/restaurants     — public cursor-paginated list
 * GET /api/restaurants/me  — load owner's own restaurant (private shape)
 * PUT /api/restaurants/me  — partial update of the 5 editable fields
 * Type: integration (supertest + real test DB).
 * Covers: GET list — meta shape + total, limit=2 nextCursor walk returns every row exactly once in
 *   name order (duplicate names included), garbage cursor → 400 on cursor, limit=101 → 400 on limit;
 *   GET /me 200 private shape, GET /me 401/403/404;
 *   PUT 200 name-only, PUT 200 both description locales, PUT 200 EL-only,
 *   PUT 400 empty body / invalid capacity / short name, PUT 401/403/404.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import request from "supertest";
import app from "@/app.js";
import { testPrisma } from "@/tests/helpers/testPrismaClient.js";
import { testSeeds } from "@/tests/helpers/seeds.js";
import { COOKIE_CONFIG } from "@/config/env.js";
import { ERROR_CODES, HTTP_STATUS } from "@/constants/index.js";
import { makeJwt } from "@/tests/helpers/testUtils.js";

let ownerId: string;
let customerId: string;
let ownerNoRestaurantId: string;
let ownerToken: string;
let customerToken: string;
let ownerNoRestaurantToken: string;
let restaurantId: string;

describe("Restaurant /me integration tests", () => {
  // Users are shared infrastructure — created once, not per-test.
  // The restaurant is the subject under test — recreated fresh each test via beforeEach.
  beforeAll(async () => {
    const owner = await testSeeds.createUser({ email: "owner@me-test.com", role: "owner" });
    ownerId = owner.id;
    ownerToken = makeJwt(ownerId, "owner");

    const customer = await testSeeds.createUser({
      email: "customer@me-test.com",
      role: "customer",
    });
    customerId = customer.id;
    customerToken = makeJwt(customerId, "customer");

    const ownerNoRestaurant = await testSeeds.createUser({
      email: "ownernorest@me-test.com",
      role: "owner",
    });
    ownerNoRestaurantId = ownerNoRestaurant.id;
    ownerNoRestaurantToken = makeJwt(ownerNoRestaurantId, "owner");
  });

  beforeEach(async () => {
    // testSeeds.createRestaurant does not accept ownerId — connect after creation
    const restaurant = await testSeeds.createRestaurant();
    restaurantId = restaurant.id;
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: ownerId } } },
    });
  });

  afterEach(async () => {
    // restaurant_translations cascade-delete via schema onDelete: Cascade
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
  });

  afterAll(async () => {
    await testPrisma.user.deleteMany({
      where: { id: { in: [ownerId, customerId, ownerNoRestaurantId] } },
    });
  });

  // ──────────────────────────────────────────────────────────────────────────────
  describe("GET /api/restaurants/me", () => {
    it("returns 200 with private shape for the owner (address, phone, description {en,el})", async () => {
      const res = await request(app)
        .get("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`);

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.success).toBe(true);
      // Oracle: spec §2.4 — private DTO exposes address + phone
      expect(res.body.data).toHaveProperty("address");
      expect(res.body.data).toHaveProperty("phone");
      // Oracle: description is always an object { en, el }; el null when no EL row seeded
      expect(res.body.data.description).toEqual({ en: "A test restaurant", el: null });
      // No password leak anywhere in the response
      expect(JSON.stringify(res.body)).not.toContain("password");
    });

    it("returns 401 when no cookie is sent", async () => {
      const res = await request(app).get("/api/restaurants/me");
      expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
    });

    it("returns 403 for customer token (requireRole rejects)", async () => {
      const res = await request(app)
        .get("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`);

      expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
    });

    it("returns 404 for an owner who has no restaurant", async () => {
      const res = await request(app)
        .get("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerNoRestaurantToken}`);

      expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────────
  describe("PUT /api/restaurants/me", () => {
    it("returns 200 and updates only the name — other fields unchanged", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({ name: "Renamed Bistro" });

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.data.name).toBe("Renamed Bistro");

      // Verify via DB that other fields are untouched
      const db = await testPrisma.restaurant.findUnique({ where: { id: restaurantId } });
      expect(db?.name).toBe("Renamed Bistro");
      expect(db?.capacity).toBe(5); // seed default unchanged
    });

    it("returns 200 and writes both description locales atomically", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({ description: { en: "New EN", el: "Νέο EL" } });

      expect(res.status).toBe(HTTP_STATUS.OK);

      // Oracle: EN goes to Restaurant.description; EL goes to restaurant_translations row
      const db = await testPrisma.restaurant.findUnique({ where: { id: restaurantId } });
      expect(db?.description).toBe("New EN");

      const elRow = await testPrisma.restaurantTranslation.findUnique({
        where: { restaurantId_locale: { restaurantId, locale: "el" } },
      });
      expect(elRow?.description).toBe("Νέο EL");
    });

    it("returns 200 and upserts EL translation only — canonical description unchanged", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({ description: { el: "Μόνο EL" } });

      expect(res.status).toBe(HTTP_STATUS.OK);

      const db = await testPrisma.restaurant.findUnique({ where: { id: restaurantId } });
      expect(db?.description).toBe("A test restaurant"); // seed value, unchanged

      const elRow = await testPrisma.restaurantTranslation.findUnique({
        where: { restaurantId_locale: { restaurantId, locale: "el" } },
      });
      expect(elRow?.description).toBe("Μόνο EL");
    });

    it("returns 400 for an empty body {} (refine: at least one field required)", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({});

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    });

    it("returns 400 for capacity: 0", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({ capacity: 0 });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    });

    it("returns 400 for a name shorter than 4 chars", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
        .send({ name: "ab" });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    });

    it("returns 401 when no cookie is sent", async () => {
      const res = await request(app).put("/api/restaurants/me").send({ name: "Valid Name" });

      expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
    });

    it("returns 403 for customer token", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`)
        .send({ name: "Valid Name" });

      expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
    });

    it("returns 404 for an owner who has no restaurant", async () => {
      const res = await request(app)
        .put("/api/restaurants/me")
        .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerNoRestaurantToken}`)
        .send({ name: "Valid Name" });

      expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
    });
  });
});

// Oracle: plan API contract — limit default 20 / max 100; sort (name ASC, id ASC); meta { nextCursor,
// hasMore, total }; nextCursor null when hasMore false; total = all matching rows ignoring the cursor;
// invalid cursor / limit → 400 VALIDATION_ERROR on that field.
describe("GET /api/restaurants — cursor pagination", () => {
  interface ListBody {
    data: { id: string; name: string }[];
    meta: { nextCursor: string | null; hasMore: boolean; total: number };
  }

  const seededIds: string[] = [];
  let prefix: string;

  beforeAll(async () => {
    // no punctuation in the prefix — collations may ignore it when ordering
    prefix = `ZZRT${Date.now()}`;
    // inserted out of order, plus a duplicate name, to exercise the (name, id) sort end to end
    for (const suffix of ["C", "A", "B", "B"]) {
      const restaurant = await testSeeds.createRestaurant({ name: `${prefix}${suffix}` });
      seededIds.push(restaurant.id);
    }
  });

  afterAll(async () => {
    await testPrisma.restaurant.deleteMany({ where: { id: { in: seededIds } } });
  });

  /** Follows nextCursor from the first page until hasMore is false; returns every page body. */
  async function walkAllPages(limit: number): Promise<ListBody[]> {
    const pages: ListBody[] = [];
    let cursor: string | null = null;
    // bounded — a cursor that never advances must fail the test, not hang it
    for (let pageNo = 0; pageNo < 200; pageNo += 1) {
      const res = await request(app)
        .get("/api/restaurants")
        .query(cursor ? { limit, cursor } : { limit });
      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      pages.push(body);
      if (!body.meta.hasMore) return pages;
      cursor = body.meta.nextCursor;
    }
    throw new Error("cursor walk did not terminate");
  }

  it("returns data plus meta { nextCursor, hasMore, total }, with total = every restaurant", async () => {
    const res = await request(app).get("/api/restaurants").query({ limit: 2 });

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.meta).toEqual({
      nextCursor: expect.any(String),
      hasMore: true,
      total: await testPrisma.restaurant.count(),
    });
  });

  it("walking nextCursor with limit=2 returns every restaurant exactly once, in name order", async () => {
    const pages = await walkAllPages(2);
    const ids = pages.flatMap((page) => page.data.map((r) => r.id));
    const names = pages.flatMap((page) => page.data.map((r) => r.name));

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(pages[0].meta.total);
    expect(ids).toEqual(expect.arrayContaining(seededIds));
    // our rows, relative to each other: A, B, B, C
    const ourNames = names.filter((name) => name.startsWith(prefix));
    expect(ourNames).toEqual([`${prefix}A`, `${prefix}B`, `${prefix}B`, `${prefix}C`]);
    // the last page carries no cursor
    expect(pages[pages.length - 1].meta).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("returns 400 VALIDATION_ERROR on field cursor for a garbage cursor", async () => {
    const res = await request(app).get("/api/restaurants").query({ cursor: "garbage" });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["cursor"]);
  });

  it("returns 400 VALIDATION_ERROR on field limit for limit=101", async () => {
    const res = await request(app).get("/api/restaurants").query({ limit: 101 });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["limit"]);
  });
});

// Oracle: design doc "1a — Categorisation" — the public restaurant shape gains priceLevel, website
// and tags: { key, category }[] on list and detail; cuisine sorts before feature, then by key.
describe("GET /api/restaurants — price level, website and tags", () => {
  const website = "https://example.com/tagged";
  let taggedId: string;
  let expectedTags: { key: string; category: string }[];
  const tagIds: string[] = [];

  beforeAll(async () => {
    // digits sort before letters, so this row is always on the first page
    const restaurant = await testSeeds.createRestaurant({
      name: `000TAGS${Date.now()}`,
      priceLevel: 2,
      website,
    });
    taggedId = restaurant.id;
    const feature = await testSeeds.createTag(taggedId, { name: "aaa", category: "feature" });
    const cuisine = await testSeeds.createTag(taggedId, { name: "zzz", category: "cuisine" });
    tagIds.push(feature.id, cuisine.id);
    expectedTags = [
      { key: cuisine.key, category: "cuisine" },
      { key: feature.key, category: "feature" },
    ];
  });

  afterAll(async () => {
    await testPrisma.restaurant.deleteMany({ where: { id: taggedId } });
    await testPrisma.tag.deleteMany({ where: { id: { in: tagIds } } });
  });

  it("detail includes priceLevel, website and ordered tags", async () => {
    const res = await request(app).get(`/api/restaurants/${taggedId}`);

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.data).toMatchObject({ priceLevel: 2, website });
    expect(res.body.data.tags).toEqual(expectedTags);
  });

  it("list includes priceLevel, website and ordered tags", async () => {
    const res = await request(app).get("/api/restaurants").query({ limit: 100 });

    expect(res.status).toBe(HTTP_STATUS.OK);
    const row = (res.body.data as { id: string; tags: unknown }[]).find((r) => r.id === taggedId);
    expect(row).toMatchObject({ priceLevel: 2, website });
    expect(row?.tags).toEqual(expectedTags);
  });
});
