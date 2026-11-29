import { encodeCursor } from "@/utils/index.js";

/** Top-level `meta` field of a paginated response. */
export interface PageMeta {
  /** Opaque cursor for the next page; `null` when `hasMore` is false. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Count of all rows matching the filters, ignoring the cursor. */
  total: number;
}

/** One page of items plus its meta — what services return to controllers. */
export interface Paginated<T> {
  items: T[];
  meta: PageMeta;
}

interface PageOptions<TRow, TItem> {
  limit: number;
  total: number;
  toItem: (row: TRow) => TItem;
  toCursor: (row: TRow) => Record<string, unknown>;
}

/**
 * Builds a page from rows fetched with `take: limit + 1`.
 * The extra row only signals that more rows exist — it is never returned.
 *
 * @param {TRow[]} rows - Rows fetched with `take: limit + 1`
 * @param {PageOptions<TRow, TItem>} options - Page size, total count, item mapper and cursor payload builder
 * @returns {Paginated<TItem>} At most `limit` items plus `meta`
 */
export function paginatedOutputDTO<TRow, TItem>(
  rows: TRow[],
  options: PageOptions<TRow, TItem>
): Paginated<TItem> {
  const hasMore = rows.length > options.limit;
  const pageRows = hasMore ? rows.slice(0, options.limit) : rows;
  const lastRow = pageRows.at(-1);
  return {
    items: pageRows.map(options.toItem),
    meta: {
      hasMore,
      total: options.total,
      // cursor comes from the last *returned* row — encoding the extra row would skip one item per page
      nextCursor: hasMore && lastRow ? encodeCursor(options.toCursor(lastRow)) : null,
    },
  };
}
