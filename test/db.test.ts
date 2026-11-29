import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

describe('database (real Postgres)', () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('connects through Drizzle', async () => {
    const { rows } = await testDb.db.execute<{ one: number }>(sql`select 1 as one`);
    expect(rows).toEqual([{ one: 1 }]);
  });

  it('records applied migrations', async () => {
    const { rows } = await testDb.db.execute<{ count: string }>(
      sql`select count(*) as count from drizzle.__drizzle_migrations`,
    );
    expect(Number(rows[0]?.count)).toBeGreaterThanOrEqual(1);
  });

  it('enables btree_gist and pgcrypto', async () => {
    const { rows } = await testDb.db.execute<{ extname: string }>(
      sql`select extname from pg_extension where extname in ('btree_gist', 'pgcrypto') order by extname`,
    );
    expect(rows.map((r) => r.extname)).toEqual(['btree_gist', 'pgcrypto']);
  });

  it('generates UUIDs', async () => {
    const { rows } = await testDb.db.execute<{ id: string }>(sql`select gen_random_uuid() as id`);
    expect(rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('supports an exclusion constraint on (id =, time range &&)', async () => {
    // Shape of the BE-7 booking constraint, on a scratch table in the throwaway DB.
    const { db } = testDb;
    await db.execute(sql`
      create table slot (
        caddie_id uuid not null,
        during tstzrange not null,
        exclude using gist (caddie_id with =, during with &&)
      )`);
    const insert = (caddie: string, from: string, to: string) =>
      db.execute(sql`insert into slot values (${caddie}, tstzrange(${from}, ${to}))`);
    const a = '00000000-0000-0000-0000-00000000000a';
    const b = '00000000-0000-0000-0000-00000000000b';

    await insert(a, '2026-06-01T08:00Z', '2026-06-01T12:30Z');
    // Same caddie, overlapping round: rejected with exclusion_violation.
    await expect(insert(a, '2026-06-01T10:00Z', '2026-06-01T14:30Z')).rejects.toMatchObject({
      cause: { code: '23P01' },
    });
    // Back-to-back (half-open range) and other caddies are fine.
    await insert(a, '2026-06-01T12:30Z', '2026-06-01T17:00Z');
    await insert(b, '2026-06-01T10:00Z', '2026-06-01T14:30Z');
  });
});
