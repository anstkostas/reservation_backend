/**
 * Integration tests for reservationRepository (direct calls against the test DB).
 * Type: integration (real I/O — repository functions + test DB, no HTTP layer).
 * Covers: create (persists with status active by default, tx rollback); findById (found, null,
 *   tx read, holds a FOR UPDATE row lock inside a tx, null inside a tx); findPage (restaurantId / customerId / status / excludeStatus filters, no filter,
 *   scheduledAt desc + asc order, take, tie test — identical scheduledAt paged with take 2 returns
 *   every row exactly once in both directions, searchTerms — every word must hit firstname / lastname /
 *   email case-insensitively, scheduledFrom inclusive / scheduledBefore exclusive (each alone too,
 *   countMatching applies the same range), joined restaurant + customer projection without password/role);
 *   countMatching (scope, status / excludeStatus, searchTerms combined); update (persists,
 *   null on unknown id, rethrows out-of-range people, tx rollback); delete (removes, null on
 *   unknown id, rethrows malformed id, tx rollback); countActiveBySlot (active rows at the exact slot regardless of people, ignores non-active
 *   statuses / other times / other restaurants, tx read, holds FOR UPDATE row locks inside a
 *   tx); findActiveByCustomerInWindow (conflict just inside ±4h, none just outside, exact ±4h
 *   boundary, any restaurant, ignores non-active and other customers, excludeId, tx read);
 *   completeStaleActive (only active rows older than the cutoff → completed / system / resolvedAt,
 *   newer active + non-active rows untouched, returns the count, repeat-safe).
 * Not yet covered: none.
 * Possible expansions: countActiveBySlot without tx takes no lock.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import {
  reservationRepository,
  type ReservationListFilter,
  type SortDirection,
} from "@/repositories/reservationRepository.js";
import { testPrisma } from "@/tests/helpers/testPrismaClient.js";
import { testSeeds } from "@/tests/helpers/seeds.js";
import { inRolledBackTx } from "@/tests/helpers/testDb.js";
import { RESERVATION_STATUS, RESOLVED_BY } from "@/constants/index.js";
import type { Prisma, Reservation, Restaurant, User } from "../../generated/prisma/index.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
// DOMAIN.md per-customer conflict buffer: 4 hours. Written out here (not imported from the
// source's constant) so the test checks the rule, not whatever the constant currently says.
const BUFFER_MS = 4 * HOUR_MS;
// A fixed future slot on a whole minute — DateTime is timestamp(3), so no sub-ms drift.
const SLOT = new Date(Date.UTC(2030, 0, 15, 19, 0, 0));

const createdRestaurantIds: string[] = [];
const createdUserIds: string[] = [];

let emailStamp: number;
let emailCounter = 0;

/** A unique email per call — email is @unique and VarChar(50), so no UUIDs. */
function nextEmail(): string {
  emailCounter += 1;
  return `rv-${emailStamp}-${emailCounter}@example.com`;
}

/** Shifts [base] by [ms] milliseconds. */
function at(base: Date, ms: number): Date {
  return new Date(base.getTime() + ms);
}

async function seedCustomer(): Promise<User> {
  const user = await testSeeds.createUser({ email: nextEmail() });
  createdUserIds.push(user.id);
  return user;
}

async function seedRestaurant(): Promise<Restaurant> {
  const restaurant = await testSeeds.createRestaurant();
  createdRestaurantIds.push(restaurant.id);
  return restaurant;
}

/** Seeds a reservation; the afterEach sweep removes it via its restaurant id. */
async function seedReservation(data: {
  restaurantId: string;
  customerId: string;
  scheduledAt?: Date;
  people?: number;
  status?: "active" | "canceled" | "completed" | "no_show";
}): Promise<Reservation> {
  return testSeeds.createReservation({ scheduledAt: SLOT, ...data });
}

/** Tries to lock one reservation row from a separate connection without waiting. */
async function tryLockFromOtherConnection(id: string): Promise<unknown> {
  return testPrisma.$queryRaw`SELECT id FROM "Reservations" WHERE id = ${id}::uuid FOR UPDATE NOWAIT`.catch(
    (e: unknown) => e
  );
}

describe("reservationRepository integration tests", () => {
  let restaurant: Restaurant;
  let customer: User;

  beforeAll(() => {
    emailStamp = Date.now();
  });

  // Fresh restaurant + customer per test, so no reservation leaks between window/slot cases.
  beforeEach(async () => {
    restaurant = await seedRestaurant();
    customer = await seedCustomer();
  });

  // Reservations first (they reference restaurants and users without onDelete), then parents.
  afterEach(async () => {
    await testPrisma.reservation.deleteMany({
      where: {
        OR: [
          { restaurantId: { in: createdRestaurantIds } },
          { customerId: { in: createdUserIds } },
        ],
      },
    });
    await testPrisma.restaurant.deleteMany({ where: { id: { in: createdRestaurantIds } } });
    await testPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    createdRestaurantIds.length = 0;
    createdUserIds.length = 0;
  });

  /** Minimal valid create payload for the repository under test. */
  function reservationInput(scheduledAt: Date = SLOT): Prisma.ReservationCreateInput {
    return {
      scheduledAt,
      people: 4,
      restaurant: { connect: { id: restaurant.id } },
      customer: { connect: { id: customer.id } },
    };
  }

  describe("create", () => {
    // DOMAIN.md status table: active is set by the system on create.
    it("persists the reservation with status active by default", async () => {
      const created = await reservationRepository.create(reservationInput());

      expect(created).toMatchObject({
        scheduledAt: SLOT,
        people: 4,
        restaurantId: restaurant.id,
        customerId: customer.id,
        status: RESERVATION_STATUS.ACTIVE,
      });
      expect(await testPrisma.reservation.findUnique({ where: { id: created.id } })).toEqual(
        created
      );
    });

    it("writes through the passed transaction — rolled back with it", async () => {
      const createdInTx = await inRolledBackTx((tx) =>
        reservationRepository.create(reservationInput(), tx)
      );

      expect(await testPrisma.reservation.findUnique({ where: { id: createdInTx.id } })).toBeNull();
    });
  });

  describe("findById", () => {
    it("returns the reservation with that id", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      expect(await reservationRepository.findById(reservation.id)).toEqual(reservation);
    });

    it("returns null for an unknown id", async () => {
      expect(await reservationRepository.findById(randomUUID())).toBeNull();
    });

    it("reads through the passed transaction", async () => {
      const found = await inRolledBackTx(async (tx) => {
        const uncommitted = await tx.reservation.create({ data: reservationInput() });
        return reservationRepository.findById(uncommitted.id, tx);
      });

      expect(found).not.toBeNull();
    });

    // TODO.md (resolve/cancel race): inside a transaction the read row is locked FOR UPDATE,
    // so a concurrent cancel / resolve cannot pass the same "is active" check.
    it("locks the row inside a transaction", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      const lockAttemptWhileHeld = await inRolledBackTx(async (tx) => {
        await reservationRepository.findById(reservation.id, tx);
        return tryLockFromOtherConnection(reservation.id);
      });

      expect(lockAttemptWhileHeld).toBeInstanceOf(Error);
      // Control: once the tx is gone the same query succeeds — proves the query itself is valid.
      expect(await tryLockFromOtherConnection(reservation.id)).toEqual([{ id: reservation.id }]);
    });

    it("returns null for an unknown id inside a transaction", async () => {
      expect(
        await inRolledBackTx((tx) => reservationRepository.findById(randomUUID(), tx))
      ).toBeNull();
    });
  });

  // Oracle for findPage / countMatching: plan API contract — sort (scheduledAt, id) with operators flipped
  // for DESC; search = every word must match firstname, lastname or email (case-insensitive).
  describe("findPage", () => {
    const PAGE = 50;

    /** Every id of one findPage call scoped to [filter] — the scope keeps table-wide rows out. */
    async function pageIds(
      filter: ReservationListFilter,
      direction: SortDirection = "desc"
    ): Promise<string[]> {
      return (await reservationRepository.findPage({ filter, direction, take: PAGE })).map(
        (r) => r.id
      );
    }

    /** Walks every page of [filter] with a tiny page size, feeding each page's last row back as `after`. */
    async function walkAllPages(
      filter: ReservationListFilter,
      direction: SortDirection,
      take: number
    ): Promise<string[]> {
      const seen: string[] = [];
      let after: { scheduledAt: Date; id: string } | undefined;
      // bounded loop — a broken keyset that never advances must fail the test, not hang it
      for (let pageNo = 0; pageNo < 20; pageNo += 1) {
        const page = await reservationRepository.findPage({ filter, direction, take, after });
        seen.push(...page.map((r) => r.id));
        if (page.length < take) return seen;
        const last = page[page.length - 1];
        after = { scheduledAt: last.scheduledAt, id: last.id };
      }
      throw new Error("keyset walk did not terminate");
    }

    async function seedNamedCustomer(firstname: string, lastname: string): Promise<User> {
      const user = await testSeeds.createUser({ email: nextEmail(), firstname, lastname });
      createdUserIds.push(user.id);
      return user;
    }

    it("filters by restaurantId", async () => {
      const otherRestaurant = await seedRestaurant();
      const here = await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      const elsewhere = await seedReservation({
        restaurantId: otherRestaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 6 * HOUR_MS),
      });

      const ids = await pageIds({ restaurantId: restaurant.id });

      expect(ids).toEqual([here.id]);
      expect(ids).not.toContain(elsewhere.id);
    });

    it("filters by customerId", async () => {
      const otherCustomer = await seedCustomer();
      const mine = await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      await seedReservation({ restaurantId: restaurant.id, customerId: otherCustomer.id });

      expect(await pageIds({ customerId: customer.id })).toEqual([mine.id]);
    });

    it("filters by status", async () => {
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      const canceled = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 6 * HOUR_MS),
        status: "canceled",
      });

      const ids = await pageIds({
        restaurantId: restaurant.id,
        status: RESERVATION_STATUS.CANCELED,
      });

      expect(ids).toEqual([canceled.id]);
    });

    // Contract: history = status != active — canceled, completed and no-show all qualify.
    it("excludeStatus drops only that status", async () => {
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      const canceled = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 1 * HOUR_MS),
        status: "canceled",
      });
      const completed = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 2 * HOUR_MS),
        status: "completed",
      });
      const noShow = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 3 * HOUR_MS),
        status: "no_show",
      });

      const ids = await pageIds({
        restaurantId: restaurant.id,
        excludeStatus: RESERVATION_STATUS.ACTIVE,
      });

      expect(ids.sort()).toEqual([canceled.id, completed.id, noShow.id].sort());
    });

    it("without a filter returns reservations of every restaurant and customer", async () => {
      const otherRestaurant = await seedRestaurant();
      const otherCustomer = await seedCustomer();
      // a distinctive instant pair so a keyset just after it scopes the table-wide read to our rows
      const far = new Date(Date.UTC(2031, 5, 1, 12, 0, 0));
      const first = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: far,
      });
      const second = await seedReservation({
        restaurantId: otherRestaurant.id,
        customerId: otherCustomer.id,
        scheduledAt: at(far, -1 * HOUR_MS),
      });

      const page = await reservationRepository.findPage({
        filter: {},
        direction: "desc",
        take: 2,
        after: { scheduledAt: at(far, 1), id: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
      });

      expect(page.map((r) => r.id)).toEqual([first.id, second.id]);
    });

    it("orders by scheduledAt — latest first for desc, soonest first for asc", async () => {
      const middle = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: SLOT,
      });
      const earliest = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, -24 * HOUR_MS),
      });
      const latest = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 24 * HOUR_MS),
      });

      expect(await pageIds({ customerId: customer.id }, "desc")).toEqual([
        latest.id,
        middle.id,
        earliest.id,
      ]);
      expect(await pageIds({ customerId: customer.id }, "asc")).toEqual([
        earliest.id,
        middle.id,
        latest.id,
      ]);
    });

    it("respects take", async () => {
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, HOUR_MS),
      });

      const page = await reservationRepository.findPage({
        filter: { restaurantId: restaurant.id },
        direction: "desc",
        take: 1,
      });

      expect(page).toHaveLength(1);
    });

    // Key gotcha: scheduledAt repeats — without the id tiebreak the cursor skips or repeats rows.
    it.each(["asc", "desc"] as const)(
      "tie test (%s): rows sharing a scheduledAt are paged with take 2 — every row exactly once, in (scheduledAt, id) order",
      async (direction) => {
        const before = await seedReservation({
          restaurantId: restaurant.id,
          customerId: customer.id,
          scheduledAt: at(SLOT, -HOUR_MS),
        });
        const ties: Reservation[] = [];
        for (let i = 0; i < 4; i += 1) {
          ties.push(
            await seedReservation({
              restaurantId: restaurant.id,
              customerId: customer.id,
              scheduledAt: SLOT,
            })
          );
        }
        const after = await seedReservation({
          restaurantId: restaurant.id,
          customerId: customer.id,
          scheduledAt: at(SLOT, HOUR_MS),
        });
        // Postgres compares uuids bytewise — same order as lowercase hex strings
        const tieIdsAsc = ties.map((r) => r.id).sort();
        const ascending = [before.id, ...tieIdsAsc, after.id];
        const expected = direction === "asc" ? ascending : [...ascending].reverse();

        const walked = await walkAllPages({ restaurantId: restaurant.id }, direction, 2);

        expect(walked).toEqual(expected);
        expect(new Set(walked).size).toBe(walked.length);
      }
    );

    describe("searchTerms", () => {
      let johnSmith: User;
      let johnDoe: User;
      let marySmithers: User;
      let johnSmithRes: Reservation;
      let johnDoeRes: Reservation;
      let marySmithersRes: Reservation;

      beforeEach(async () => {
        johnSmith = await seedNamedCustomer("John", "Smith");
        johnDoe = await seedNamedCustomer("John", "Doe");
        marySmithers = await seedNamedCustomer("Mary", "Smithers");
        johnSmithRes = await seedReservation({
          restaurantId: restaurant.id,
          customerId: johnSmith.id,
        });
        johnDoeRes = await seedReservation({ restaurantId: restaurant.id, customerId: johnDoe.id });
        marySmithersRes = await seedReservation({
          restaurantId: restaurant.id,
          customerId: marySmithers.id,
        });
      });

      it("a two-word search matches only customers where each word hits some field", async () => {
        const ids = await pageIds({ restaurantId: restaurant.id, searchTerms: ["john", "smi"] });

        expect(ids).toEqual([johnSmithRes.id]);
      });

      it("matches case-insensitively", async () => {
        const ids = await pageIds({ restaurantId: restaurant.id, searchTerms: ["JOHN"] });

        expect(ids.sort()).toEqual([johnSmithRes.id, johnDoeRes.id].sort());
      });

      it("words may hit different fields — first name + last name", async () => {
        const ids = await pageIds({
          restaurantId: restaurant.id,
          searchTerms: ["mary", "smithers"],
        });

        expect(ids).toEqual([marySmithersRes.id]);
      });

      it("matches on email", async () => {
        // the local part of the email is unique per seeded user
        const localPart = marySmithers.email.split("@")[0];

        const ids = await pageIds({ restaurantId: restaurant.id, searchTerms: [localPart] });

        expect(ids).toEqual([marySmithersRes.id]);
      });

      it("a substring of a last name matches every customer containing it", async () => {
        const ids = await pageIds({ restaurantId: restaurant.id, searchTerms: ["smith"] });

        expect(ids.sort()).toEqual([johnSmithRes.id, marySmithersRes.id].sort());
      });
    });

    // Oracle: reservation-list-filters plan D3 — scheduledFrom inclusive, scheduledBefore exclusive.
    describe("scheduledFrom / scheduledBefore", () => {
      const FROM = SLOT;
      const BEFORE = at(SLOT, 24 * HOUR_MS);
      let justBefore: Reservation;
      let atFrom: Reservation;
      let inside: Reservation;
      let justInsideBefore: Reservation;
      let atBefore: Reservation;

      beforeEach(async () => {
        const seed = (scheduledAt: Date): Promise<Reservation> =>
          seedReservation({ restaurantId: restaurant.id, customerId: customer.id, scheduledAt });
        justBefore = await seed(at(FROM, -MINUTE_MS));
        atFrom = await seed(FROM);
        inside = await seed(at(FROM, 6 * HOUR_MS));
        justInsideBefore = await seed(at(BEFORE, -MINUTE_MS));
        atBefore = await seed(BEFORE);
      });

      it("includes a row exactly at scheduledFrom and excludes one exactly at scheduledBefore", async () => {
        const filter = {
          restaurantId: restaurant.id,
          scheduledFrom: FROM,
          scheduledBefore: BEFORE,
        };

        const ids = await pageIds(filter, "asc");

        expect(ids).toEqual([atFrom.id, inside.id, justInsideBefore.id]);
        // total must apply the same range as the page
        expect(await reservationRepository.countMatching(filter)).toBe(3);
      });

      it("only scheduledFrom → open-ended upper side", async () => {
        const ids = await pageIds({ restaurantId: restaurant.id, scheduledFrom: FROM }, "asc");

        expect(ids).toEqual([atFrom.id, inside.id, justInsideBefore.id, atBefore.id]);
      });

      it("only scheduledBefore → open-ended lower side", async () => {
        const ids = await pageIds({ restaurantId: restaurant.id, scheduledBefore: BEFORE }, "asc");

        expect(ids).toEqual([justBefore.id, atFrom.id, inside.id, justInsideBefore.id]);
      });
    });

    // DOMAIN.md: the customer projection is id, firstname, lastname, email — no role, no password.
    it("joins the restaurant and customer projections without sensitive fields", async () => {
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });

      const [found] = await reservationRepository.findPage({
        filter: { customerId: customer.id },
        direction: "desc",
        take: PAGE,
      });

      expect(found.restaurant).toEqual({
        name: restaurant.name,
        address: restaurant.address,
        phone: restaurant.phone,
      });
      expect(found.customer).toEqual({
        id: customer.id,
        firstname: customer.firstname,
        lastname: customer.lastname,
        email: customer.email,
      });
    });
  });

  describe("update", () => {
    it("returns the updated reservation and persists the change", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      const updated = await reservationRepository.update(reservation.id, { people: 6 });

      expect(updated?.people).toBe(6);
      const stored = await testPrisma.reservation.findUniqueOrThrow({
        where: { id: reservation.id },
      });
      expect(stored).toEqual({ ...reservation, people: 6 });
    });

    it("returns null for an unknown id", async () => {
      expect(await reservationRepository.update(randomUUID(), { people: 2 })).toBeNull();
    });

    // JSDoc @throws: only P2025 maps to null; any other DB error propagates.
    // Trigger: people is a Postgres Int (32-bit), so 2^31 is out of range.
    it("rethrows a non-not-found error (people out of Int range) and leaves the row unchanged", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      await expect(
        reservationRepository.update(reservation.id, { people: 2 ** 31 })
      ).rejects.toThrow();

      const stored = await testPrisma.reservation.findUniqueOrThrow({
        where: { id: reservation.id },
      });
      expect(stored.people).toBe(reservation.people);
    });

    // JSDoc: tx must be forwarded so the write is part of the same atomic operation.
    it("writes through the passed transaction — rolled back with it", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      const updatedInTx = await inRolledBackTx((tx) =>
        reservationRepository.update(reservation.id, { status: RESERVATION_STATUS.CANCELED }, tx)
      );

      expect(updatedInTx?.status).toBe(RESERVATION_STATUS.CANCELED);
      const stored = await testPrisma.reservation.findUniqueOrThrow({
        where: { id: reservation.id },
      });
      expect(stored.status).toBe(RESERVATION_STATUS.ACTIVE);
    });
  });

  describe("delete", () => {
    it("returns the deleted reservation and removes the row", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      expect(await reservationRepository.delete(reservation.id)).toEqual(reservation);
      expect(await testPrisma.reservation.findUnique({ where: { id: reservation.id } })).toBeNull();
    });

    it("returns null for an unknown id", async () => {
      expect(await reservationRepository.delete(randomUUID())).toBeNull();
    });

    // JSDoc @throws: only P2025 maps to null; a malformed id errors differently and propagates.
    it("rethrows a non-not-found error (malformed id)", async () => {
      await expect(reservationRepository.delete("not-a-uuid")).rejects.toThrow();
    });

    it("writes through the passed transaction — rolled back with it", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      await inRolledBackTx((tx) => reservationRepository.delete(reservation.id, tx));

      expect(
        await testPrisma.reservation.findUnique({ where: { id: reservation.id } })
      ).not.toBeNull();
    });
  });

  // Contract: meta.total = count of all rows matching the filters (scope + view + search).
  describe("countMatching", () => {
    let johnSmith: User;

    beforeEach(async () => {
      johnSmith = await testSeeds.createUser({
        email: nextEmail(),
        firstname: "John",
        lastname: "Smith",
      });
      createdUserIds.push(johnSmith.id);
      const otherRestaurant = await seedRestaurant();
      // our restaurant: 2 active (one is John Smith's) + 1 canceled; the other restaurant: 1 active
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: johnSmith.id,
        scheduledAt: at(SLOT, HOUR_MS),
      });
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 2 * HOUR_MS),
        status: "canceled",
      });
      await seedReservation({ restaurantId: otherRestaurant.id, customerId: customer.id });
    });

    it("respects the scope filter", async () => {
      expect(await reservationRepository.countMatching({ restaurantId: restaurant.id })).toBe(3);
      expect(await reservationRepository.countMatching({ customerId: customer.id })).toBe(3);
    });

    it("respects status and excludeStatus", async () => {
      expect(
        await reservationRepository.countMatching({
          restaurantId: restaurant.id,
          status: RESERVATION_STATUS.ACTIVE,
        })
      ).toBe(2);
      expect(
        await reservationRepository.countMatching({
          restaurantId: restaurant.id,
          excludeStatus: RESERVATION_STATUS.ACTIVE,
        })
      ).toBe(1);
    });

    it("respects searchTerms combined with the other filters", async () => {
      expect(
        await reservationRepository.countMatching({
          restaurantId: restaurant.id,
          status: RESERVATION_STATUS.ACTIVE,
          searchTerms: ["john", "smi"],
        })
      ).toBe(1);
      expect(
        await reservationRepository.countMatching({
          restaurantId: restaurant.id,
          excludeStatus: RESERVATION_STATUS.ACTIVE,
          searchTerms: ["john", "smi"],
        })
      ).toBe(0);
    });
  });

  describe("countActiveBySlot", () => {
    // DOMAIN.md capacity: one reservation = one slot regardless of people.
    it("counts each active reservation at the exact slot once, whatever its party size", async () => {
      const secondCustomer = await seedCustomer();
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id, people: 8 });
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: secondCustomer.id,
        people: 1,
      });

      expect(await reservationRepository.countActiveBySlot(restaurant.id, SLOT)).toBe(2);
    });

    // DOMAIN.md capacity counts *active* reservations only.
    it("ignores canceled, completed and no-show reservations", async () => {
      for (const status of ["canceled", "completed", "no_show"] as const) {
        const someone = await seedCustomer();
        await seedReservation({ restaurantId: restaurant.id, customerId: someone.id, status });
      }

      expect(await reservationRepository.countActiveBySlot(restaurant.id, SLOT)).toBe(0);
    });

    // JSDoc: a specific restaurant and time slot.
    it("ignores other time slots and other restaurants", async () => {
      const otherRestaurant = await seedRestaurant();
      const otherCustomer = await seedCustomer();
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 30 * MINUTE_MS),
      });
      await seedReservation({ restaurantId: otherRestaurant.id, customerId: otherCustomer.id });

      expect(await reservationRepository.countActiveBySlot(restaurant.id, SLOT)).toBe(0);
    });

    it("reads through the passed transaction", async () => {
      const countInTx = await inRolledBackTx(async (tx) => {
        await tx.reservation.create({ data: reservationInput() });
        return reservationRepository.countActiveBySlot(restaurant.id, SLOT, tx);
      });

      expect(countInTx).toBe(1);
    });

    // DOMAIN.md / JSDoc: inside the booking transaction the counted rows are locked FOR UPDATE,
    // so a concurrent booking cannot read-then-write the same slot (overbooking guard).
    it("locks the counted rows inside a transaction", async () => {
      const reservation = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      const lockAttemptWhileHeld = await inRolledBackTx(async (tx) => {
        await reservationRepository.countActiveBySlot(restaurant.id, SLOT, tx);
        return tryLockFromOtherConnection(reservation.id);
      });

      expect(lockAttemptWhileHeld).toBeInstanceOf(Error);
      // Control: once the tx is gone the same query succeeds — proves the query itself is valid.
      expect(await tryLockFromOtherConnection(reservation.id)).toEqual([{ id: reservation.id }]);
    });
  });

  describe("findActiveByCustomerInWindow", () => {
    // DOMAIN.md: a customer cannot have two active reservations within 4 hours of each other.
    it("finds an active reservation just inside the window, after or before", async () => {
      const existing = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      const after = await reservationRepository.findActiveByCustomerInWindow(
        customer.id,
        at(SLOT, BUFFER_MS - MINUTE_MS)
      );
      const before = await reservationRepository.findActiveByCustomerInWindow(
        customer.id,
        at(SLOT, -(BUFFER_MS - MINUTE_MS))
      );

      expect(after?.id).toBe(existing.id);
      expect(before?.id).toBe(existing.id);
    });

    it("finds nothing just outside the window, after or before", async () => {
      await seedReservation({ restaurantId: restaurant.id, customerId: customer.id });

      expect(
        await reservationRepository.findActiveByCustomerInWindow(
          customer.id,
          at(SLOT, BUFFER_MS + MINUTE_MS)
        )
      ).toBeNull();
      expect(
        await reservationRepository.findActiveByCustomerInWindow(
          customer.id,
          at(SLOT, -(BUFFER_MS + MINUTE_MS))
        )
      ).toBeNull();
    });

    // DOMAIN.md: the buffer is inclusive — exactly 4 hours apart is still a conflict.
    it("treats exactly 4 hours apart as a conflict", async () => {
      const existing = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      expect(
        (await reservationRepository.findActiveByCustomerInWindow(customer.id, at(SLOT, BUFFER_MS)))
          ?.id
      ).toBe(existing.id);
      expect(
        (
          await reservationRepository.findActiveByCustomerInWindow(
            customer.id,
            at(SLOT, -BUFFER_MS)
          )
        )?.id
      ).toBe(existing.id);
    });

    // DOMAIN.md: the buffer applies at any restaurant.
    it("finds a conflict at a different restaurant", async () => {
      const otherRestaurant = await seedRestaurant();
      const existing = await seedReservation({
        restaurantId: otherRestaurant.id,
        customerId: customer.id,
      });

      const found = await reservationRepository.findActiveByCustomerInWindow(
        customer.id,
        at(SLOT, HOUR_MS)
      );

      expect(found?.id).toBe(existing.id);
    });

    // DOMAIN.md: only *active* reservations conflict.
    it("ignores non-active reservations", async () => {
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        status: "canceled",
      });
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, HOUR_MS),
        status: "completed",
      });

      expect(
        await reservationRepository.findActiveByCustomerInWindow(customer.id, SLOT)
      ).toBeNull();
    });

    it("ignores other customers' reservations", async () => {
      const otherCustomer = await seedCustomer();
      await seedReservation({ restaurantId: restaurant.id, customerId: otherCustomer.id });

      expect(
        await reservationRepository.findActiveByCustomerInWindow(customer.id, SLOT)
      ).toBeNull();
    });

    // JSDoc: excludeId lets a reschedule skip the reservation being moved.
    it("skips the excluded reservation but still finds another conflict", async () => {
      const moving = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
      });

      expect(
        await reservationRepository.findActiveByCustomerInWindow(
          customer.id,
          at(SLOT, HOUR_MS),
          undefined,
          moving.id
        )
      ).toBeNull();

      const other = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(SLOT, 2 * HOUR_MS),
      });
      const found = await reservationRepository.findActiveByCustomerInWindow(
        customer.id,
        at(SLOT, HOUR_MS),
        undefined,
        moving.id
      );
      expect(found?.id).toBe(other.id);
    });

    // DOMAIN.md: runs inside the booking transaction — must see that tx's uncommitted rows.
    it("reads through the passed transaction", async () => {
      const found = await inRolledBackTx(async (tx) => {
        await tx.reservation.create({ data: reservationInput() });
        return reservationRepository.findActiveByCustomerInWindow(
          customer.id,
          at(SLOT, HOUR_MS),
          tx
        );
      });

      expect(found).not.toBeNull();
    });
  });

  describe("completeStaleActive", () => {
    // Table-wide update: anchor "now" in 2000 so rows other files left behind (all far newer)
    // can never fall before the cutoff — the return value stays exactly our own rows.
    // Oracle: plan D2/D3/D7 — grace 24h; stale active → completed, resolvedBy system, resolvedAt = now.
    const NOW = new Date(Date.UTC(2000, 0, 15, 12, 0, 0));
    const CUTOFF = at(NOW, -24 * HOUR_MS);

    it("completes only active rows older than the cutoff and returns their count", async () => {
      const stale = await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(NOW, -25 * HOUR_MS),
      });
      const untouchedSeeds = [
        { scheduledAt: at(NOW, -23 * HOUR_MS), status: "active" },
        { scheduledAt: at(NOW, 3 * HOUR_MS), status: "active" },
        { scheduledAt: at(NOW, -25 * HOUR_MS), status: "canceled" },
        { scheduledAt: at(NOW, -25 * HOUR_MS), status: "no_show" },
        { scheduledAt: at(NOW, -25 * HOUR_MS), status: "completed" },
      ] as const;
      const untouched = await Promise.all(
        untouchedSeeds.map((seed) =>
          seedReservation({ restaurantId: restaurant.id, customerId: customer.id, ...seed })
        )
      );

      const count = await reservationRepository.completeStaleActive({
        cutoff: CUTOFF,
        resolvedAt: NOW,
      });

      expect(count).toBe(1);
      const staleRow = await testPrisma.reservation.findUnique({ where: { id: stale.id } });
      expect(staleRow?.status).toBe(RESERVATION_STATUS.COMPLETED);
      expect(staleRow?.resolvedBy).toBe(RESOLVED_BY.SYSTEM);
      expect(staleRow?.resolvedAt).toEqual(NOW);

      const untouchedRows = await testPrisma.reservation.findMany({
        where: { id: { in: untouched.map((row) => row.id) } },
      });
      expect(untouchedRows).toHaveLength(untouchedSeeds.length);
      for (const row of untouchedRows) {
        const original = untouched.find((seeded) => seeded.id === row.id);
        expect(row.status).toBe(original?.status);
        expect(row.resolvedBy).toBeNull();
        expect(row.resolvedAt).toBeNull();
      }
    });

    it("is repeat-safe — a second run finds nothing left to complete", async () => {
      await seedReservation({
        restaurantId: restaurant.id,
        customerId: customer.id,
        scheduledAt: at(NOW, -25 * HOUR_MS),
      });

      const first = await reservationRepository.completeStaleActive({
        cutoff: CUTOFF,
        resolvedAt: NOW,
      });
      const second = await reservationRepository.completeStaleActive({
        cutoff: CUTOFF,
        resolvedAt: NOW,
      });

      expect(first).toBe(1);
      expect(second).toBe(0);
    });
  });
});
