/**
 * Unit tests for reservationService.
 * Type: unit (repositories, validateReservationDateTime, and prisma.$transaction mocked;
 *       reservationOutputDTO runs for real).
 * Covers: createReservation — role guard, datetime-validation delegation, restaurant-not-found,
 *           4-hour conflict, capacity-full, happy path (status active, people does not gate slots);
 *         updateReservation — role guard, not-found, ownership guard, active-only (regression-guard),
 *           datetime-validation delegation on reschedule, restaurant-not-found on reschedule,
 *           conflict on reschedule, capacity-full on reschedule, same-slot self-exclusion (regression-guard),
 *           people-only skips time checks (regression-guard), happy path;
 *         cancelReservation — not-found, ownership guard, active-only (regression-guard), soft-cancel sets canceled;
 *         resolveReservation — owner guard, owner-no-restaurant, not-found, wrong-restaurant,
 *           active-only (regression-guard), no-show maps to no_show, completed mapping,
 *           resolvedBy owner + resolvedAt stamped, resolve-window boundaries (scheduledAt, +24h);
 *         autoResolveStaleReservations — cutoff = now − 24h, resolvedAt = now, returns the count;
 *         listOwnerReservations — owner guard, owner-no-restaurant (both short-circuit before findPage),
 *           view → status filter + direction mapping, limit + 1 / cursor forwarding, search split into
 *           terms, countMatching uses the page's filter, nextCursor payload { view, scheduledAt, id },
 *           to-resolve window (now − 24h + 1ms … now + 1ms, active, asc), from/to → scheduledFrom/Before,
 *           history status wire → Prisma mapping replaces excludeStatus;
 *         listCustomerReservations — customer guard, view mapping, limit + 1 / cursor forwarding,
 *           short page → hasMore false + null cursor, restaurantId narrows page + total;
 *         listCustomerRestaurants — customer guard (short-circuits the repository), { id, name } mapping.
 * Not yet covered: the numeric booking-window values (30-min minimum, ~2-month maximum) live in
 *           validateReservationDateTime (util) and the 4-hour window in findActiveByCustomerInWindow
 *           (repository) — both mocked here, assert those in their own files; the defensive
 *           `updated == null → NotFoundError` re-check after update (update/cancel/resolve).
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { reservationService } from "@/services/reservationService.js";
import { restaurantRepository, reservationRepository } from "@/repositories/index.js";
import { validateReservationDateTime, decodeCursor } from "@/utils/index.js";
import { prisma } from "@/config/prismaClient.js";
import { NotFoundError, ValidationError, ForbiddenError } from "@/errors/index.js";
import {
  ERROR_CODES,
  RESERVATION_STATUS,
  RESERVATION_VIEWS,
  RESOLVED_BY,
} from "@/constants/index.js";
import { Role, type Reservation, type Restaurant } from "../../generated/prisma/index.js";
import type { UserOutput } from "@/dtos/index.js";

// vi.mock uses RELATIVE paths (not the @/ alias) — vitest's hoisted mock cannot resolve the alias.
vi.mock("../../repositories/index.js", () => ({
  restaurantRepository: {
    findById: vi.fn(),
    findByOwnerId: vi.fn(),
    findBookedByCustomer: vi.fn(),
  },
  reservationRepository: {
    findById: vi.fn(),
    findActiveByCustomerInWindow: vi.fn(),
    countActiveBySlot: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    findPage: vi.fn(),
    countMatching: vi.fn(),
    completeStaleActive: vi.fn(),
  },
}));

// keep the real utils (paginatedOutputDTO needs encodeCursor from this barrel); stub only the validator
vi.mock("../../utils/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/index.js")>()),
  validateReservationDateTime: vi.fn(),
}));

vi.mock("../../config/prismaClient.js", () => ({
  prisma: { $transaction: vi.fn() },
}));

// $transaction is overloaded; vi.mocked() cannot resolve the interactive overload — narrow it first.
type InteractiveTxFn = (fn: (tx: typeof prisma) => Promise<unknown>) => Promise<unknown>;

const customerId = "customer-uuid-1";
const otherCustomerId = "customer-uuid-2";
const ownerId = "owner-uuid-1";
const restaurantId = "restaurant-uuid-1";
const reservationId = "reservation-uuid-1";

// validateReservationDateTime is mocked, so these instants are never range-checked here.
const slotA = new Date("2026-08-01T19:00:00.000Z");
const slotB = new Date("2026-08-02T19:00:00.000Z");

const mockCustomer: UserOutput = {
  id: customerId,
  email: "customer@example.com",
  firstname: "Cus",
  lastname: "Tomer",
  role: Role.customer,
};

const mockOwner: UserOutput = {
  id: ownerId,
  email: "owner@example.com",
  firstname: "Ow",
  lastname: "Ner",
  role: Role.owner,
};

const mockRestaurant: Restaurant = {
  id: restaurantId,
  name: "Test Bistro",
  description: "A test restaurant",
  address: "1 Main St",
  phone: "555-0100",
  capacity: 3,
  logoUrl: "logo.png",
  coverImageUrl: "cover.png",
  priceLevel: null,
  website: null,
  ownerId,
};

const mockActiveReservation: Reservation = {
  id: reservationId,
  scheduledAt: slotA,
  people: 2,
  status: RESERVATION_STATUS.ACTIVE,
  restaurantId,
  customerId,
  resolvedBy: null,
  resolvedAt: null,
};

describe("reservationService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Interactive-transaction mock: run the callback immediately with the mocked prisma as `tx`.
    // Repositories are already individually mocked, so the tx argument is inert.
    vi.mocked(prisma.$transaction as unknown as InteractiveTxFn).mockImplementation(async (fn) =>
      fn(prisma)
    );
  });

  describe("createReservation", () => {
    const createInput = { scheduledAt: slotA, people: 2 };

    it("throws ForbiddenError when the user is not a customer", async () => {
      // Oracle: DOMAIN.md roles — only customers create reservations.
      const thrown = await reservationService
        .createReservation(restaurantId, createInput, mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
      // Role guard short-circuits before any DB or validation work.
      expect(validateReservationDateTime).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("delegates datetime validation and propagates its failure", async () => {
      // Oracle: DOMAIN.md booking window is enforced via validateReservationDateTime — the
      // service's contract is to call it; the numeric 30-min/2-month rules are tested in that util.
      // mockImplementationOnce: vi.clearAllMocks() clears call history but NOT implementations,
      // so a persistent throwing mock would leak into every later test that calls the validator.
      vi.mocked(validateReservationDateTime).mockImplementationOnce(() => {
        throw new ValidationError("Invalid reservation time", []);
      });

      const thrown = await reservationService
        .createReservation(restaurantId, createInput, mockCustomer)
        .catch((e: unknown) => e);

      expect(validateReservationDateTime).toHaveBeenCalledWith(createInput.scheduledAt);
      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("throws NotFoundError when the restaurant does not exist", async () => {
      // Oracle: JSDoc @throws {NotFoundError} If restaurant does not exist.
      vi.mocked(restaurantRepository.findById).mockResolvedValue(null);

      const thrown = await reservationService
        .createReservation(restaurantId, createInput, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(NotFoundError);
    });

    it("throws ValidationError when the customer has a reservation within 4 hours", async () => {
      // Oracle: DOMAIN.md — a customer cannot have two active reservations within 4 hours.
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(
        mockActiveReservation
      );

      const thrown = await reservationService
        .createReservation(restaurantId, createInput, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
      // Message distinguishes this branch from the capacity branch (same error type).
      expect((thrown as ValidationError).message).toBe(
        "You already have a reservation within 4 hours of this time"
      );
      // Own code (not RESERVATION_TIME_INVALID) so clients can name the 4-hour rule.
      expect((thrown as ValidationError).code).toBe(ERROR_CODES.RESERVATION_TIME_CONFLICT);
    });

    it("throws ValidationError when active reservations have reached capacity", async () => {
      // Oracle: DOMAIN.md capacity rule — booking allowed only while active count < capacity.
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant); // capacity 3
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(reservationRepository.countActiveBySlot).mockResolvedValue(3); // == capacity

      const thrown = await reservationService
        .createReservation(restaurantId, createInput, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as ValidationError).message).toBe(
        "Restaurant is fully booked for this time slot"
      );
      expect(reservationRepository.create).not.toHaveBeenCalled();
    });

    it("creates with status active and does not let party size consume extra slots", async () => {
      // Oracle: DOMAIN.md — status is "active" on create; capacity counts SLOTS not headcount,
      // so a party of 8 still consumes exactly one slot. capacity 3, one slot taken → allowed.
      const bigParty = { scheduledAt: slotA, people: 8 };
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(reservationRepository.countActiveBySlot).mockResolvedValue(1); // < capacity
      vi.mocked(reservationRepository.create).mockResolvedValue({
        ...mockActiveReservation,
        people: 8,
      });

      const result = await reservationService.createReservation(
        restaurantId,
        bigParty,
        mockCustomer
      );

      expect(reservationRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          status: RESERVATION_STATUS.ACTIVE,
          people: 8,
          restaurant: { connect: { id: restaurantId } },
          customer: { connect: { id: customerId } },
        }),
        expect.anything()
      );
      expect(result.status).toBe("active");
      expect(result.people).toBe(8);
    });
  });

  describe("updateReservation", () => {
    it("throws ForbiddenError when the user is not a customer", async () => {
      // Oracle: DOMAIN.md roles — only customers update their reservations.
      const thrown = await reservationService
        .updateReservation(reservationId, { people: 4 }, mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
    });

    it("throws NotFoundError when the reservation does not exist", async () => {
      // Oracle: JSDoc @throws {NotFoundError} If reservation does not exist.
      vi.mocked(reservationRepository.findById).mockResolvedValue(null);

      const thrown = await reservationService
        .updateReservation(reservationId, { people: 4 }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(NotFoundError);
    });

    it("throws ForbiddenError when modifying another customer's reservation", async () => {
      // Oracle: cross-user isolation — a customer may only modify their own reservation (JSDoc @throws).
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        customerId: otherCustomerId,
      });

      const thrown = await reservationService
        .updateReservation(reservationId, { people: 4 }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
    });

    it("throws ValidationError when the reservation is not active", async () => {
      // regression-guard: "only active reservations can be modified" is NOT stated in DOMAIN.md.
      // Asserts current behavior; promote to an intent check once the rule is documented.
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.CANCELED,
      });

      const thrown = await reservationService
        .updateReservation(reservationId, { people: 4 }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("skips all time-based checks for a people-only update", async () => {
      // regression-guard: gating the time checks on scheduledAt changing is an implementation
      // detail, not a documented business rule.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        people: 5,
      });

      await reservationService.updateReservation(reservationId, { people: 5 }, mockCustomer);

      expect(validateReservationDateTime).not.toHaveBeenCalled();
      expect(reservationRepository.countActiveBySlot).not.toHaveBeenCalled();
    });

    it("delegates datetime validation when scheduledAt changes and propagates its failure", async () => {
      // Oracle: JSDoc — scheduledAt must pass validateReservationDateTime when changed.
      // Mirrors the same delegation contract as createReservation but gated on scheduledAt being present.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(validateReservationDateTime).mockImplementationOnce(() => {
        throw new ValidationError("Invalid reservation time", []);
      });

      const thrown = await reservationService
        .updateReservation(reservationId, { scheduledAt: slotB }, mockCustomer)
        .catch((e: unknown) => e);

      expect(validateReservationDateTime).toHaveBeenCalledWith(slotB);
      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("throws ValidationError when the new time conflicts within 4 hours", async () => {
      // Oracle: DOMAIN.md 4-hour per-customer buffer (applied to the new time, excluding self).
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(
        mockActiveReservation
      );

      const thrown = await reservationService
        .updateReservation(reservationId, { scheduledAt: slotB }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as ValidationError).message).toBe(
        "You already have a reservation within 4 hours of this time"
      );
      expect((thrown as ValidationError).code).toBe(ERROR_CODES.RESERVATION_TIME_CONFLICT);
    });

    it("throws NotFoundError when the restaurant no longer exists during a reschedule", async () => {
      // Oracle: JSDoc @throws {NotFoundError} If restaurant does not exist.
      // This path is only reachable when scheduledAt changes — the restaurant lookup is
      // skipped entirely for people-only updates.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(restaurantRepository.findById).mockResolvedValue(null);

      const thrown = await reservationService
        .updateReservation(reservationId, { scheduledAt: slotB }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(NotFoundError);
    });

    it("throws ValidationError when the new slot is at capacity", async () => {
      // Oracle: DOMAIN.md capacity rule applied to the new slot.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant); // capacity 3
      vi.mocked(reservationRepository.countActiveBySlot).mockResolvedValue(3); // different slot → no -1

      const thrown = await reservationService
        .updateReservation(reservationId, { scheduledAt: slotB }, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as ValidationError).message).toBe(
        "Restaurant is fully booked for the new time slot"
      );
    });

    it("excludes the reservation itself from the count when the slot is unchanged", async () => {
      // regression-guard: the same-slot -1 self-exclusion is not documented in DOMAIN.md.
      // Same slot at full count must still succeed (effective = count - 1 < capacity).
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation); // slotA
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant); // capacity 3
      vi.mocked(reservationRepository.countActiveBySlot).mockResolvedValue(3); // == capacity, same slot
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        people: 6,
      });

      const result = await reservationService.updateReservation(
        reservationId,
        { scheduledAt: slotA, people: 6 },
        mockCustomer
      );

      expect(result.id).toBe(reservationId);
    });

    it("updates the reservation on a valid reschedule", async () => {
      // Oracle: DOMAIN.md — a valid reschedule under capacity succeeds and returns the updated DTO.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.findActiveByCustomerInWindow).mockResolvedValue(null);
      vi.mocked(restaurantRepository.findById).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.countActiveBySlot).mockResolvedValue(1); // < capacity
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        scheduledAt: slotB,
      });

      const result = await reservationService.updateReservation(
        reservationId,
        { scheduledAt: slotB },
        mockCustomer
      );

      expect(reservationRepository.update).toHaveBeenCalledWith(
        reservationId,
        expect.objectContaining({ scheduledAt: slotB }),
        expect.anything()
      );
      expect(result.scheduledAt).toEqual(slotB);
    });
  });

  describe("cancelReservation", () => {
    it("throws NotFoundError when the reservation does not exist", async () => {
      // Oracle: JSDoc @throws {NotFoundError}.
      vi.mocked(reservationRepository.findById).mockResolvedValue(null);

      const thrown = await reservationService
        .cancelReservation(reservationId, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(NotFoundError);
    });

    it("throws ForbiddenError when cancelling another customer's reservation", async () => {
      // Oracle: cross-user isolation (JSDoc @throws {ForbiddenError}).
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        customerId: otherCustomerId,
      });

      const thrown = await reservationService
        .cancelReservation(reservationId, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
    });

    it("throws ValidationError when the reservation is not active", async () => {
      // regression-guard: "only active reservations can be canceled" is not stated in DOMAIN.md.
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.COMPLETED,
      });

      const thrown = await reservationService
        .cancelReservation(reservationId, mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("soft-cancels by setting status to canceled rather than deleting", async () => {
      // Oracle: DOMAIN.md soft cancel — sets status to "canceled"; hard deletes do not exist.
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.CANCELED,
      });

      const result = await reservationService.cancelReservation(reservationId, mockCustomer);

      expect(reservationRepository.update).toHaveBeenCalledWith(
        reservationId,
        { status: RESERVATION_STATUS.CANCELED },
        expect.anything()
      );
      expect(result.status).toBe("canceled");
    });
  });

  describe("resolveReservation", () => {
    // Plan D4: owners may resolve only inside [scheduledAt, scheduledAt + 24h). slotA is a fixed past
    // instant, so pin "now" to 1h after it — only Date is faked; promises/timers stay real.
    const HOUR_MS = 60 * 60 * 1000;
    const insideWindow = new Date(slotA.getTime() + HOUR_MS);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(insideWindow);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("throws ForbiddenError when the user is not an owner", async () => {
      // Oracle: DOMAIN.md roles — only owners resolve reservations.
      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockCustomer)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
    });

    it("throws ValidationError when the owner has no assigned restaurant", async () => {
      // Oracle: JSDoc @throws {ValidationError} If the owner has no assigned restaurant.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(null);

      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("throws NotFoundError when the reservation does not exist", async () => {
      // Oracle: JSDoc @throws {NotFoundError}.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue(null);

      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(NotFoundError);
    });

    it("throws ForbiddenError when the reservation belongs to another restaurant", async () => {
      // Oracle: an owner may only resolve reservations for their own restaurant (JSDoc @throws).
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        restaurantId: "other-restaurant-uuid",
      });

      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
    });

    it("throws ValidationError when the reservation is not active", async () => {
      // regression-guard: "only active reservations can be resolved" is not stated in DOMAIN.md.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.CANCELED,
      });

      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
    });

    it("maps the API status 'no-show' to the stored 'no_show' and back out", async () => {
      // Oracle: DOMAIN.md hyphen trap — API "no-show" is stored as no_show and the DTO maps it back.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.NO_SHOW,
      });

      const result = await reservationService.resolveReservation(
        reservationId,
        "no-show",
        mockOwner
      );

      expect(reservationRepository.update).toHaveBeenCalledWith(
        reservationId,
        {
          status: RESERVATION_STATUS.NO_SHOW,
          resolvedBy: RESOLVED_BY.OWNER,
          resolvedAt: insideWindow,
        },
        expect.anything()
      );
      expect(result.status).toBe("no-show");
    });

    it("resolves a reservation as completed", async () => {
      // Oracle: DOMAIN.md status semantics — "completed" set by the owner via /resolve.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.COMPLETED,
      });

      const result = await reservationService.resolveReservation(
        reservationId,
        "completed",
        mockOwner
      );

      // Oracle: plan D7 — an owner resolve stamps resolvedBy "owner" and resolvedAt = now.
      expect(reservationRepository.update).toHaveBeenCalledWith(
        reservationId,
        {
          status: RESERVATION_STATUS.COMPLETED,
          resolvedBy: RESOLVED_BY.OWNER,
          resolvedAt: insideWindow,
        },
        expect.anything()
      );
      expect(result.status).toBe("completed");
    });

    // [label, now relative to scheduledAt, allowed] — oracle: plan D4, window [scheduledAt, scheduledAt + 24h)
    const windowCases = [
      ["exactly at scheduledAt", 0, true],
      ["1 ms before scheduledAt", -1, false],
      ["1 ms before the 24h deadline", 24 * HOUR_MS - 1, true],
      ["exactly at the 24h deadline", 24 * HOUR_MS, false],
    ] as const;

    it.each(windowCases)("resolve %s → allowed: %s", async (_label, offsetMs, allowed) => {
      vi.setSystemTime(new Date(slotA.getTime() + offsetMs));
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findById).mockResolvedValue(mockActiveReservation);
      vi.mocked(reservationRepository.update).mockResolvedValue({
        ...mockActiveReservation,
        status: RESERVATION_STATUS.COMPLETED,
      });

      const thrown = await reservationService
        .resolveReservation(reservationId, "completed", mockOwner)
        .then(() => null)
        .catch((e: unknown) => e);

      if (allowed) {
        expect(thrown).toBeNull();
        expect(reservationRepository.update).toHaveBeenCalledTimes(1);
      } else {
        expect(thrown).toBeInstanceOf(ValidationError);
        expect((thrown as ValidationError).code).toBe(
          ERROR_CODES.RESERVATION_OUTSIDE_RESOLVE_WINDOW
        );
        expect(reservationRepository.update).not.toHaveBeenCalled();
      }
    });
  });

  describe("autoResolveStaleReservations", () => {
    it("completes reservations older than the 24h grace period and returns the count", async () => {
      // Oracle: plan D2/D3/D7 — cutoff = now − 24h, rows stamped resolvedAt = now.
      const now = new Date("2026-12-06T12:00:00.000Z");
      vi.mocked(reservationRepository.completeStaleActive).mockResolvedValue(3);

      const count = await reservationService.autoResolveStaleReservations(now);

      expect(reservationRepository.completeStaleActive).toHaveBeenCalledWith({
        cutoff: new Date("2026-12-05T12:00:00.000Z"),
        resolvedAt: now,
      });
      expect(count).toBe(3);
    });
  });

  // Oracle for every list case below: the plan's API contract (view semantics, sort directions,
  // limit + 1 fetch, cursor payload, search rule) — DOMAIN.md does not cover list tabs yet.
  // search: undefined — the owner query type always carries the key (Zod optional → transform output)
  const defaultListQuery = { view: RESERVATION_VIEWS.ALL, limit: 20, search: undefined };

  // [view, expected status filter, expected direction] — contract: upcoming = status active, soonest
  // first; history = status != active, newest first; all = no status filter, newest first.
  const viewMappingCases = [
    [RESERVATION_VIEWS.UPCOMING, { status: RESERVATION_STATUS.ACTIVE }, "asc"],
    [RESERVATION_VIEWS.HISTORY, { excludeStatus: RESERVATION_STATUS.ACTIVE }, "desc"],
    [RESERVATION_VIEWS.ALL, {}, "desc"],
  ] as const;

  // three rows; with limit 2 the third is only the "more rows exist" probe
  const listRows: Reservation[] = [
    { ...mockActiveReservation, id: "res-1", scheduledAt: slotA },
    { ...mockActiveReservation, id: "res-2", scheduledAt: slotB },
    { ...mockActiveReservation, id: "res-3", scheduledAt: slotB },
  ];

  describe("listOwnerReservations", () => {
    it("throws ForbiddenError when the user is not an owner", async () => {
      // Oracle: DOMAIN.md roles — owner-only view.
      const thrown = await reservationService
        .listOwnerReservations(mockCustomer, defaultListQuery)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
      expect(reservationRepository.findPage).not.toHaveBeenCalled();
    });

    it("throws ValidationError when the owner has no assigned restaurant", async () => {
      // Oracle: JSDoc @throws {ValidationError} If the owner has no assigned restaurant.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(null);

      const thrown = await reservationService
        .listOwnerReservations(mockOwner, defaultListQuery)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ValidationError);
      expect(reservationRepository.findPage).not.toHaveBeenCalled();
    });

    it.each(viewMappingCases)(
      "view=%s → scoped to the owner's restaurant with status filter %o, sorted %s",
      async (view, statusFilter, direction) => {
        vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
        vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
        vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

        await reservationService.listOwnerReservations(mockOwner, {
          view,
          limit: 20,
          search: undefined,
        });

        const expectedFilter = { restaurantId, ...statusFilter };
        expect(reservationRepository.findPage).toHaveBeenCalledWith(
          expect.objectContaining({ filter: expectedFilter, direction })
        );
        // total must reflect the same filters as the page
        expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
      }
    );

    it("fetches limit + 1 rows after the decoded cursor", async () => {
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);
      const cursor = { view: RESERVATION_VIEWS.UPCOMING, scheduledAt: slotA, id: "res-1" };

      await reservationService.listOwnerReservations(mockOwner, {
        view: RESERVATION_VIEWS.UPCOMING,
        limit: 2,
        cursor,
        search: undefined,
      });

      expect(reservationRepository.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ take: 3, after: cursor })
      );
    });

    it("splits the search on whitespace — every word becomes its own term", async () => {
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

      await reservationService.listOwnerReservations(mockOwner, {
        ...defaultListQuery,
        search: "john   smi",
      });

      const expectedFilter = { restaurantId, searchTerms: ["john", "smi"] };
      expect(reservationRepository.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ filter: expectedFilter })
      );
      expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
    });

    describe("to-resolve view", () => {
      const now = new Date("2026-12-10T15:00:00.000Z");
      const DAY_MS = 24 * 60 * 60 * 1000;

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(now);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("filters active rows with now − 24h < scheduledAt ≤ now, oldest first", async () => {
        // Oracle: plan D5 + DOMAIN.md resolve window [scheduledAt, scheduledAt + 24h)
        //   → as the repository's [from, before): from = now − 24h + 1ms, before = now + 1ms.
        vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
        vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
        vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

        await reservationService.listOwnerReservations(mockOwner, {
          view: RESERVATION_VIEWS.TO_RESOLVE,
          limit: 20,
          search: undefined,
        });

        const expectedFilter = {
          restaurantId,
          status: RESERVATION_STATUS.ACTIVE,
          scheduledFrom: new Date(now.getTime() - DAY_MS + 1),
          scheduledBefore: new Date(now.getTime() + 1),
        };
        expect(reservationRepository.findPage).toHaveBeenCalledWith(
          expect.objectContaining({ filter: expectedFilter, direction: "asc" })
        );
        expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
      });
    });

    it("passes the owner's from/to as an inclusive/exclusive scheduledAt range", async () => {
      // Oracle: plan D3 — from inclusive, to exclusive; repository takes scheduledFrom / scheduledBefore.
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);
      const from = new Date("2026-12-10T22:00:00.000Z");
      const to = new Date("2026-12-11T22:00:00.000Z");

      await reservationService.listOwnerReservations(mockOwner, {
        view: RESERVATION_VIEWS.UPCOMING,
        limit: 20,
        search: undefined,
        from,
        to,
      });

      const expectedFilter = {
        restaurantId,
        status: RESERVATION_STATUS.ACTIVE,
        scheduledFrom: from,
        scheduledBefore: to,
      };
      expect(reservationRepository.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ filter: expectedFilter, direction: "asc" })
      );
      expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
    });

    it.each([
      ["no-show", RESERVATION_STATUS.NO_SHOW],
      ["completed", RESERVATION_STATUS.COMPLETED],
      ["canceled", RESERVATION_STATUS.CANCELED],
    ] as const)(
      "history + status=%s → repository gets status %s and no excludeStatus",
      async (wireStatus, prismaStatus) => {
        // Oracle: plan D8 + DOMAIN.md hyphen trap ("no-show" on the wire, no_show in Prisma).
        vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
        vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
        vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

        await reservationService.listOwnerReservations(mockOwner, {
          view: RESERVATION_VIEWS.HISTORY,
          limit: 20,
          search: undefined,
          status: wireStatus,
        });

        const pageFilter = vi.mocked(reservationRepository.findPage).mock.calls[0][0].filter;
        expect(pageFilter.status).toBe(prismaStatus);
        expect(pageFilter.excludeStatus).toBeUndefined();
        expect(reservationRepository.findPage).toHaveBeenCalledWith(
          expect.objectContaining({ direction: "desc" })
        );
        expect(reservationRepository.countMatching).toHaveBeenCalledWith(pageFilter);
      }
    );

    it("returns limit DTOs, total, and a cursor for the last returned row tagged with the view", async () => {
      vi.mocked(restaurantRepository.findByOwnerId).mockResolvedValue(mockRestaurant);
      vi.mocked(reservationRepository.findPage).mockResolvedValue(listRows);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(9);

      const page = await reservationService.listOwnerReservations(mockOwner, {
        view: RESERVATION_VIEWS.HISTORY,
        limit: 2,
        search: undefined,
      });

      expect(page.items.map((r) => r.id)).toEqual(["res-1", "res-2"]);
      expect(page.meta.hasMore).toBe(true);
      expect(page.meta.total).toBe(9);
      // contract: reservation cursor = { view, scheduledAt (ISO), id } of the last row on this page
      expect(decodeCursor(page.meta.nextCursor as string)).toEqual({
        view: RESERVATION_VIEWS.HISTORY,
        scheduledAt: slotB.toISOString(),
        id: "res-2",
      });
    });
  });

  describe("listCustomerReservations", () => {
    it("throws ForbiddenError when the user is not a customer", async () => {
      // Oracle: DOMAIN.md roles — customer-only view.
      const thrown = await reservationService
        .listCustomerReservations(mockOwner, defaultListQuery)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
      expect(reservationRepository.findPage).not.toHaveBeenCalled();
    });

    it.each(viewMappingCases)(
      "view=%s → scoped to the customer with status filter %o, sorted %s",
      async (view, statusFilter, direction) => {
        vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
        vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

        await reservationService.listCustomerReservations(mockCustomer, { view, limit: 20 });

        const expectedFilter = { customerId, ...statusFilter };
        expect(reservationRepository.findPage).toHaveBeenCalledWith(
          expect.objectContaining({ filter: expectedFilter, direction })
        );
        expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
      }
    );

    it("fetches limit + 1 rows after the decoded cursor", async () => {
      vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);
      const cursor = { view: RESERVATION_VIEWS.ALL, scheduledAt: slotB, id: "res-2" };

      await reservationService.listCustomerReservations(mockCustomer, {
        view: RESERVATION_VIEWS.ALL,
        limit: 5,
        cursor,
      });

      expect(reservationRepository.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ take: 6, after: cursor })
      );
    });

    it("returns the customer's own reservations with hasMore false and a null cursor on a short page", async () => {
      vi.mocked(reservationRepository.findPage).mockResolvedValue([mockActiveReservation]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(1);

      const page = await reservationService.listCustomerReservations(
        mockCustomer,
        defaultListQuery
      );

      expect(page.items).toHaveLength(1);
      expect(page.items[0].customerId).toBe(customerId);
      expect(page.meta).toEqual({ hasMore: false, nextCursor: null, total: 1 });
    });

    it("narrows page and total to restaurantId while keeping the customer scope", async () => {
      // Oracle: plan Phase 2.1 — restaurant filter on top of the customer's own list.
      vi.mocked(reservationRepository.findPage).mockResolvedValue([]);
      vi.mocked(reservationRepository.countMatching).mockResolvedValue(0);

      await reservationService.listCustomerReservations(mockCustomer, {
        view: RESERVATION_VIEWS.UPCOMING,
        limit: 20,
        restaurantId,
      });

      const expectedFilter = { customerId, restaurantId, status: RESERVATION_STATUS.ACTIVE };
      expect(reservationRepository.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ filter: expectedFilter })
      );
      expect(reservationRepository.countMatching).toHaveBeenCalledWith(expectedFilter);
    });
  });

  describe("listCustomerRestaurants", () => {
    it("throws ForbiddenError with RESERVATION_CUSTOMER_ONLY when the user is not a customer", async () => {
      // Oracle: plan Phase 2.3 — same customer-role guard as listCustomerReservations.
      const thrown = await reservationService
        .listCustomerRestaurants(mockOwner)
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ForbiddenError);
      expect((thrown as ForbiddenError).code).toBe(ERROR_CODES.RESERVATION_CUSTOMER_ONLY);
      expect(restaurantRepository.findBookedByCustomer).not.toHaveBeenCalled();
    });

    it("returns the customer's booked restaurants as { id, name } in repository order", async () => {
      // Oracle: plan D13 — response items are [{ id, name }].
      vi.mocked(restaurantRepository.findBookedByCustomer).mockResolvedValue([
        { id: "restaurant-a", name: "Alpha" },
        { id: "restaurant-b", name: "Beta" },
      ]);

      const restaurants = await reservationService.listCustomerRestaurants(mockCustomer);

      expect(restaurantRepository.findBookedByCustomer).toHaveBeenCalledWith(customerId);
      expect(restaurants).toEqual([
        { id: "restaurant-a", name: "Alpha" },
        { id: "restaurant-b", name: "Beta" },
      ]);
    });
  });
});
