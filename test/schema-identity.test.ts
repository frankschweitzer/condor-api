import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caddies, clubs, golferFavoriteCaddies, golfers, users } from '../src/db/schema/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let n = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
});

afterAll(async () => {
  await testDb?.destroy();
});

/** Postgres error code from a rejected Drizzle query (wrapped in .cause). */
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
    .values({ firebaseUid: `uid-${++n}`, email: `u${n}@example.com` })
    .returning();
  return user!;
}

async function newClub() {
  const user = await newUser();
  const [club] = await testDb.db
    .insert(clubs)
    .values({
      userId: user.id,
      name: 'Pine Valley',
      address: '1 East Atlantic Ave',
      zipcode: '08021',
      timezone: 'America/New_York',
    })
    .returning();
  return club!;
}

describe('users', () => {
  it('generates a UUID and timestamps', async () => {
    const user = await newUser();
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.createdAt).toBeInstanceOf(Date);
    expect(user.updatedAt).toBeInstanceOf(Date);
    expect(user.phone).toBeNull();
  });

  it('enforces unique firebase_uid', async () => {
    const user = await newUser();
    const err = await pgError(testDb.db.insert(users).values({ firebaseUid: user.firebaseUid }));
    expect(err).toMatchObject({ code: '23505', constraint: 'users_firebase_uid_unique' });
  });

  it('bumps updated_at on update', async () => {
    const user = await newUser();
    const [updated] = await testDb.db
      .update(users)
      .set({ phone: '+14155550123' })
      .where(eq(users.id, user.id))
      .returning();
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(user.updatedAt.getTime());
  });
});

describe('clubs', () => {
  it('applies booking-rule defaults', async () => {
    const club = await newClub();
    expect(club).toMatchObject({
      caddieResponseWindowMinutes: 120,
      defaultRoundMinutes: 270,
      maxLoopsPerCaddiePerDay: null,
      firstTeeMinutes: 480,
      lastTeeMinutes: 960,
      teeIntervalMinutes: 10,
      logoUrl: null,
    });
  });

  it('allows one club per login', async () => {
    const club = await newClub();
    const err = await pgError(
      testDb.db.insert(clubs).values({
        userId: club.userId,
        name: 'Second',
        address: 'x',
        zipcode: '00000',
        timezone: 'UTC',
      }),
    );
    expect(err).toMatchObject({ code: '23505', constraint: 'clubs_user_id_unique' });
  });

  it('rejects non-positive booking rules', async () => {
    const club = await newClub();
    const err = await pgError(
      testDb.db.update(clubs).set({ maxLoopsPerCaddiePerDay: 0 }).where(eq(clubs.id, club.id)),
    );
    expect(err).toMatchObject({ code: '23514', constraint: 'clubs_max_loops_positive' });
  });

  it.each([
    [{ firstTeeMinutes: -1 }, 'clubs_first_tee_range'],
    [{ lastTeeMinutes: 1440 }, 'clubs_last_tee_range'],
    [{ firstTeeMinutes: 961 }, 'clubs_last_tee_not_before_first'],
    [{ teeIntervalMinutes: 0 }, 'clubs_tee_interval_range'],
    [{ teeIntervalMinutes: 61 }, 'clubs_tee_interval_range'],
  ])('rejects tee times %j', async (values, constraint) => {
    const club = await newClub();
    const err = await pgError(testDb.db.update(clubs).set(values).where(eq(clubs.id, club.id)));
    expect(err).toMatchObject({ code: '23514', constraint });
  });

  it('refuses to delete the login of a club', async () => {
    const club = await newClub();
    const err = await pgError(testDb.db.delete(users).where(eq(users.id, club.userId)));
    expect(err.code).toBe('23503');
  });
});

describe('golfers and caddies', () => {
  it('lets one user be both a golfer and a caddie', async () => {
    const user = await newUser();
    const club = await newClub();
    const [golfer] = await testDb.db
      .insert(golfers)
      .values({
        userId: user.id,
        name: 'Ada',
        zipcode: '94110',
        handicap: 12.4,
        homeClubId: club.id,
      })
      .returning();
    const [caddie] = await testDb.db
      .insert(caddies)
      .values({ userId: user.id, name: 'Ada' })
      .returning();
    expect(golfer!.handicap).toBe(12.4);
    expect(caddie).toMatchObject({
      status: 'active',
      yearsExperience: 0,
      ratingAvg: 0,
      ratingCount: 0,
    });

    const found = await testDb.db.query.users.findFirst({
      where: eq(users.id, user.id),
      with: { golfer: { with: { homeClub: true } }, caddie: true },
    });
    expect(found?.golfer?.homeClub?.name).toBe('Pine Valley');
    expect(found?.caddie?.id).toBe(caddie!.id);
  });

  it('allows one golfer profile per user', async () => {
    const user = await newUser();
    await testDb.db.insert(golfers).values({ userId: user.id, name: 'A', zipcode: '94110' });
    const err = await pgError(
      testDb.db.insert(golfers).values({ userId: user.id, name: 'B', zipcode: '94110' }),
    );
    expect(err).toMatchObject({ code: '23505', constraint: 'golfers_user_id_unique' });
  });

  it('rejects out-of-range handicaps and ratings', async () => {
    const user = await newUser();
    const handicap = await pgError(
      testDb.db.insert(golfers).values({ userId: user.id, name: 'A', zipcode: '1', handicap: 60 }),
    );
    expect(handicap).toMatchObject({ code: '23514', constraint: 'golfers_handicap_range' });
    const rating = await pgError(
      testDb.db.insert(caddies).values({ userId: user.id, name: 'A', ratingAvg: 5.5 }),
    );
    expect(rating).toMatchObject({ code: '23514', constraint: 'caddies_rating_avg_range' });
  });

  it('rejects an unknown caddie status', async () => {
    const user = await newUser();
    const err = await pgError(
      testDb.db.execute(
        sql`insert into caddies (user_id, name, status) values (${user.id}, 'A', 'retired')`,
      ),
    );
    expect(err.code).toBe('22P02');
  });

  it('stores favorites, unique per pair, and cascades on delete', async () => {
    const g = await newUser();
    const c = await newUser();
    const [golfer] = await testDb.db
      .insert(golfers)
      .values({ userId: g.id, name: 'G', zipcode: '94110' })
      .returning();
    const [caddie] = await testDb.db
      .insert(caddies)
      .values({ userId: c.id, name: 'C' })
      .returning();
    const fav = { golferId: golfer!.id, caddieId: caddie!.id };
    await testDb.db.insert(golferFavoriteCaddies).values(fav);
    expect((await pgError(testDb.db.insert(golferFavoriteCaddies).values(fav))).code).toBe('23505');

    await testDb.db.delete(users).where(eq(users.id, c.id)); // cascades: caddie -> favorite
    const left = await testDb.db
      .select()
      .from(golferFavoriteCaddies)
      .where(eq(golferFavoriteCaddies.golferId, golfer!.id));
    expect(left).toEqual([]);
  });

  it('clears home_club_id when the club is deleted', async () => {
    const user = await newUser();
    const club = await newClub();
    const [golfer] = await testDb.db
      .insert(golfers)
      .values({ userId: user.id, name: 'A', zipcode: '94110', homeClubId: club.id })
      .returning();
    await testDb.db.delete(clubs).where(eq(clubs.id, club.id));
    const after = await testDb.db.query.golfers.findFirst({ where: eq(golfers.id, golfer!.id) });
    expect(after?.homeClubId).toBeNull();
  });
});
