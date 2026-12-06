import { prisma } from "@/config/prismaClient.js";
import { Prisma, Role } from "../generated/prisma/index.js";
import {
  restaurantRepository,
  reservationRepository,
  type ReservationListFilter,
  type SortDirection,
} from "@/repositories/index.js";
import {
  paginatedOutputDTO,
  reservationOutputDTO,
  type Paginated,
  type ReservationOutput,
} from "@/dtos/index.js";
import { validateReservationDateTime } from "@/utils/index.js";
import { NotFoundError, ValidationError, ForbiddenError } from "@/errors/index.js";
import {
  RESERVATION_STATUS,
  RESERVATION_VIEWS,
  RESERVATION_RESOLVE_GRACE_HOURS,
  RESOLVED_BY,
  ERROR_CODES,
  type ReservationView,
} from "@/constants/index.js";
import type {
  CreateReservationInput,
  UpdateReservationInput,
  ReservationStatusInput,
  ListCustomerReservationsQuery,
  ListOwnerReservationsQuery,
} from "@/validation/index.js";
import type { UserOutput } from "@/dtos/index.js";

/** Maps a tab view to its status filter and sort direction (DOMAIN: upcoming = status active, soonest first). */
function resolveView(view: ReservationView): {
  statusFilter: Pick<ReservationListFilter, "status" | "excludeStatus">;
  direction: SortDirection;
} {
  switch (view) {
    case RESERVATION_VIEWS.UPCOMING:
      return { statusFilter: { status: RESERVATION_STATUS.ACTIVE }, direction: "asc" };
    case RESERVATION_VIEWS.HISTORY:
      return { statusFilter: { excludeStatus: RESERVATION_STATUS.ACTIVE }, direction: "desc" };
    case RESERVATION_VIEWS.ALL:
      return { statusFilter: {}, direction: "desc" };
  }
}

const RESOLVE_GRACE_MS = RESERVATION_RESOLVE_GRACE_HOURS * 60 * 60 * 1000;

/**
 * Whether an owner may still resolve a reservation: inside [scheduledAt, scheduledAt + grace).
 * Before scheduledAt the guest hasn't had a chance to arrive; after the grace period the
 * auto-resolve job owns the outcome.
 *
 * @param {Date} scheduledAt - The reservation's scheduled time
 * @param {Date} now - Current time
 * @returns {boolean} True if the owner may resolve now
 */
function isWithinResolveWindow(scheduledAt: Date, now: Date): boolean {
  const start = scheduledAt.getTime();
  return now.getTime() >= start && now.getTime() < start + RESOLVE_GRACE_MS;
}

/**
 * Fetches one keyset page of reservations inside [scope] for the requested tab view, plus the
 * matching total. Shared tail of the owner and customer list methods (role checks stay in the callers).
 *
 * @param {Pick<ReservationListFilter, "restaurantId" | "customerId" | "searchTerms">} scope - Who the list belongs to, plus optional search terms
 * @param {Pick<ListCustomerReservationsQuery, "view" | "limit" | "cursor">} query - Validated view, limit and decoded cursor
 * @returns {Promise<Paginated<ReservationOutput>>} Reservation DTOs plus page meta
 */
async function fetchReservationPage(
  scope: Pick<ReservationListFilter, "restaurantId" | "customerId" | "searchTerms">,
  query: Pick<ListCustomerReservationsQuery, "view" | "limit" | "cursor">
): Promise<Paginated<ReservationOutput>> {
  const { statusFilter, direction } = resolveView(query.view);
  const filter: ReservationListFilter = { ...scope, ...statusFilter };

  // two independent reads, no transaction: total may drift by a row under concurrent writes — acceptable for a label
  const [rows, total] = await Promise.all([
    reservationRepository.findPage({
      filter,
      direction,
      take: query.limit + 1,
      after: query.cursor,
    }),
    reservationRepository.countMatching(filter),
  ]);

  return paginatedOutputDTO(rows, {
    limit: query.limit,
    total,
    toItem: reservationOutputDTO,
    toCursor: (row) => ({
      view: query.view,
      scheduledAt: row.scheduledAt.toISOString(),
      id: row.id,
    }),
  });
}

export const reservationService = {
  /**
   * Creates a new reservation for a customer at a specific restaurant and time.
   *
   * IMPORTANT:
   * - This method is TRANSACTIONAL.
   * - The transaction ensures that the overbooking check and reservation creation
   *   happen atomically, preventing race conditions.
   *
   * Business rules enforced:
   * - Only customers can create reservations.
   * - scheduledAt must be at least 30 minutes from now and within 2 months.
   * - Customer cannot have another active reservation within 4 hours of the requested time.
   * - Overbooking prevention: active reservations for the same slot cannot exceed capacity.
   * - Status is set to "active" on creation.
   *
   * @param {string} restaurantId - UUID of the restaurant
   * @param {CreateReservationInput} data - Validated reservation input (Zod-inferred)
   * @param {UserOutput} customer - Authenticated customer from req.user
   * @returns {Promise<ReservationOutput>} Reservation output DTO
   * @throws {ForbiddenError} If user role is not "customer"
   * @throws {ValidationError} If any business rule or validation fails
   * @throws {NotFoundError} If restaurant does not exist
   */
  async createReservation(
    restaurantId: string,
    data: CreateReservationInput,
    customer: UserOutput
  ): Promise<ReservationOutput> {
    if (customer.role !== Role.customer)
      throw new ForbiddenError(
        "Only customers can make reservations",
        ERROR_CODES.RESERVATION_CUSTOMER_ONLY
      );

    // Validate before entering the transaction — pure check, no DB access needed
    validateReservationDateTime(data.scheduledAt);

    return prisma.$transaction(async (tx) => {
      const restaurant = await restaurantRepository.findById(restaurantId, tx);
      if (!restaurant)
        throw new NotFoundError("Restaurant not found", ERROR_CODES.RESTAURANT_NOT_FOUND);

      // Per-customer 4-hour conflict check — runs inside the transaction to avoid stale reads
      const conflictingReservation = await reservationRepository.findActiveByCustomerInWindow(
        customer.id,
        data.scheduledAt,
        tx
      );
      if (conflictingReservation) {
        throw new ValidationError(
          "You already have a reservation within 4 hours of this time",
          [],
          ERROR_CODES.RESERVATION_TIME_CONFLICT
        );
      }

      // countActiveBySlot appends FOR UPDATE when tx is provided — locks matched rows
      // to prevent overbooking race conditions on concurrent bookings for the same slot
      const reservedTables = await reservationRepository.countActiveBySlot(
        restaurantId,
        data.scheduledAt,
        tx
      );

      if (reservedTables >= restaurant.capacity) {
        throw new ValidationError(
          "Restaurant is fully booked for this time slot",
          [],
          ERROR_CODES.RESERVATION_SLOT_FULL
        );
      }

      const createInput: Prisma.ReservationCreateInput = {
        scheduledAt: data.scheduledAt,
        people: data.people,
        status: RESERVATION_STATUS.ACTIVE,
        restaurant: { connect: { id: restaurantId } },
        customer: { connect: { id: customer.id } },
      };

      const reservation = await reservationRepository.create(createInput, tx);
      return reservationOutputDTO(reservation);
    });
  },

  /**
   * Updates an existing reservation for a customer.
   *
   * IMPORTANT:
   * - This method is TRANSACTIONAL.
   * - When scheduledAt changes, all time-based checks and the update happen atomically
   *   to prevent race conditions on concurrent bookings for the same slot.
   *
   * Business rules enforced:
   * - Only customers can update their own reservations.
   * - Only active reservations can be modified.
   * - scheduledAt must be at least 30 minutes from now and within 2 months (if changed).
   * - Customer cannot have another active reservation within 4 hours of the new time.
   * - Overbooking prevention: active reservations for the new slot cannot exceed capacity.
   *
   * @param {string} id - Reservation UUID
   * @param {UpdateReservationInput} data - Partial validated update payload (Zod-inferred)
   * @param {UserOutput} customer - Authenticated customer from req.user
   * @returns {Promise<ReservationOutput>} Updated reservation output DTO
   * @throws {ForbiddenError} If user attempts to modify another customer's reservation
   * @throws {ValidationError} If input validation fails or business rules violated
   * @throws {NotFoundError} If reservation or restaurant does not exist
   */
  async updateReservation(
    id: string,
    data: UpdateReservationInput,
    customer: UserOutput
  ): Promise<ReservationOutput> {
    if (customer.role !== Role.customer)
      throw new ForbiddenError(
        "Only customers can update reservations",
        ERROR_CODES.RESERVATION_CUSTOMER_ONLY
      );

    return prisma.$transaction(async (tx) => {
      const existing = await reservationRepository.findById(id, tx);
      if (!existing)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);

      if (existing.customerId !== customer.id) {
        throw new ForbiddenError(
          "Not allowed to modify another person's reservation",
          ERROR_CODES.RESERVATION_NOT_OWNER
        );
      }

      if (existing.status !== RESERVATION_STATUS.ACTIVE) {
        throw new ValidationError(
          "Only active reservations can be modified",
          [],
          ERROR_CODES.RESERVATION_NOT_ACTIVE
        );
      }

      const newScheduledAt = data.scheduledAt ?? existing.scheduledAt;

      if (data.scheduledAt !== undefined) {
        // All time-based checks are gated on scheduledAt actually changing —
        // a people-only update skips these entirely
        validateReservationDateTime(newScheduledAt);

        // Per-customer 4-hour conflict check — excludes this reservation so it doesn't conflict with itself
        const conflictingReservation = await reservationRepository.findActiveByCustomerInWindow(
          customer.id,
          newScheduledAt,
          tx,
          existing.id
        );
        if (conflictingReservation) {
          throw new ValidationError(
            "You already have a reservation within 4 hours of this time",
            [],
            ERROR_CODES.RESERVATION_TIME_CONFLICT
          );
        }

        const restaurant = await restaurantRepository.findById(existing.restaurantId, tx);
        if (!restaurant)
          throw new NotFoundError("Restaurant not found", ERROR_CODES.RESTAURANT_NOT_FOUND);

        const reservedTables = await reservationRepository.countActiveBySlot(
          existing.restaurantId,
          newScheduledAt,
          tx
        );

        // If the customer is moving to the same slot they already occupy, their current
        // reservation would be counted — subtract 1 to avoid false overbooking
        const isSameSlot = existing.scheduledAt.getTime() === newScheduledAt.getTime();
        const effectiveReserved = isSameSlot ? reservedTables - 1 : reservedTables;

        if (effectiveReserved >= restaurant.capacity) {
          throw new ValidationError(
            "Restaurant is fully booked for the new time slot",
            [],
            ERROR_CODES.RESERVATION_SLOT_FULL
          );
        }
      }

      const updatePayload: Prisma.ReservationUpdateInput = {};
      if (data.scheduledAt !== undefined) updatePayload.scheduledAt = data.scheduledAt;
      if (data.people !== undefined) updatePayload.people = data.people;

      const updated = await reservationRepository.update(id, updatePayload, tx);
      if (!updated)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);
      return reservationOutputDTO(updated);
    });
  },

  /**
   * Soft-cancels a reservation by setting its status to 'canceled'.
   *
   * @param {string} id - The UUID of the reservation to cancel
   * @param {UserOutput} customer - The authenticated customer from req.user
   * @returns {Promise<ReservationOutput>} The updated reservation DTO
   * @throws {NotFoundError} If the reservation is not found
   * @throws {ForbiddenError} If the reservation belongs to another customer
   * @throws {ValidationError} If the reservation is not active
   */
  async cancelReservation(id: string, customer: UserOutput): Promise<ReservationOutput> {
    return prisma.$transaction(async (tx) => {
      const reservation = await reservationRepository.findById(id, tx);
      if (!reservation)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);

      if (reservation.customerId !== customer.id) {
        throw new ForbiddenError(
          "Cannot cancel another customer's reservation",
          ERROR_CODES.RESERVATION_NOT_OWNER
        );
      }

      if (reservation.status !== RESERVATION_STATUS.ACTIVE) {
        throw new ValidationError(
          "Only active reservations can be canceled",
          [],
          ERROR_CODES.RESERVATION_NOT_ACTIVE
        );
      }

      // Soft cancel — sets status to "canceled" instead of deleting the row
      const updated = await reservationRepository.update(
        id,
        {
          status: RESERVATION_STATUS.CANCELED,
        },
        tx
      );
      if (!updated)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);
      return reservationOutputDTO(updated);
    });
  },

  /**
   * Resolves a reservation by marking it as completed or no-show.
   *
   * @param {string} id - The UUID of the reservation to resolve
   * @param {ReservationStatusInput["status"]} status - Resolution status ("completed" or "no-show")
   * @param {UserOutput} user - The authenticated owner from req.user
   * @returns {Promise<ReservationOutput>} The updated reservation DTO
   * @throws {ForbiddenError} If the user is not an owner, or reservation belongs to another restaurant
   * @throws {ValidationError} If the owner has no assigned restaurant, the reservation is not active,
   *   or now is outside the resolve window [scheduledAt, scheduledAt + RESERVATION_RESOLVE_GRACE_HOURS)
   * @throws {NotFoundError} If the reservation is not found
   */
  async resolveReservation(
    id: string,
    status: ReservationStatusInput["status"],
    user: UserOutput
  ): Promise<ReservationOutput> {
    if (user.role !== Role.owner) {
      throw new ForbiddenError(
        "Only owners can mark a reservation as completed or no-show",
        ERROR_CODES.RESERVATION_OWNER_ONLY
      );
    }

    return prisma.$transaction(async (tx) => {
      const restaurant = await restaurantRepository.findByOwnerId(user.id, tx);
      if (!restaurant)
        throw new ValidationError(
          "Owner has no assigned restaurant",
          [],
          ERROR_CODES.RESERVATION_OWNER_NO_RESTAURANT
        );

      const reservation = await reservationRepository.findById(id, tx);
      if (!reservation)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);

      if (reservation.restaurantId !== restaurant.id) {
        throw new ForbiddenError(
          "Cannot resolve reservation for another restaurant",
          ERROR_CODES.RESERVATION_WRONG_RESTAURANT
        );
      }

      if (reservation.status !== RESERVATION_STATUS.ACTIVE) {
        throw new ValidationError(
          "Only active reservations can be resolved",
          [],
          ERROR_CODES.RESERVATION_NOT_ACTIVE
        );
      }

      const now = new Date();
      if (!isWithinResolveWindow(reservation.scheduledAt, now)) {
        throw new ValidationError(
          `Reservations can only be resolved between their scheduled time and ${RESERVATION_RESOLVE_GRACE_HOURS} hours after`,
          [],
          ERROR_CODES.RESERVATION_OUTSIDE_RESOLVE_WINDOW
        );
      }

      // Zod validates "no-show" (hyphen) but Prisma stores no_show (underscore) internally
      const prismaStatus =
        status === "no-show" ? RESERVATION_STATUS.NO_SHOW : RESERVATION_STATUS.COMPLETED;

      const updated = await reservationRepository.update(
        id,
        { status: prismaStatus, resolvedBy: RESOLVED_BY.OWNER, resolvedAt: now },
        tx
      );
      if (!updated)
        throw new NotFoundError("Reservation not found", ERROR_CODES.RESERVATION_NOT_FOUND);
      return reservationOutputDTO(updated);
    });
  },

  /**
   * Completes every active reservation whose resolve window has closed
   * (scheduledAt older than RESERVATION_RESOLVE_GRACE_HOURS), marked as resolved by the system.
   *
   * Business rules:
   * - Never records a no-show — only the owner can do that.
   * - An unresolved reservation past the grace period is assumed attended → completed.
   * - Targets all stale rows (not a time slice), so it is safe to repeat and catches up after downtime.
   *
   * @param {Date} [now=new Date()] - Current time (injectable for tests)
   * @returns {Promise<number>} Number of reservations auto-completed
   */
  async autoResolveStaleReservations(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RESOLVE_GRACE_MS);
    return reservationRepository.completeStaleActive({ cutoff, resolvedAt: now });
  },

  /**
   * Lists one page of reservations for a restaurant owner, filtered by tab view and optional customer search.
   *
   * @param {UserOutput} user - The authenticated owner from req.user
   * @param {ListOwnerReservationsQuery} query - Validated view, limit, decoded cursor and search term
   * @returns {Promise<Paginated<ReservationOutput>>} Reservation DTOs plus page meta
   * @throws {ForbiddenError} If the user is not an owner
   * @throws {ValidationError} If the owner has no assigned restaurant
   */
  async listOwnerReservations(
    user: UserOutput,
    query: ListOwnerReservationsQuery
  ): Promise<Paginated<ReservationOutput>> {
    if (user.role !== Role.owner) {
      throw new ForbiddenError(
        "Only owners can view active reservations",
        ERROR_CODES.RESERVATION_OWNER_ONLY
      );
    }

    const restaurant = await restaurantRepository.findByOwnerId(user.id);
    if (!restaurant)
      throw new ValidationError(
        "Owner has no assigned restaurant",
        [],
        ERROR_CODES.RESERVATION_OWNER_NO_RESTAURANT
      );

    return fetchReservationPage(
      {
        restaurantId: restaurant.id,
        // "john smi" → ["john", "smi"]; the schema already trimmed it, so no empty terms
        searchTerms: query.search?.split(/\s+/),
      },
      query
    );
  },

  /**
   * Lists one page of reservations for a customer, filtered by tab view.
   *
   * @param {UserOutput} customer - The authenticated customer from req.user
   * @param {ListCustomerReservationsQuery} query - Validated view, limit and decoded cursor
   * @returns {Promise<Paginated<ReservationOutput>>} Reservation DTOs plus page meta
   * @throws {ForbiddenError} If the user is not a customer
   */
  async listCustomerReservations(
    customer: UserOutput,
    query: ListCustomerReservationsQuery
  ): Promise<Paginated<ReservationOutput>> {
    if (customer.role !== Role.customer) {
      throw new ForbiddenError(
        "Only customers can view their reservations",
        ERROR_CODES.RESERVATION_CUSTOMER_ONLY
      );
    }

    return fetchReservationPage({ customerId: customer.id }, query);
  },
};
