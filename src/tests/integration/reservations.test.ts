/**
 * Integration tests for reservation routes (POST /create, GET /my-reservations,
 * GET /my-reservations/restaurants, PUT /:id, DELETE /:id, POST /:id/resolve, GET /owner-reservations).
 * Type: integration (real I/O — supertest + test DB).
 * Covers: POST /create 201 happy path, POST /create 401 no auth, POST /create 403 wrong role,
 *   POST /create 404 restaurant not found, POST /create 400 within 4h of existing reservation,
 *   POST /create 400 restaurant at capacity, POST /create 400 less than 30 min from now,
 *   POST /create 400 more than 2 months in advance,
 *   GET /my-reservations 200 cross-customer isolation, GET /my-reservations 401 no auth,
 *   GET /my-reservations 403 owner role rejected,
 *   GET /owner-reservations 200 cross-restaurant isolation, GET /owner-reservations 401 no auth,
 *   GET /owner-reservations 403 customer role rejected, wrong role + invalid cursor still 403 (both routes),
 *   GET list pagination — meta shape, limit=2/1 nextCursor walks return every row exactly once in
 *   contract order (incl. a scheduledAt tie), view=upcoming (active incl. past, ASC) / history
 *   (non-active, DESC) / all (DESC), owner search "john smi" + total, search combined with view,
 *   customer search stripped, cross-view cursor / garbage cursor / limit=101 → 400 VALIDATION_ERROR,
 *   owner view=to-resolve (window now − 24h < scheduledAt ≤ now, active only, oldest first, total),
 *   owner from/to ([from, to), total, combined with search, cursor walk), history status=no-show,
 *   to-resolve + from → 400,
 *   GET /my-reservations/restaurants 200 (each booked restaurant once, name order, canceled counts,
 *   other customer's excluded) / 200 [] / 403 owner / 401 no auth, GET /my-reservations?restaurantId
 *   (only that restaurant's rows + total, never-booked → empty page, not-a-uuid → 400),
 *   PUT /:id 200 happy path (update scheduledAt), PUT /:id 400 empty body (Zod refine),
 *   PUT /:id 400 non-active reservation, PUT /:id 403 cross-user update,
 *   PUT /:id 403 owner role rejected, PUT /:id 401 no auth, PUT /:id 404 not found,
 *   DELETE /:id 200 soft cancel (status = canceled), DELETE /:id 401 no auth,
 *   DELETE /:id 403 owner role rejected, DELETE /:id 403 cross-user cancel,
 *   DELETE /:id 400 cancel already-canceled, DELETE /:id 404 not found,
 *   POST /:id/resolve 200 mark completed (resolvedBy owner + resolvedAt stored), POST /:id/resolve 200 mark no-show,
 *   POST /:id/resolve 400 non-active reservation, POST /:id/resolve 400 outside resolve window
 *   (future / 25h old), POST /:id/resolve 401 no auth,
 *   POST /:id/resolve 403 customer role rejected,
 *   POST /:id/resolve 403 wrong restaurant owner, POST /:id/resolve 404 not found.
 * Not yet covered: POST /create 400 validation error (invalid restaurantId param format);
 *   PUT /:id booking-window constraint violations (30min/2month/4h/capacity — same rules as
 *   create, already tested on the create endpoint above);
 *   POST /:id/resolve 400 owner has no restaurant.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import request from "supertest";
import app from "@/app.js";
import { testPrisma } from "@/tests/helpers/testPrismaClient.js";
import { testSeeds } from "@/tests/helpers/seeds.js";
import { COOKIE_CONFIG } from "@/config/env.js";
import { ERROR_CODES, HTTP_STATUS } from "@/constants/index.js";
import { makeJwt } from "@/tests/helpers/testUtils.js";

let customerId: string;
let customer2Id: string;
let ownerId: string;
let restaurantId: string;
let customerToken: string;
let ownerToken: string;

describe("Reservation integration tests", () => {
  // Users and restaurant are shared infrastructure — created once, not per-test.
  // Reservations (the subject under test) are cleared in afterEach.
  beforeAll(async () => {
    const customer = await testSeeds.createUser({
      email: "cust1@res-test.com",
      role: "customer",
    });
    customerId = customer.id;
    customerToken = makeJwt(customerId, "customer");

    const customer2 = await testSeeds.createUser({
      email: "cust2@res-test.com",
      role: "customer",
    });
    customer2Id = customer2.id;

    const owner = await testSeeds.createUser({
      email: "owner@res-test.com",
      role: "owner",
    });
    ownerId = owner.id;
    ownerToken = makeJwt(ownerId, "owner");

    const restaurant = await testSeeds.createRestaurant({ capacity: 2 });
    restaurantId = restaurant.id;
    // testSeeds.createRestaurant does not accept ownerId — connect after creation
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: ownerId } } },
    });
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
    await testPrisma.user.deleteMany({
      where: { id: { in: [customerId, customer2Id, ownerId] } },
    });
  });

  afterEach(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
  });

  it("rejects a reservation within 4 hours of an existing one for the same customer", async () => {
    // 5h from now — safely inside the 2-month booking window
    const base = new Date(Date.now() + 5 * 60 * 60 * 1000);
    await testSeeds.createReservation({ restaurantId, customerId, scheduledAt: base });

    // 2h after base — inside the 4-hour conflict window
    const conflict = new Date(base.getTime() + 2 * 60 * 60 * 1000);
    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`)
      .send({ scheduledAt: conflict.toISOString(), people: 2 });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.message).toMatch(/4 hours/);
    expect(res.body.code).toBe(ERROR_CODES.RESERVATION_TIME_CONFLICT);
  });

  it("rejects a reservation when the restaurant is at capacity for that slot", async () => {
    // capacity = 2 — fill both slots, then attempt a third
    const slot = new Date(Date.now() + 25 * 60 * 60 * 1000);
    await testSeeds.createReservation({ restaurantId, customerId, scheduledAt: slot });
    await testSeeds.createReservation({
      restaurantId,
      customerId: customer2Id,
      scheduledAt: slot,
    });

    const customer3 = await testSeeds.createUser({
      email: "cust3@res-test.com",
      role: "customer",
    });
    const token3 = makeJwt(customer3.id, "customer");

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token3}`)
      .send({ scheduledAt: slot.toISOString(), people: 1 });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.message).toMatch(/fully booked/);

    // customer3 is not in the shared beforeAll users — clean up explicitly
    await testPrisma.user.delete({ where: { id: customer3.id } });
  });

  it("rejects a reservation scheduled less than 30 minutes from now", async () => {
    const tooSoon = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes from now

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`)
      .send({ scheduledAt: tooSoon.toISOString(), people: 2 });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.message).toMatch(/30 minutes/);
  });

  it("rejects a reservation more than 2 months in advance", async () => {
    const tooFar = new Date();
    tooFar.setMonth(tooFar.getMonth() + 3);

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`)
      .send({ scheduledAt: tooFar.toISOString(), people: 2 });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.message).toMatch(/2 months/);
  });

  it("sets status to canceled and does NOT delete the row", async () => {
    // Confirms soft-delete: history must be preserved, not hard-deleted
    const scheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId,
      scheduledAt,
    });

    const res = await request(app)
      .delete(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`);

    expect(res.status).toBe(HTTP_STATUS.OK);

    const row = await testPrisma.reservation.findUnique({
      where: { id: reservation.id },
    });
    expect(row).not.toBeNull();
    expect(row?.status).toBe("canceled");
  });

  it("GET /my-reservations returns only the authenticated customer's reservations", async () => {
    // A customer must never see another customer's reservation data
    const ownReservation = await testSeeds.createReservation({ restaurantId, customerId });
    await testSeeds.createReservation({ restaurantId, customerId: customer2Id });

    const res = await request(app)
      .get("/api/reservations/my-reservations")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${customerToken}`);

    expect(res.status).toBe(HTTP_STATUS.OK);
    const ids = res.body.data.map((r: { id: string }) => r.id);
    expect(ids).toContain(ownReservation.id);
    expect(ids.every((id: string) => id === ownReservation.id)).toBe(true);
  });

  it("GET /owner-reservations returns only the owner's restaurant reservations", async () => {
    // An owner must only see reservations for their own restaurant
    await testSeeds.createReservation({ restaurantId, customerId });
    await testSeeds.createReservation({ restaurantId, customerId: customer2Id });

    const res = await request(app)
      .get("/api/reservations/owner-reservations")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`);

    expect(res.status).toBe(HTTP_STATUS.OK);
    const reservations = res.body.data as Array<{ restaurantId: string }>;
    expect(reservations).toHaveLength(2);
    expect(reservations.every((r) => r.restaurantId === restaurantId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// POST /api/reservations/restaurants/:restaurantId — happy path and auth guards
// ---------------------------------------------------------------------------

describe("POST /api/reservations/restaurants/:restaurantId — happy path and auth guards", () => {
  let customer: { id: string };
  let owner: { id: string };
  let restaurantId: string;

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "res-create-cust@test.com", role: "customer" });
    owner = await testSeeds.createUser({ email: "res-create-owner@test.com", role: "owner" });
    const restaurant = await testSeeds.createRestaurant({ capacity: 3 });
    restaurantId = restaurant.id;
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: owner.id } } },
    });
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
    await testPrisma.user.deleteMany({ where: { id: { in: [customer.id, owner.id] } } });
  });

  afterEach(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
  });

  it("responds 201 and returns the new reservation for an authenticated customer", async () => {
    const scheduledAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // 2h from now
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: scheduledAt.toISOString(), people: 2 });

    expect(res.status).toBe(HTTP_STATUS.CREATED);
    expect(res.body.success).toBe(true);
    expect(res.body.data.restaurantId).toBe(restaurantId);
  });

  it("responds 401 when no cookie is sent", async () => {
    const scheduledAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .send({ scheduledAt: scheduledAt.toISOString(), people: 1 });

    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("responds 403 when an owner token is used on a customer-only route", async () => {
    const scheduledAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const token = makeJwt(owner.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/restaurants/${restaurantId}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: scheduledAt.toISOString(), people: 1 });

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 404 when the restaurant does not exist", async () => {
    const scheduledAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .post("/api/reservations/restaurants/00000000-0000-0000-0000-000000000000")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: scheduledAt.toISOString(), people: 1 });

    expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// Route auth guards — GET /my-reservations and GET /owner-reservations
// ---------------------------------------------------------------------------

describe("Route auth guards — GET /my-reservations and GET /owner-reservations", () => {
  let customer: { id: string };
  let owner: { id: string };

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "res-guard-cust@test.com", role: "customer" });
    owner = await testSeeds.createUser({ email: "res-guard-owner@test.com", role: "owner" });
  });

  afterAll(async () => {
    await testPrisma.user.deleteMany({ where: { id: { in: [customer.id, owner.id] } } });
  });

  it("GET /my-reservations: responds 401 when no cookie is sent", async () => {
    const res = await request(app).get("/api/reservations/my-reservations");
    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("GET /my-reservations: responds 403 when an owner token is used", async () => {
    const token = makeJwt(owner.id, "owner");

    const res = await request(app)
      .get("/api/reservations/my-reservations")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("GET /owner-reservations: responds 401 when no cookie is sent", async () => {
    const res = await request(app).get("/api/reservations/owner-reservations");
    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("GET /owner-reservations: responds 403 when a customer token is used", async () => {
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .get("/api/reservations/owner-reservations")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  // Plan "Key gotchas": role checks run before query validation — a wrong role is a 403, not a 400.
  it("GET /owner-reservations: customer gets 403 even with an invalid cursor", async () => {
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .get("/api/reservations/owner-reservations")
      .query({ cursor: "garbage", limit: 500 })
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("GET /my-reservations: owner gets 403 even with an invalid cursor", async () => {
    const token = makeJwt(owner.id, "owner");

    const res = await request(app)
      .get("/api/reservations/my-reservations")
      .query({ cursor: "garbage", view: "nope" })
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });
});

// ---------------------------------------------------------------------------
// PUT /api/reservations/:id — update reservation
// ---------------------------------------------------------------------------

describe("PUT /api/reservations/:id — update reservation", () => {
  let customer: { id: string };
  let customer2: { id: string };
  let owner: { id: string };
  let restaurantId: string;

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "res-put-cust@test.com", role: "customer" });
    customer2 = await testSeeds.createUser({ email: "res-put-cust2@test.com", role: "customer" });
    owner = await testSeeds.createUser({ email: "res-put-owner@test.com", role: "owner" });
    const restaurant = await testSeeds.createRestaurant({ capacity: 5 });
    restaurantId = restaurant.id;
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: owner.id } } },
    });
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
    await testPrisma.user.deleteMany({
      where: { id: { in: [customer.id, customer2.id, owner.id] } },
    });
  });

  afterEach(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
  });

  it("responds 200 and updates scheduledAt for an active reservation", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000); // 6h from now
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.success).toBe(true);
  });

  it("responds 400 when the request body is empty (Zod refine: at least one field required)", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({});

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  it("responds 400 when the reservation is not active (already canceled)", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
      status: "canceled",
    });
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000);
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  it("responds 403 when a customer tries to update another customer's reservation", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const token2 = makeJwt(customer2.id, "customer");
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000);

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token2}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 403 when an owner token is used on a customer-only route", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const ownerToken = makeJwt(owner.id, "owner");
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000);

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 401 when no cookie is sent", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000);

    const res = await request(app)
      .put(`/api/reservations/${reservation.id}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("responds 404 when the reservation does not exist", async () => {
    const token = makeJwt(customer.id, "customer");
    const newTime = new Date(Date.now() + 6 * 60 * 60 * 1000);

    const res = await request(app)
      .put("/api/reservations/00000000-0000-0000-0000-000000000000")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ scheduledAt: newTime.toISOString() });

    expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/reservations/:id — auth guards and cross-user protection
// ---------------------------------------------------------------------------

describe("DELETE /api/reservations/:id — auth guards and cross-user protection", () => {
  let customer: { id: string };
  let customer2: { id: string };
  let owner: { id: string };
  let restaurantId: string;

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "res-del-cust@test.com", role: "customer" });
    customer2 = await testSeeds.createUser({ email: "res-del-cust2@test.com", role: "customer" });
    owner = await testSeeds.createUser({ email: "res-del-owner@test.com", role: "owner" });
    const restaurant = await testSeeds.createRestaurant({ capacity: 5 });
    restaurantId = restaurant.id;
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: owner.id } } },
    });
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
    await testPrisma.user.deleteMany({
      where: { id: { in: [customer.id, customer2.id, owner.id] } },
    });
  });

  afterEach(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
  });

  it("responds 401 when no cookie is sent", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });

    const res = await request(app).delete(`/api/reservations/${reservation.id}`);

    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("responds 403 when an owner token is used on a customer-only route", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const ownerToken = makeJwt(owner.id, "owner");

    const res = await request(app)
      .delete(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${ownerToken}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 403 when a customer tries to cancel another customer's reservation", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
    });
    const token2 = makeJwt(customer2.id, "customer");

    const res = await request(app)
      .delete(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token2}`);

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 400 when the reservation is already canceled", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId,
      customerId: customer.id,
      status: "canceled",
    });
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .delete(`/api/reservations/${reservation.id}`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  it("responds 404 when the reservation does not exist", async () => {
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .delete("/api/reservations/00000000-0000-0000-0000-000000000000")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);

    expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// POST /api/reservations/:id/resolve
// ---------------------------------------------------------------------------

describe("POST /api/reservations/:id/resolve", () => {
  const HOUR_MS = 60 * 60 * 1000;
  // inside the owner resolve window — the seed default (now + 3h) is too early to resolve
  const oneHourAgo = (): Date => new Date(Date.now() - HOUR_MS);
  let customer: { id: string };
  let owner1: { id: string };
  let owner2: { id: string };
  let restaurant1Id: string;
  let restaurant2Id: string;

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "res-resolve-cust@test.com", role: "customer" });
    owner1 = await testSeeds.createUser({ email: "res-resolve-owner1@test.com", role: "owner" });
    owner2 = await testSeeds.createUser({ email: "res-resolve-owner2@test.com", role: "owner" });

    const restaurant1 = await testSeeds.createRestaurant({ capacity: 5 });
    restaurant1Id = restaurant1.id;
    await testPrisma.restaurant.update({
      where: { id: restaurant1Id },
      data: { owner: { connect: { id: owner1.id } } },
    });

    const restaurant2 = await testSeeds.createRestaurant({ capacity: 5 });
    restaurant2Id = restaurant2.id;
    await testPrisma.restaurant.update({
      where: { id: restaurant2Id },
      data: { owner: { connect: { id: owner2.id } } },
    });
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({
      where: { restaurantId: { in: [restaurant1Id, restaurant2Id] } },
    });
    await testPrisma.restaurant.deleteMany({
      where: { id: { in: [restaurant1Id, restaurant2Id] } },
    });
    await testPrisma.user.deleteMany({
      where: { id: { in: [customer.id, owner1.id, owner2.id] } },
    });
  });

  afterEach(async () => {
    await testPrisma.reservation.deleteMany({
      where: { restaurantId: { in: [restaurant1Id, restaurant2Id] } },
    });
  });

  it("responds 200, marks the reservation as completed and records the owner as resolver", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
      scheduledAt: oneHourAgo(),
    });
    const token = makeJwt(owner1.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.data.status).toBe("completed");
    // Oracle: plan D7 — owner resolve stores resolvedBy "owner" + resolvedAt (not exposed in the DTO, D8)
    const stored = await testPrisma.reservation.findUnique({ where: { id: reservation.id } });
    expect(stored?.resolvedBy).toBe("owner");
    expect(stored?.resolvedAt).toBeInstanceOf(Date);
  });

  it("responds 200 and marks the reservation as no-show", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
      scheduledAt: oneHourAgo(),
    });
    const token = makeJwt(owner1.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "no-show" });

    expect(res.status).toBe(HTTP_STATUS.OK);
    // reservationOutputDTO maps Prisma "no_show" → API "no-show" (brain gotcha)
    expect(res.body.data.status).toBe("no-show");
  });

  it("responds 400 when the reservation is not active (already canceled)", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
      status: "canceled",
    });
    const token = makeJwt(owner1.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.code).toBe(ERROR_CODES.RESERVATION_NOT_ACTIVE);
  });

  // Oracle: plan D4 — owners may resolve only within [scheduledAt, scheduledAt + 24h)
  it.each([
    ["a future reservation", () => new Date(Date.now() + 3 * HOUR_MS)],
    ["a reservation 25h old", () => new Date(Date.now() - 25 * HOUR_MS)],
  ])("responds 400 RESERVATION_OUTSIDE_RESOLVE_WINDOW for %s", async (_label, scheduledAt) => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
      scheduledAt: scheduledAt(),
    });
    const token = makeJwt(owner1.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.code).toBe(ERROR_CODES.RESERVATION_OUTSIDE_RESOLVE_WINDOW);
    const stored = await testPrisma.reservation.findUnique({ where: { id: reservation.id } });
    expect(stored?.status).toBe("active");
  });

  it("responds 401 when no cookie is sent", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
    });

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
  });

  it("responds 403 when a customer token is used on an owner-only route", async () => {
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
    });
    const token = makeJwt(customer.id, "customer");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 403 when an owner tries to resolve a reservation at another owner's restaurant", async () => {
    // reservation at restaurant1 (owned by owner1) — owner2 must be rejected
    const reservation = await testSeeds.createReservation({
      restaurantId: restaurant1Id,
      customerId: customer.id,
    });
    const owner2Token = makeJwt(owner2.id, "owner");

    const res = await request(app)
      .post(`/api/reservations/${reservation.id}/resolve`)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${owner2Token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  it("responds 404 when the reservation does not exist", async () => {
    const token = makeJwt(owner1.id, "owner");

    const res = await request(app)
      .post("/api/reservations/00000000-0000-0000-0000-000000000000/resolve")
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`)
      .send({ status: "completed" });

    expect(res.status).toBe(HTTP_STATUS.NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// GET list routes — cursor pagination, view, search
// ---------------------------------------------------------------------------

// Oracle: plan API contract — view upcoming = status active (incl. unresolved past ones), sorted
// (scheduledAt ASC, id ASC); history = status != active and all = no filter, both (scheduledAt DESC,
// id DESC); search = every word must hit firstname / lastname / email; meta.total = all rows matching
// view + search + scope; invalid cursor, cross-view cursor, limit > 100 → 400 VALIDATION_ERROR.
describe("GET list routes — cursor pagination, view, search", () => {
  interface ListBody {
    data: { id: string; status: string }[];
    meta: { nextCursor: string | null; hasMore: boolean; total: number };
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  // Rows are seeded directly (testSeeds bypasses booking rules), so fixed instants are fine.
  const BASE = new Date(Date.UTC(2030, 2, 1, 19, 0, 0));
  const PAST = new Date(Date.UTC(2020, 0, 1, 19, 0, 0));

  let owner: { id: string };
  let john: { id: string };
  let mary: { id: string };
  let restaurantId: string;
  let ownerToken: string;
  let maryToken: string;
  // seeded reservation ids, by name
  const r: Record<string, string> = {};

  beforeAll(async () => {
    owner = await testSeeds.createUser({ email: "page-owner@res-test.com", role: "owner" });
    john = await testSeeds.createUser({
      email: "jsmith@page-test.com",
      role: "customer",
      firstname: "John",
      lastname: "Smith",
    });
    mary = await testSeeds.createUser({
      email: "mjones@page-test.com",
      role: "customer",
      firstname: "Mary",
      lastname: "Jones",
    });
    ownerToken = makeJwt(owner.id, "owner");
    maryToken = makeJwt(mary.id, "customer");

    const restaurant = await testSeeds.createRestaurant({ capacity: 10 });
    restaurantId = restaurant.id;
    await testPrisma.restaurant.update({
      where: { id: restaurantId },
      data: { owner: { connect: { id: owner.id } } },
    });

    const seed = async (
      name: string,
      customerId: string,
      scheduledAt: Date,
      status: "active" | "canceled" | "completed" | "no_show"
    ): Promise<void> => {
      r[name] = (
        await testSeeds.createReservation({ restaurantId, customerId, scheduledAt, status })
      ).id;
    };
    // johnActiveA and johnActiveB share a scheduledAt — the id tiebreak decides their order
    await seed("johnActiveA", john.id, new Date(BASE.getTime() + DAY_MS), "active");
    await seed("johnActiveB", john.id, new Date(BASE.getTime() + DAY_MS), "active");
    await seed("johnCanceled", john.id, new Date(BASE.getTime() + 2 * DAY_MS), "canceled");
    await seed("maryActive", mary.id, new Date(BASE.getTime() + 3 * DAY_MS), "active");
    await seed("maryNoShow", mary.id, new Date(BASE.getTime() + 4 * DAY_MS), "no_show");
    await seed("maryCompleted", mary.id, new Date(BASE.getTime() - DAY_MS), "completed");
    // past but never resolved by the owner — still "upcoming" per the contract
    await seed("maryPastActive", mary.id, PAST, "active");
  });

  afterAll(async () => {
    await testPrisma.reservation.deleteMany({ where: { restaurantId } });
    await testPrisma.restaurant.delete({ where: { id: restaurantId } });
    await testPrisma.user.deleteMany({ where: { id: { in: [owner.id, john.id, mary.id] } } });
  });

  /** The two tied rows in (id ASC) order — Postgres compares uuids bytewise, same as lowercase hex. */
  function johnTiesAsc(): string[] {
    return [r.johnActiveA, r.johnActiveB].sort();
  }

  async function getList(path: string, token: string, query: Record<string, string | number>) {
    return request(app)
      .get(`/api/reservations/${path}`)
      .query(query)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);
  }

  /** Follows nextCursor until hasMore is false; returns every id in page order. */
  async function walkIds(
    path: string,
    token: string,
    query: Record<string, string | number>
  ): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | null = null;
    // bounded — a cursor that never advances must fail the test, not hang it
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const res = await getList(path, token, cursor ? { ...query, cursor } : query);
      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      ids.push(...body.data.map((row) => row.id));
      if (!body.meta.hasMore) {
        expect(body.meta.nextCursor).toBeNull();
        return ids;
      }
      cursor = body.meta.nextCursor;
    }
    throw new Error("cursor walk did not terminate");
  }

  describe("GET /owner-reservations", () => {
    it("returns meta { nextCursor, hasMore, total } next to data", async () => {
      const res = await getList("owner-reservations", ownerToken, { limit: 2 });

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.meta).toEqual({ nextCursor: expect.any(String), hasMore: true, total: 7 });
    });

    it("view=all (default): walking with limit=2 returns every row exactly once, newest first", async () => {
      const ids = await walkIds("owner-reservations", ownerToken, { limit: 2 });

      expect(ids).toEqual([
        r.maryNoShow,
        r.maryActive,
        r.johnCanceled,
        ...johnTiesAsc().reverse(),
        r.maryCompleted,
        r.maryPastActive,
      ]);
    });

    it("view=upcoming: only active rows (past unresolved included), soonest first, walked with limit=2", async () => {
      const ids = await walkIds("owner-reservations", ownerToken, { view: "upcoming", limit: 2 });

      expect(ids).toEqual([r.maryPastActive, ...johnTiesAsc(), r.maryActive]);
    });

    it("view=history: every non-active row, newest first, with total counting only those", async () => {
      const res = await getList("owner-reservations", ownerToken, { view: "history" });

      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual([
        r.maryNoShow,
        r.johnCanceled,
        r.maryCompleted,
      ]);
      expect(body.data.every((row) => row.status !== "active")).toBe(true);
      expect(body.meta.total).toBe(3);
    });

    it("search 'john smi' returns only John Smith's rows, and total reflects the search", async () => {
      const res = await getList("owner-reservations", ownerToken, { search: "john smi" });

      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id).sort()).toEqual(
        [r.johnActiveA, r.johnActiveB, r.johnCanceled].sort()
      );
      expect(body.meta.total).toBe(3);
    });

    it("search combines with view — total reflects both", async () => {
      const res = await getList("owner-reservations", ownerToken, {
        view: "upcoming",
        search: "SMITH",
      });

      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual(johnTiesAsc());
      expect(body.meta.total).toBe(2);
    });

    it("a cursor from view=upcoming used with view=history → 400 on field cursor", async () => {
      const first = await getList("owner-reservations", ownerToken, { view: "upcoming", limit: 1 });
      const upcomingCursor = (first.body as ListBody).meta.nextCursor as string;

      const res = await getList("owner-reservations", ownerToken, {
        view: "history",
        cursor: upcomingCursor,
      });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["cursor"]);
    });

    it("garbage cursor → 400 VALIDATION_ERROR on field cursor", async () => {
      const res = await getList("owner-reservations", ownerToken, { cursor: "garbage" });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["cursor"]);
    });

    it("limit=101 → 400 VALIDATION_ERROR on field limit", async () => {
      const res = await getList("owner-reservations", ownerToken, { limit: 101 });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["limit"]);
    });

    // Oracle: plan D5 + DOMAIN.md resolve window — active and now − 24h < scheduledAt ≤ now, oldest first.
    it("view=to-resolve: only active rows inside the owner's resolve window now, oldest first", async () => {
      const HOUR_MS = 60 * 60 * 1000;
      const now = Date.now();
      const seedRelative = async (
        offsetMs: number,
        status: "active" | "completed"
      ): Promise<string> =>
        (
          await testSeeds.createReservation({
            restaurantId,
            customerId: john.id,
            scheduledAt: new Date(now + offsetMs),
            status,
          })
        ).id;
      const oneHourAgo = await seedRelative(-HOUR_MS, "active");
      const almostDayAgo = await seedRelative(-(24 * HOUR_MS - 60 * 1000), "active");
      const extraIds = [
        oneHourAgo,
        almostDayAgo,
        await seedRelative(-25 * HOUR_MS, "active"),
        await seedRelative(HOUR_MS, "active"),
        await seedRelative(-HOUR_MS, "completed"),
      ];

      try {
        const res = await getList("owner-reservations", ownerToken, { view: "to-resolve" });

        expect(res.status).toBe(HTTP_STATUS.OK);
        const body = res.body as ListBody;
        // the shared rows are in 2020 / 2030, far outside the window
        expect(body.data.map((row) => row.id)).toEqual([almostDayAgo, oneHourAgo]);
        expect(body.meta.total).toBe(2);
      } finally {
        // shared beforeAll data is reused by the other tests — remove only what this test added
        await testPrisma.reservation.deleteMany({ where: { id: { in: extraIds } } });
      }
    });

    // Oracle: plan D3 — from inclusive, to exclusive.
    it("view=upcoming with from/to: only active rows in [from, to), total matches", async () => {
      const res = await getList("owner-reservations", ownerToken, {
        view: "upcoming",
        from: new Date(BASE.getTime() + DAY_MS).toISOString(),
        // maryActive sits exactly at BASE + 3d — excluded because `to` is exclusive
        to: new Date(BASE.getTime() + 3 * DAY_MS).toISOString(),
      });

      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual(johnTiesAsc());
      expect(body.meta.total).toBe(2);
    });

    // Oracle: plan D8 — status narrows History to one outcome.
    it("view=history&status=no-show: only no-show rows, total matches", async () => {
      const res = await getList("owner-reservations", ownerToken, {
        view: "history",
        status: "no-show",
      });

      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual([r.maryNoShow]);
      expect(body.data[0].status).toBe("no-show");
      expect(body.meta.total).toBe(1);
    });

    it("search combines with from/to — both applied", async () => {
      const res = await getList("owner-reservations", ownerToken, {
        search: "mary",
        from: BASE.toISOString(),
        to: new Date(BASE.getTime() + 5 * DAY_MS).toISOString(),
      });

      const body = res.body as ListBody;
      // maryCompleted (BASE − 1d) and maryPastActive (2020) fall outside the range
      expect(body.data.map((row) => row.id)).toEqual([r.maryNoShow, r.maryActive]);
      expect(body.meta.total).toBe(2);
    });

    it("view=to-resolve combined with from → 400 VALIDATION_ERROR", async () => {
      const res = await getList("owner-reservations", ownerToken, {
        view: "to-resolve",
        from: BASE.toISOString(),
      });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["from"]);
    });

    it("from/to walked with limit=2 returns every in-range row exactly once, newest first", async () => {
      const ids = await walkIds("owner-reservations", ownerToken, {
        limit: 2,
        from: BASE.toISOString(),
        to: new Date(BASE.getTime() + 5 * DAY_MS).toISOString(),
      });

      expect(ids).toEqual([r.maryNoShow, r.maryActive, r.johnCanceled, ...johnTiesAsc().reverse()]);
    });
  });

  describe("GET /my-reservations", () => {
    it("view=upcoming: only the customer's active rows, soonest first", async () => {
      const res = await getList("my-reservations", maryToken, { view: "upcoming" });

      expect(res.status).toBe(HTTP_STATUS.OK);
      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual([r.maryPastActive, r.maryActive]);
      expect(body.meta).toEqual({ nextCursor: null, hasMore: false, total: 2 });
    });

    it("view=history: only the customer's non-active rows, newest first", async () => {
      const res = await getList("my-reservations", maryToken, { view: "history" });

      const body = res.body as ListBody;
      expect(body.data.map((row) => row.id)).toEqual([r.maryNoShow, r.maryCompleted]);
      expect(body.meta.total).toBe(2);
    });

    it("default view (all) walked with limit=1 returns every own row exactly once, newest first", async () => {
      const ids = await walkIds("my-reservations", maryToken, { limit: 1 });

      expect(ids).toEqual([r.maryNoShow, r.maryActive, r.maryCompleted, r.maryPastActive]);
    });

    it("ignores search (customer endpoint) — the query key is stripped, not applied", async () => {
      const res = await getList("my-reservations", maryToken, { search: "nobody-matches-this" });

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect((res.body as ListBody).meta.total).toBe(4);
    });

    it("garbage cursor → 400 VALIDATION_ERROR on field cursor", async () => {
      const res = await getList("my-reservations", maryToken, { cursor: "garbage" });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["cursor"]);
    });
  });
});

describe("Customer restaurant filter — GET /my-reservations/restaurants and ?restaurantId", () => {
  // Oracle: plan D13 + Phase 2.5. Rows are seeded directly, so fixed future instants are fine.
  const DAY_MS = 24 * 60 * 60 * 1000;
  const BASE = new Date(Date.UTC(2030, 5, 1, 19, 0, 0));

  let customer: { id: string };
  let otherCustomer: { id: string };
  let lonelyCustomer: { id: string };
  let filterOwner: { id: string };
  let customerToken: string;
  let lonelyToken: string;
  let filterOwnerToken: string;
  const restaurants: Record<"alpha" | "beta" | "gamma", { id: string; name: string }> = {
    alpha: { id: "", name: "Filter Alpha" },
    beta: { id: "", name: "Filter Beta" },
    gamma: { id: "", name: "Filter Gamma" },
  };
  const alphaRowIds: string[] = [];

  beforeAll(async () => {
    customer = await testSeeds.createUser({ email: "rf-cust@res-test.com", role: "customer" });
    otherCustomer = await testSeeds.createUser({
      email: "rf-other@res-test.com",
      role: "customer",
    });
    lonelyCustomer = await testSeeds.createUser({
      email: "rf-lone@res-test.com",
      role: "customer",
    });
    filterOwner = await testSeeds.createUser({ email: "rf-owner@res-test.com", role: "owner" });
    customerToken = makeJwt(customer.id, "customer");
    lonelyToken = makeJwt(lonelyCustomer.id, "customer");
    filterOwnerToken = makeJwt(filterOwner.id, "owner");

    // Beta seeded before Alpha so a name-sorted result can't pass by insertion order
    for (const key of ["beta", "alpha", "gamma"] as const) {
      const created = await testSeeds.createRestaurant({ name: restaurants[key].name });
      restaurants[key].id = created.id;
    }

    const book = async (
      restaurantKey: keyof typeof restaurants,
      customerId: string,
      dayOffset: number,
      status: "active" | "canceled" = "active"
    ): Promise<string> =>
      (
        await testSeeds.createReservation({
          restaurantId: restaurants[restaurantKey].id,
          customerId,
          scheduledAt: new Date(BASE.getTime() + dayOffset * DAY_MS),
          status,
        })
      ).id;

    // two bookings at Alpha (one canceled), one at Beta; Gamma only by another customer
    alphaRowIds.push(await book("alpha", customer.id, 1));
    alphaRowIds.push(await book("alpha", customer.id, 2, "canceled"));
    await book("beta", customer.id, 3);
    await book("gamma", otherCustomer.id, 4);
  });

  afterAll(async () => {
    const restaurantIds = Object.values(restaurants).map((entry) => entry.id);
    await testPrisma.reservation.deleteMany({ where: { restaurantId: { in: restaurantIds } } });
    await testPrisma.restaurant.deleteMany({ where: { id: { in: restaurantIds } } });
    await testPrisma.user.deleteMany({
      where: { id: { in: [customer.id, otherCustomer.id, lonelyCustomer.id, filterOwner.id] } },
    });
  });

  async function getAsCustomer(path: string, token: string, query: Record<string, string> = {}) {
    return request(app)
      .get(`/api/reservations/${path}`)
      .query(query)
      .set("Cookie", `${COOKIE_CONFIG.NAME}=${token}`);
  }

  describe("GET /my-reservations/restaurants", () => {
    it("200: each booked restaurant once, sorted by name, canceled booking counts, others' excluded", async () => {
      const res = await getAsCustomer("my-reservations/restaurants", customerToken);

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([
        { id: restaurants.alpha.id, name: "Filter Alpha" },
        { id: restaurants.beta.id, name: "Filter Beta" },
      ]);
    });

    it("200: [] for a customer with no bookings", async () => {
      const res = await getAsCustomer("my-reservations/restaurants", lonelyToken);

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.data).toEqual([]);
    });

    it("403 for an owner token", async () => {
      const res = await getAsCustomer("my-reservations/restaurants", filterOwnerToken);

      expect(res.status).toBe(HTTP_STATUS.FORBIDDEN);
    });

    it("401 without a cookie", async () => {
      const res = await request(app).get("/api/reservations/my-reservations/restaurants");

      expect(res.status).toBe(HTTP_STATUS.NOT_AUTHENTICATED);
    });
  });

  describe("GET /my-reservations?restaurantId", () => {
    it("returns only that restaurant's rows (canceled included in view=all), total matches", async () => {
      const res = await getAsCustomer("my-reservations", customerToken, {
        restaurantId: restaurants.alpha.id,
      });

      expect(res.status).toBe(HTTP_STATUS.OK);
      const ids = (res.body.data as { id: string }[]).map((row) => row.id);
      expect([...ids].sort()).toEqual([...alphaRowIds].sort());
      expect(res.body.meta.total).toBe(2);
    });

    it("a restaurant the customer never booked → 200 with an empty page", async () => {
      const res = await getAsCustomer("my-reservations", customerToken, {
        restaurantId: restaurants.gamma.id,
      });

      expect(res.status).toBe(HTTP_STATUS.OK);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta.total).toBe(0);
    });

    it("restaurantId=not-a-uuid → 400 VALIDATION_ERROR on field restaurantId", async () => {
      const res = await getAsCustomer("my-reservations", customerToken, {
        restaurantId: "not-a-uuid",
      });

      expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["restaurantId"]);
    });
  });
});
