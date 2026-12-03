import jwt from "jsonwebtoken";
import { Request, Response, NextFunction } from "express";
import { prisma } from "@/config/prismaClient.js";
import { type Role } from "../generated/prisma/index.js";
import { NotAuthenticatedError } from "@/errors/index.js";
import { AUTH_CONFIG, COOKIE_CONFIG } from "@/config/env.js";
import { ERROR_CODES } from "@/constants/index.js";
import { userOutputDTO, type UserOutput } from "@/dtos/index.js";

/** Shape of the JWT payload signed by authService */
interface JwtPayloadWithId extends jwt.JwtPayload {
  id: string;
  role: Role;
}

/**
 * Returns the authenticated user from the request, or throws NotAuthenticatedError.
 * Use in any controller handler on a route protected by requireAuth middleware.
 *
 * @param {Request} req - Express request
 * @returns {UserOutput} The authenticated user
 * @throws {NotAuthenticatedError} If req.user is not populated
 */
export function getAuthUser(req: Request): UserOutput {
  if (!req.user) throw new NotAuthenticatedError(undefined, ERROR_CODES.AUTH_NOT_AUTHENTICATED);
  return req.user;
}

/**
 * Middleware to ensure the user is authenticated.
 * Reads the JWT from the configured httpOnly cookie, verifies it, and attaches
 * the sanitized user object to req.user for downstream handlers.
 *
 * @throws {NotAuthenticatedError} If cookie is missing, token is absent/invalid/expired, or user no longer exists
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (req.method === "OPTIONS") return next(); // allow CORS preflight requests through without auth

  try {
    if (req.cookies === undefined) {
      return next(
        new NotAuthenticatedError(
          "Cookie parser middleware not configured",
          ERROR_CODES.AUTH_COOKIE_PARSER_MISSING
        )
      );
    }

    const token: string | undefined = req.cookies[COOKIE_CONFIG.NAME];
    if (!token) {
      return next(
        new NotAuthenticatedError("No authentication token provided", ERROR_CODES.AUTH_NO_TOKEN)
      );
    }

    // cast is safe — we control the payload shape when signing (see JwtPayloadWithId above)
    const payload = jwt.verify(token, AUTH_CONFIG.JWT_SECRET) as JwtPayloadWithId;
    const userId = payload.id;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return next(new NotAuthenticatedError("User not found", ERROR_CODES.AUTH_USER_NOT_FOUND));
    }

    req.user = userOutputDTO(user);
    next();
  } catch (err) {
    if (err instanceof Error && err.name === "TokenExpiredError") {
      return next(new NotAuthenticatedError("Token expired", ERROR_CODES.AUTH_TOKEN_EXPIRED));
    }
    if (err instanceof Error && err.name === "JsonWebTokenError") {
      return next(new NotAuthenticatedError("Invalid token", ERROR_CODES.AUTH_TOKEN_INVALID));
    }
    next(err);
  }
}
