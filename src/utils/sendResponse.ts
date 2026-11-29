import { Response } from "express";
import { HTTP_STATUS, RESPONSE_MESSAGES } from "@/constants/index.js";
// type-only: dtos imports utils at runtime, so a value import here would create a cycle
import type { Paginated } from "@/dtos/index.js";

/**
 * Sends a standardised success JSON response.
 *
 * @param {Response} res - Express response object
 * @param {unknown} data - Response payload
 * @param {number} status - HTTP status code (default: 200)
 * @param {string | null} message - Optional human-readable message; falls back to RESPONSE_MESSAGES.SUCCESS
 * @returns {void}
 */
export function sendResponse(
  res: Response,
  data: unknown,
  status: number = 200,
  message: string | null = null
): void {
  const payload: { success: boolean; data: unknown; message: string } = {
    success: true,
    data,
    message: message ?? RESPONSE_MESSAGES.SUCCESS,
  };
  res.status(status).json(payload);
}

/**
 * Sends a standardised 200 response for a paginated list.
 * `data` stays the item array; pagination info goes in a top-level `meta` field.
 *
 * @param {Response} res - Express response object
 * @param {Paginated<T>} page - Items plus meta from a paginated service call
 * @param {string | null} message - Optional human-readable message; falls back to RESPONSE_MESSAGES.SUCCESS
 * @returns {void}
 */
export function sendPaginatedResponse<T>(
  res: Response,
  page: Paginated<T>,
  message: string | null = null
): void {
  res.status(HTTP_STATUS.OK).json({
    success: true,
    data: page.items,
    message: message ?? RESPONSE_MESSAGES.SUCCESS,
    meta: page.meta,
  });
}
