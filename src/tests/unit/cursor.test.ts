/**
 * Unit tests for utils/cursor — encodeCursor / decodeCursor.
 * Type: unit (pure functions, no mocks).
 * Oracle: plan API contract — cursor = base64url(JSON.stringify(payload)); malformed cursor → null
 *   (the schema then turns it into a 400).
 * Covers: round-trip of both contract payload shapes, output is URL-safe base64, garbage string → null,
 *   valid base64url of non-JSON text → null.
 */
import { describe, it, expect } from "vitest";
import { encodeCursor, decodeCursor } from "@/utils/index.js";

describe("cursor utils", () => {
  it("round-trips a restaurant cursor payload", () => {
    const payload = {
      sort: "name",
      name: "Μεζεδοπωλείο & Co",
      id: "0b9d7a8e-1f3c-4d2a-9b6e-5c4f3a2b1d0e",
    };

    expect(decodeCursor(encodeCursor(payload))).toEqual(payload);
  });

  it("round-trips a reservation cursor payload", () => {
    const payload = {
      view: "upcoming",
      scheduledAt: "2026-12-01T19:00:00.000Z",
      id: "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
    };

    expect(decodeCursor(encodeCursor(payload))).toEqual(payload);
  });

  it("produces a URL-safe base64url string (no +, / or = padding)", () => {
    // non-ASCII name forces bytes that would produce + or / in plain base64
    const cursor = encodeCursor({ sort: "name", name: "Ταβέρνα???>>>", id: "x" });

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("returns null for a string that is not base64url JSON", () => {
    expect(decodeCursor("garbage!!not-a-cursor")).toBeNull();
  });

  it("returns null for valid base64url whose text is not JSON", () => {
    const notJson = Buffer.from("hello world", "utf8").toString("base64url");

    expect(decodeCursor(notJson)).toBeNull();
  });
});
