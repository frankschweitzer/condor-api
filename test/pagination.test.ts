import { asc, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users } from '../src/db/schema/index.js';
import { fetchLimit, MAX_PAGE_LIMIT, pageQuery, toPage } from '../src/http/pagination.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

describe('pageQuery', () => {
  it('defaults and coerces query-string values', () => {
    expect(pageQuery.parse({})).toEqual({ limit: 20, offset: 0 });
    expect(pageQuery.parse({ limit: '5', offset: '10' })).toEqual({ limit: 5, offset: 10 });
  });

  it('rejects out-of-range and non-integer values', () => {
    for (const bad of [
      { limit: '0' },
      { limit: String(MAX_PAGE_LIMIT + 1) },
      { limit: '2.5' },
      { limit: 'ten' },
      { offset: '-1' },
      { offset: '10001' },
    ]) {
      expect(pageQuery.safeParse(bad).success).toBe(false);
    }
  });
});

describe('toPage', () => {
  it('trims the probe row and sets nextOffset', () => {
    expect(toPage([1, 2, 3], { limit: 2, offset: 4 })).toEqual({
      items: [1, 2],
      page: { limit: 2, offset: 4, nextOffset: 6 },
    });
  });

  it('has no next page when the probe row is missing', () => {
    expect(toPage([1, 2], { limit: 2, offset: 0 }).page.nextOffset).toBeNull();
    expect(toPage([], { limit: 2, offset: 0 })).toEqual({
      items: [],
      page: { limit: 2, offset: 0, nextOffset: null },
    });
  });
});

describe('paging a real query', () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.db
      .insert(users)
      .values(Array.from({ length: 5 }, (_, i) => ({ firebaseUid: `page-${i}` })));
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('walks every row exactly once', async () => {
    const seen: string[] = [];
    let q = pageQuery.parse({ limit: '2' });
    for (;;) {
      const rows = await testDb.db
        .select({ uid: users.firebaseUid })
        .from(users)
        .where(like(users.firebaseUid, 'page-%'))
        .orderBy(asc(users.firebaseUid), asc(users.id))
        .limit(fetchLimit(q))
        .offset(q.offset);
      const page = toPage(rows, q);
      seen.push(...page.items.map((r) => r.uid));
      if (page.page.nextOffset === null) break;
      q = { ...q, offset: page.page.nextOffset };
    }
    expect(seen).toEqual(['page-0', 'page-1', 'page-2', 'page-3', 'page-4']);
  });
});
