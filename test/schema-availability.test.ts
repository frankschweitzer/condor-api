import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { availabilities, caddies, clubs, users } from '../src/db/schema/index.js';
import { availabilityInsertSchema, serverOwned } from '../src/db/zod.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let n = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
});

afterAll(async () => {
  await testDb?.destroy();
});

/** Postgres error from a rejected Drizzle query (wrapped in .cause). */
async function pgError(p: Promise<unknown>): Promise<{ code: string; constraint?: string }> {
  try {
    await p;
  } catch (err) {
    return (err as { cause: { code: string; constraint?: string } }).cause;
  }
  throw new Error('expected query to fail');
}

async function newUser() {
  const [user] = await testDb.db
    .insert(users)
    .values({ firebaseUid: `uid-${++n}` })
    .returning();
  return user!;
}

async function newClub() {
  const user = await newUser();
  const [club] = await testDb.db
    .insert(clubs)
    .values({ userId: user.id, name: `Club ${n}`, address: 'x', zipcode: '08021', timezone: 'UTC' })
    .returning();
  return club!;
}

async function newCaddie() {
  const user = await newUser();
  const [caddie] = await testDb.db
    .insert(caddies)
    .values({ userId: user.id, name: 'C' })
    .returning();
  return caddie!;
}

const at = (hhmm: string, day = '01') => new Date(`2027-06-${day}T${hhmm}:00Z`);

describe('availabilities', () => {
  it('stores a one-off window with no recurrence', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const [a] = await testDb.db
      .insert(availabilities)
      .values({ caddieId: caddie.id, clubId: club.id, startAt: at('07:00'), endAt: at('15:00') })
      .returning();
    expect(a).toMatchObject({ recurrenceRule: null, startAt: at('07:00'), endAt: at('15:00') });
    expect(a!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a!.createdAt).toBeInstanceOf(Date);
    expect(a!.updatedAt).toBeInstanceOf(Date);
  });

  it('stores a recurring window as its first occurrence plus an RRULE', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const rule = 'FREQ=WEEKLY;BYDAY=SA,SU;UNTIL=20270901T000000Z';
    const [a] = await testDb.db
      .insert(availabilities)
      .values({
        caddieId: caddie.id,
        clubId: club.id,
        startAt: at('06:30', '05'),
        endAt: at('14:00', '05'),
        recurrenceRule: rule,
      })
      .returning();
    expect(a!.recurrenceRule).toBe(rule);
  });

  it('requires club_id (per-club availability)', async () => {
    const caddie = await newCaddie();
    const err = await pgError(
      testDb.db.execute(
        sql`insert into availabilities (caddie_id, start_at, end_at) values (${caddie.id}, ${at('07:00').toISOString()}, ${at('15:00').toISOString()})`,
      ),
    );
    expect(err.code).toBe('23502'); // not_null_violation
  });

  it('rejects windows that end at or before they start', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    for (const endAt of [at('07:00'), at('06:00')]) {
      const err = await pgError(
        testDb.db
          .insert(availabilities)
          .values({ caddieId: caddie.id, clubId: club.id, startAt: at('07:00'), endAt }),
      );
      expect(err).toMatchObject({ code: '23514', constraint: 'availabilities_end_after_start' });
    }
  });

  it('allows overlapping windows, at the same club and at different clubs', async () => {
    const [caddie, clubA, clubB] = [await newCaddie(), await newClub(), await newClub()];
    await testDb.db.insert(availabilities).values([
      { caddieId: caddie.id, clubId: clubA.id, startAt: at('07:00'), endAt: at('15:00') },
      { caddieId: caddie.id, clubId: clubA.id, startAt: at('12:00'), endAt: at('18:00') },
      { caddieId: caddie.id, clubId: clubB.id, startAt: at('07:00'), endAt: at('15:00') },
    ]);
    const rows = await testDb.db
      .select()
      .from(availabilities)
      .where(eq(availabilities.caddieId, caddie.id));
    expect(rows).toHaveLength(3);
  });

  it('finds one-off windows at a club covering a tee time through the round (rule 2)', async () => {
    const [caddie, club, other] = [await newCaddie(), await newClub(), await newClub()];
    await testDb.db.insert(availabilities).values([
      { caddieId: caddie.id, clubId: club.id, startAt: at('07:00'), endAt: at('13:00') }, // covers
      { caddieId: caddie.id, clubId: club.id, startAt: at('07:00'), endAt: at('11:00') }, // too short
      { caddieId: caddie.id, clubId: other.id, startAt: at('07:00'), endAt: at('13:00') }, // wrong club
    ]);
    const teeTime = at('08:00');
    const roundEnd = new Date(teeTime.getTime() + 270 * 60_000); // 12:30
    const covering = await testDb.db
      .select()
      .from(availabilities)
      .where(
        and(
          eq(availabilities.clubId, club.id),
          lte(availabilities.startAt, teeTime),
          gte(availabilities.endAt, roundEnd),
        ),
      );
    expect(covering).toHaveLength(1);
    expect(covering[0]!.endAt).toEqual(at('13:00'));
  });

  it('indexes club and caddie lookups', async () => {
    const result = await testDb.db.execute<{ indexname: string; indexdef: string }>(
      sql`select indexname, indexdef from pg_indexes where tablename = 'availabilities' order by indexname`,
    );
    const defs = Object.fromEntries(result.rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs['availabilities_caddie_club_start_idx']).toContain(
      '(caddie_id, club_id, start_at)',
    );
    expect(defs['availabilities_club_start_idx']).toContain('(club_id, start_at)');
  });

  it('refuses to delete a caddie or club that has availability', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    await testDb.db
      .insert(availabilities)
      .values({ caddieId: caddie.id, clubId: club.id, startAt: at('07:00'), endAt: at('15:00') });
    const c = await pgError(testDb.db.delete(caddies).where(eq(caddies.id, caddie.id)));
    expect(c).toMatchObject({
      code: '23503',
      constraint: 'availabilities_caddie_id_caddies_id_fk',
    });
    const cl = await pgError(testDb.db.delete(clubs).where(eq(clubs.id, club.id)));
    expect(cl).toMatchObject({ code: '23503', constraint: 'availabilities_club_id_clubs_id_fk' });
    // Deleting the caddie's user would cascade to the caddie, so it's refused too.
    const u = await pgError(testDb.db.delete(users).where(eq(users.id, caddie.userId)));
    expect(u.code).toBe('23503');
  });

  it('loads availability through relations', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    await testDb.db.insert(availabilities).values({
      caddieId: caddie.id,
      clubId: club.id,
      startAt: at('07:00'),
      endAt: at('15:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU',
    });
    const foundCaddie = await testDb.db.query.caddies.findFirst({
      where: eq(caddies.id, caddie.id),
      with: { availability: { with: { club: true } } },
    });
    expect(foundCaddie?.availability).toHaveLength(1);
    expect(foundCaddie?.availability[0]?.club.id).toBe(club.id);
    const foundClub = await testDb.db.query.clubs.findFirst({
      where: eq(clubs.id, club.id),
      with: { availability: { with: { caddie: true } } },
    });
    expect(foundClub?.availability[0]?.caddie.id).toBe(caddie.id);
  });
});

describe('availability Zod schemas', () => {
  const uuid = '3f1e7a52-8a7b-4c33-9a43-5d6b1c2e9f10';
  const window = { caddieId: uuid, clubId: uuid, startAt: at('07:00'), endAt: at('15:00') };

  it('accepts one-off and RRULE windows', () => {
    expect(availabilityInsertSchema.parse(window)).toEqual(window);
    for (const recurrenceRule of [
      'FREQ=WEEKLY',
      'FREQ=WEEKLY;BYDAY=SA,SU',
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270901T000000Z',
      'FREQ=DAILY;COUNT=10',
      'FREQ=MONTHLY;BYDAY=-1FR',
      null,
    ]) {
      expect(availabilityInsertSchema.parse({ ...window, recurrenceRule })).toEqual({
        ...window,
        recurrenceRule,
      });
    }
  });

  it('rejects malformed recurrence rules', () => {
    for (const recurrenceRule of [
      '',
      'weekly',
      'RRULE:FREQ=WEEKLY', // body only, no property name
      'BYDAY=SA;FREQ=WEEKLY', // FREQ first
      'FREQ=HOURLY', // sub-daily windows aren't a thing here
      'FREQ=WEEKLY;DTSTART=20270601T070000Z', // start_at is the DTSTART
      'FREQ=WEEKLY;',
      'FREQ=WEEKLY;BYDAY=' + 'SA,'.repeat(200) + 'SU',
    ]) {
      expect(availabilityInsertSchema.safeParse({ ...window, recurrenceRule }).success).toBe(false);
    }
  });

  it('requires caddie, club and both times; omits server-owned columns', () => {
    for (const key of ['caddieId', 'clubId', 'startAt', 'endAt'] as const) {
      const rest: Partial<typeof window> = { ...window };
      delete rest[key];
      expect(availabilityInsertSchema.safeParse(rest).success).toBe(false);
    }
    const body = availabilityInsertSchema.omit(serverOwned);
    expect(Object.keys(body.shape)).not.toContain('id');
  });
});
