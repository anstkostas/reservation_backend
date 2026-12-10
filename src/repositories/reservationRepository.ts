import { prisma } from "@/config/prismaClient.js";
import { Prisma, type Reservation, type ReservationStatus } from "../generated/prisma/index.js";
import {
  PRISMA_ERROR_CODES,
  RESERVATION_BUFFER_HOURS,
  RESERVATION_STATUS,
  RESOLVED_BY,
} from "@/constants/index.js";
import type { ReservationWithRelations } from "@/dtos/reservationDTO.js";

/** Direction of the (scheduledAt, id) sort. */
export type SortDirection = "asc" | "desc";

/** Filters for paginated reservation lists. Every set field narrows the result (AND). */
export interface ReservationListFilter {
  restaurantId?: string;
  customerId?: string;
  status?: ReservationStatus;
  excludeStatus?: ReservationStatus;
  /** Each term must match firstname, lastname or email of the customer (case-insensitive). */
  searchTerms?: string[];
  /** Inclusive lower bound on scheduledAt. */
  scheduledFrom?: Date;
  /** Exclusive upper bound on scheduledAt. */
  scheduledBefore?: Date;
}

/** Keyset position for the (scheduledAt, id) sort. */
export interface ReservationKeyset {
  scheduledAt: Date;
  id: string;
}

// shared by findPage and countMatching so `total` always reflects exactly the same filters as the page
function buildListWhere(filter: ReservationListFilter): Prisma.ReservationWhereInput {
  const conditions: Prisma.ReservationWhereInput[] = [];
  if (filter.restaurantId) conditions.push({ restaurantId: filter.restaurantId });
  if (filter.customerId) conditions.push({ customerId: filter.customerId });
  if (filter.status) conditions.push({ status: filter.status });
  if (filter.excludeStatus) conditions.push({ status: { not: filter.excludeStatus } });
  // [from, before) — half-open so back-to-back ranges never count a row twice
  if (filter.scheduledFrom || filter.scheduledBefore) {
    conditions.push({
      scheduledAt: {
        ...(filter.scheduledFrom && { gte: filter.scheduledFrom }),
        ...(filter.scheduledBefore && { lt: filter.scheduledBefore }),
      },
    });
  }
  // one condition per term — every word must hit at least one of the three fields
  for (const term of filter.searchTerms ?? []) {
    conditions.push({
      customer: {
        OR: [
          { firstname: { contains: term, mode: "insensitive" } },
          { lastname: { contains: term, mode: "insensitive" } },
          { email: { contains: term, mode: "insensitive" } },
        ],
      },
    });
  }
  return { AND: conditions };
}

function buildKeysetWhere(
  after: ReservationKeyset,
  direction: SortDirection
): Prisma.ReservationWhereInput {
  // "after" = strictly later in the active sort order; id breaks ties between equal scheduledAt values
  if (direction === "asc") {
    return {
      OR: [
        { scheduledAt: { gt: after.scheduledAt } },
        { scheduledAt: after.scheduledAt, id: { gt: after.id } },
      ],
    };
  }
  return {
    OR: [
      { scheduledAt: { lt: after.scheduledAt } },
      { scheduledAt: after.scheduledAt, id: { lt: after.id } },
    ],
  };
}

export const reservationRepository = {
  /**
   * Creates a new reservation record.
   *
   * @param {Prisma.ReservationCreateInput} data - Fields for the new reservation
   * @param {Prisma.TransactionClient} [tx] - Optional Prisma transaction client
   * @returns {Promise<Reservation>} The created reservation
   */
  async create(
    data: Prisma.ReservationCreateInput,
    tx?: Prisma.TransactionClient
  ): Promise<Reservation> {
    const client = tx ?? prisma;
    return client.reservation.create({ data });
  },

  /**
   * Finds a single reservation by primary key.
   *
   * Inside a transaction (tx provided) the row is locked FOR UPDATE until the transaction ends,
   * so a concurrent cancel / resolve / update of the same reservation waits and then re-reads
   * the committed status instead of passing the same "is active" check.
   *
   * @param {string} id - Reservation UUID
   * @param {Prisma.TransactionClient} [tx] - Optional Prisma transaction client — pass it to lock the row
   * @returns {Promise<Reservation | null>} The reservation, or null if not found
   */
  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Reservation | null> {
    if (!tx) return prisma.reservation.findUnique({ where: { id } });

    // Prisma's findUnique has no FOR UPDATE — lock with raw SQL first, then read normally
    // so the result keeps Prisma's typed mapping (enums, dates) instead of raw column values.
    await tx.$queryRaw`SELECT id FROM "Reservations" WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.reservation.findUnique({ where: { id } });
  },

  /**
   * Finds one keyset page of reservations matching [filter], in (scheduledAt, id) order,
   * with restaurant and customer joined.
   *
   * @param {object} options
   * @param {ReservationListFilter} options.filter - Scope, status, search and scheduledAt range filters
   * @param {SortDirection} options.direction - Sort direction for both scheduledAt and the id tiebreak
   * @param {number} options.take - Max rows to return (callers pass page size + 1 to detect a next page)
   * @param {ReservationKeyset} [options.after] - Position of the last row already seen; omit for the first page
   * @returns {Promise<ReservationWithRelations[]>} Reservations in the requested order
   */
  async findPage(options: {
    filter: ReservationListFilter;
    direction: SortDirection;
    take: number;
    after?: ReservationKeyset;
  }): Promise<ReservationWithRelations[]> {
    const { filter, direction, take, after } = options;
    const results = await prisma.reservation.findMany({
      where: {
        AND: [buildListWhere(filter), ...(after ? [buildKeysetWhere(after, direction)] : [])],
      },
      include: {
        restaurant: { select: { name: true, address: true, phone: true } },
        customer: {
          select: { id: true, firstname: true, lastname: true, email: true },
        },
      },
      orderBy: [{ scheduledAt: direction }, { id: direction }],
      take,
    });

    // cast is safe — the include clause above guarantees restaurant and customer are present
    return results as ReservationWithRelations[];
  },

  /**
   * Counts reservations matching [filter] — the same filter as findPage, ignoring any cursor.
   *
   * @param {ReservationListFilter} filter - Scope, status, search and scheduledAt range filters
   * @returns {Promise<number>} Count of matching reservations
   */
  async countMatching(filter: ReservationListFilter): Promise<number> {
    return prisma.reservation.count({ where: buildListWhere(filter) });
  },

  /**
   * Updates a reservation by ID with the provided data.
   *
   * @param {string} id - Reservation UUID
   * @param {Prisma.ReservationUpdateInput} data - Fields to update
   * @param {Prisma.TransactionClient} [tx] - Optional Prisma transaction client — must be forwarded
   *   when called within a transaction to ensure the write is part of the same atomic operation
   * @returns {Promise<Reservation | null>} The updated reservation, or null if not found
   * @throws {Error} Any DB error other than record-not-found (P2025) — propagates to globalErrorHandler
   */
  async update(
    id: string,
    data: Prisma.ReservationUpdateInput,
    tx?: Prisma.TransactionClient
  ): Promise<Reservation | null> {
    const client = tx ?? prisma;
    try {
      return await client.reservation.update({ where: { id }, data });
    } catch (err) {
      // P2025 — record not found
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === PRISMA_ERROR_CODES.RECORD_NOT_FOUND
      ) {
        return null;
      }
      throw err;
    }
  },

  /**
   * Deletes a reservation by ID.
   *
   * @param {string} id - Reservation UUID
   * @param {Prisma.TransactionClient} [tx] - Optional Prisma transaction client
   * @returns {Promise<Reservation | null>} The deleted reservation, or null if not found
   * @throws {Error} Any DB error other than record-not-found (P2025) — propagates to globalErrorHandler
   */
  async delete(id: string, tx?: Prisma.TransactionClient): Promise<Reservation | null> {
    const client = tx ?? prisma;
    try {
      return await client.reservation.delete({ where: { id } });
    } catch (err) {
      // P2025 — record not found
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === PRISMA_ERROR_CODES.RECORD_NOT_FOUND
      ) {
        return null;
      }
      throw err;
    }
  },

  /**
   * Counts active reservations for a specific restaurant and time slot.
   * Used to check capacity before creating or updating a reservation.
   *
   * Always uses $queryRaw for the FOR UPDATE row lock — Prisma's findMany does not support it.
   * When called within a transaction (tx provided), the lock prevents overbooking race conditions.
   *
   * @param {string} restaurantId - Restaurant UUID
   * @param {Date} scheduledAt - Combined reservation datetime
   * @param {Prisma.TransactionClient} [tx] - Prisma transaction client — pass when inside a capacity-check transaction
   * @returns {Promise<number>} Count of active reservations for that slot
   */
  async countActiveBySlot(
    restaurantId: string,
    scheduledAt: Date,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx ?? prisma;
    // FOR UPDATE is appended only inside a transaction to prevent overbooking race conditions;
    // Prisma.raw injects the clause as a literal SQL fragment (not a parameter)
    const lockClause = tx ? Prisma.raw("FOR UPDATE") : Prisma.raw("");
    // COUNT(*) with FOR UPDATE in the same SELECT is rejected by PostgreSQL.
    // Subquery pattern: FOR UPDATE locks the rows in the inner query; COUNT(*) on the outer result avoids the conflict.
    const result = await client.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*)::bigint AS count
      FROM (
        SELECT id
        FROM "Reservations"
        WHERE "restaurantId" = ${restaurantId}::uuid
          AND "scheduledAt" = ${scheduledAt}::timestamp
          AND status = 'active'::"ReservationStatus"
        ${lockClause}
      ) AS locked
    `;
    return Number(result[0].count);
  },

  /**
   * Finds any active reservation for a customer whose scheduledAt falls within
   * RESERVATION_BUFFER_HOURS before or after the requested time.
   *
   * Used to enforce the per-customer 4-hour conflict rule: a customer cannot have
   * two active reservations within 4 hours of each other, regardless of restaurant.
   *
   * @param {string} customerId - Customer UUID
   * @param {Date} scheduledAt - The requested reservation datetime
   * @param {Prisma.TransactionClient} [tx] - Transaction client — must be forwarded to avoid stale reads
   * @param {string} [excludeId] - Reservation ID to exclude (pass the existing ID on update so it doesn't conflict with itself)
   * @returns {Promise<Reservation | null>} The conflicting reservation, or null if none found
   */
  async findActiveByCustomerInWindow(
    customerId: string,
    scheduledAt: Date,
    tx?: Prisma.TransactionClient,
    excludeId?: string
  ): Promise<Reservation | null> {
    const client = tx ?? prisma;
    const windowMs = RESERVATION_BUFFER_HOURS * 60 * 60 * 1000;
    const windowStart = new Date(scheduledAt.getTime() - windowMs);
    const windowEnd = new Date(scheduledAt.getTime() + windowMs);
    return client.reservation.findFirst({
      where: {
        customerId,
        status: RESERVATION_STATUS.ACTIVE,
        scheduledAt: { gte: windowStart, lte: windowEnd },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
  },

  /**
   * Marks every active reservation scheduled before `cutoff` as completed by the system.
   * Safe to repeat — rows already resolved no longer match `status: active`.
   *
   * @param {object} options
   * @param {Date} options.cutoff - Active reservations scheduled strictly before this are completed
   * @param {Date} options.resolvedAt - Timestamp written to resolvedAt
   * @returns {Promise<number>} Number of reservations updated
   */
  async completeStaleActive(options: { cutoff: Date; resolvedAt: Date }): Promise<number> {
    const result = await prisma.reservation.updateMany({
      where: { status: RESERVATION_STATUS.ACTIVE, scheduledAt: { lt: options.cutoff } },
      data: {
        status: RESERVATION_STATUS.COMPLETED,
        resolvedBy: RESOLVED_BY.SYSTEM,
        resolvedAt: options.resolvedAt,
      },
    });
    return result.count;
  },
};
