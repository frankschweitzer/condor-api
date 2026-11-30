import { z } from 'zod';

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
export const MAX_PAGE_OFFSET = 10_000;

/**
 * `?limit=&offset=` for list endpoints. Merge it into a route's query schema:
 *
 *   validate({ query: pageQuery.extend({ date: z.iso.date() }) })
 */
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export type PageQuery = z.output<typeof pageQuery>;

export interface Page<T> {
  items: T[];
  page: { limit: number; offset: number; nextOffset: number | null };
}

/**
 * Query one row more than the page holds, so toPage can tell whether there's a
 * next page without a COUNT:
 *
 *   const rows = await db.select().from(t).orderBy(t.teeTime, t.id)
 *     .limit(fetchLimit(q)).offset(q.offset);
 *   res.json(toPage(rows, q));
 *
 * Always order by a unique key (e.g. end with `id`) so pages don't overlap.
 */
export const fetchLimit = (q: PageQuery) => q.limit + 1;

export function toPage<T>(rows: T[], q: PageQuery): Page<T> {
  const hasMore = rows.length > q.limit;
  return {
    items: hasMore ? rows.slice(0, q.limit) : rows,
    page: { limit: q.limit, offset: q.offset, nextOffset: hasMore ? q.offset + q.limit : null },
  };
}
