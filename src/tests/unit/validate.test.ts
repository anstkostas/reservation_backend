/**
 * Unit tests for middlewares/validate — focused on property "query".
 * Type: unit, driven through a minimal real Express app + supertest. A hand-built req mock cannot
 *   reproduce Express 5's getter-only `req.query` accessor, which is the bug this guards against.
 * Oracle: validate JSDoc ("on success, replaces req[property] with the parsed value; on failure,
 *   calls next(ValidationError) with field-level details") + plan "Key gotchas" (Express 5 req.query
 *   assignment throws TypeError without the fix).
 * Covers: query — parsed (coerced, defaulted, unknown keys stripped) value readable downstream, no
 *   TypeError; query failure → ValidationError with field + VALIDATION_ERROR code;
 *   body — still replaced with the parsed value (regression).
 */
import { describe, it, expect } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { z } from "zod";
import { validate } from "@/middlewares/validate.js";
import { ValidationError } from "@/errors/index.js";
import { ERROR_CODES, HTTP_STATUS } from "@/constants/index.js";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).default(20),
  view: z.enum(["upcoming", "all"]).default("all"),
});

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.get("/query", validate(querySchema, "query"), (req: Request, res: Response) => {
    res.json({ query: req.query });
  });
  app.post("/body", validate(z.object({ n: z.coerce.number() })), (req: Request, res: Response) => {
    res.json({ body: req.body });
  });
  // minimal stand-in for globalErrorHandler — surfaces what validate passed to next()
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ValidationError) {
      res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ kind: "ValidationError", code: err.code, details: err.details });
      return;
    }
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({ kind: "other", message: String(err) });
  });
  return app;
}

describe("validate middleware — query", () => {
  it("replaces req.query with the parsed value without throwing (coerced, defaulted, unknown keys stripped)", async () => {
    const res = await request(buildApp()).get("/query?limit=5&extra=1");

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.query).toEqual({ limit: 5, view: "all" });
  });

  it("applies defaults when the query string is empty", async () => {
    const res = await request(buildApp()).get("/query");

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.query).toEqual({ limit: 20, view: "all" });
  });

  it("forwards a ValidationError with the failing field and VALIDATION_ERROR code", async () => {
    const res = await request(buildApp()).get("/query?limit=0");

    expect(res.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(res.body.kind).toBe("ValidationError");
    expect(res.body.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(["limit"]);
  });
});

describe("validate middleware — body (regression)", () => {
  it("still replaces req.body with the parsed value", async () => {
    const res = await request(buildApp()).post("/body").send({ n: "7", junk: true });

    expect(res.status).toBe(HTTP_STATUS.OK);
    expect(res.body.body).toEqual({ n: 7 });
  });
});
