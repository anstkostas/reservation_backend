/**
 * Unit tests for dtos/paginationDTO — paginatedOutputDTO.
 * Type: unit (pure function; real encodeCursor/decodeCursor).
 * Oracle: plan API contract + "Key gotchas" — rows are fetched with take = limit + 1; the extra row only
 *   proves hasMore and is never returned; nextCursor comes from the last *returned* row; nextCursor is
 *   null when hasMore is false; total is passed through untouched.
 * Covers: limit + 1 rows → hasMore, limit items, cursor of last returned row; exactly limit rows →
 *   no more; fewer rows → no more; empty → empty items with total passed through; toItem mapping applied.
 */
import { describe, it, expect } from "vitest";
import { paginatedOutputDTO } from "@/dtos/index.js";
import { decodeCursor } from "@/utils/index.js";

interface Row {
  id: string;
  name: string;
}

const rows: Row[] = [
  { id: "1", name: "a" },
  { id: "2", name: "b" },
  { id: "3", name: "c" },
];

const options = {
  total: 42,
  toItem: (row: Row) => ({ label: row.name.toUpperCase() }),
  toCursor: (row: Row) => ({ id: row.id }),
};

describe("paginatedOutputDTO", () => {
  it("with limit + 1 rows: returns limit items, hasMore true, and a cursor for the last returned row", () => {
    const page = paginatedOutputDTO(rows, { ...options, limit: 2 });

    expect(page.items).toEqual([{ label: "A" }, { label: "B" }]);
    expect(page.meta.hasMore).toBe(true);
    // must point at row 2 (last returned), not row 3 (the probe) — otherwise one item per page is skipped
    expect(decodeCursor(page.meta.nextCursor as string)).toEqual({ id: "2" });
  });

  it("with exactly limit rows: hasMore false and nextCursor null", () => {
    const page = paginatedOutputDTO(rows, { ...options, limit: 3 });

    expect(page.items).toHaveLength(3);
    expect(page.meta).toEqual({ hasMore: false, nextCursor: null, total: 42 });
  });

  it("with fewer than limit rows: hasMore false and nextCursor null", () => {
    const page = paginatedOutputDTO(rows.slice(0, 1), { ...options, limit: 20 });

    expect(page.items).toEqual([{ label: "A" }]);
    expect(page.meta).toEqual({ hasMore: false, nextCursor: null, total: 42 });
  });

  it("with no rows: empty items, no cursor, total passed through", () => {
    const page = paginatedOutputDTO([], { ...options, total: 0, limit: 20 });

    expect(page).toEqual({ items: [], meta: { hasMore: false, nextCursor: null, total: 0 } });
  });
});
