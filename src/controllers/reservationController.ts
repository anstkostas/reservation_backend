import { Request, Response, NextFunction } from "express";
import { reservationService } from "@/services/index.js";
import { sendResponse, sendPaginatedResponse } from "@/utils/index.js";
import { HTTP_STATUS, RESPONSE_MESSAGES } from "@/constants/index.js";
import { getAuthUser } from "@/middlewares/index.js";
import type {
  CreateReservationInput,
  UpdateReservationInput,
  ReservationStatusInput,
  ListCustomerReservationsQuery,
  ListOwnerReservationsQuery,
} from "@/validation/index.js";

export const reservationController = {
  /**
   * Creates a new reservation for the authenticated customer at the specified restaurant.
   */
  async createReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { restaurantId } = req.params as { restaurantId: string };
      const reservation = await reservationService.createReservation(
        restaurantId,
        req.body as CreateReservationInput,
        getAuthUser(req)
      );
      sendResponse(res, reservation, HTTP_STATUS.CREATED, RESPONSE_MESSAGES.RESERVATION.CREATED);
    } catch (err) {
      next(err);
    }
  },

  /**
   * Updates an existing reservation's date, time, or party size.
   */
  async updateReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as { id: string };
      const updatedReservation = await reservationService.updateReservation(
        id,
        req.body as UpdateReservationInput,
        getAuthUser(req)
      );
      sendResponse(res, updatedReservation, HTTP_STATUS.OK, RESPONSE_MESSAGES.RESERVATION.UPDATED);
    } catch (err) {
      next(err);
    }
  },

  /**
   * Soft-cancels a reservation by setting its status to "canceled".
   */
  async cancelReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as { id: string };
      const canceledReservation = await reservationService.cancelReservation(id, getAuthUser(req));
      sendResponse(
        res,
        canceledReservation,
        HTTP_STATUS.OK,
        RESPONSE_MESSAGES.RESERVATION.CANCELED
      );
    } catch (err) {
      next(err);
    }
  },

  /**
   * Resolves a reservation as "completed" or "no-show". Owner only.
   */
  async resolveReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as { id: string };
      const { status } = req.body as ReservationStatusInput;
      const resolvedReservation = await reservationService.resolveReservation(
        id,
        status,
        getAuthUser(req)
      );
      const message =
        status === "completed"
          ? RESPONSE_MESSAGES.RESERVATION.COMPLETED
          : RESPONSE_MESSAGES.RESERVATION.NO_SHOW;
      sendResponse(res, resolvedReservation, HTTP_STATUS.OK, message);
    } catch (err) {
      next(err);
    }
  },

  /**
   * Lists one page of reservations for the authenticated owner's restaurant.
   */
  async listOwnerReservations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // cast is safe: validate MW replaced req.query with the parsed (and cursor-decoded) value
      const query = req.query as unknown as ListOwnerReservationsQuery;
      const page = await reservationService.listOwnerReservations(getAuthUser(req), query);
      sendPaginatedResponse(res, page, RESPONSE_MESSAGES.RESERVATION.RETRIEVED);
    } catch (err) {
      next(err);
    }
  },

  /**
   * Lists one page of reservations belonging to the authenticated customer.
   */
  async listCustomerReservations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // cast is safe: validate MW replaced req.query with the parsed (and cursor-decoded) value
      const query = req.query as unknown as ListCustomerReservationsQuery;
      const page = await reservationService.listCustomerReservations(getAuthUser(req), query);
      sendPaginatedResponse(res, page, RESPONSE_MESSAGES.RESERVATION.RETRIEVED);
    } catch (err) {
      next(err);
    }
  },

  /**
   * Lists the restaurants the authenticated customer has booked, for the restaurant filter.
   */
  async listCustomerRestaurants(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurants = await reservationService.listCustomerRestaurants(getAuthUser(req));
      sendResponse(
        res,
        restaurants,
        HTTP_STATUS.OK,
        RESPONSE_MESSAGES.RESERVATION.RESTAURANTS_RETRIEVED
      );
    } catch (err) {
      next(err);
    }
  },
};
