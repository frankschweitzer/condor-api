import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  availabilities,
  bookings,
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  golferFavoriteCaddies,
  golfers,
  users,
} from '../src/db/schema/index.js';
import {
  checkCaddieAvailability,
  findAvailableCaddies,
  holdEndsAt,
  localDayBounds,
  TRAVEL_BUFFER_MINUTES,
} from '../src/services/search.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};

const db = () => testDb.db;
const MIN = 60_000;
const at = (iso: string) => new Date(iso);
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MIN);

async function newUser() {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await db()
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com` })
    .returning();
  return { token, userId: user!.id };
}

interface ClubOpts {
  timezone?: string;
  defaultRoundMinutes?: number;
  maxLoopsPerCaddiePerDay?: number | null;
}
async function newClub(opts: ClubOpts = {}) {
  const { userId } = await newUser();
  const [club] = await db()
    .insert(clubs)
    .values({
      userId,
      name: 'Pine Valley',
      address: '1 Main St',
      zipcode: '08021',
      timezone: 'America/New_York',
      ...opts,
    })
    .returning();
  return club!;
}

async function newGolfer(userId?: string) {
  const user = userId ? { token: '', userId } : await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: user.userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  return { token: user.token, id: golfer!.id, userId: user.userId };
}

async function member(golferId: string, clubId: string, status = 'active' as const) {
  await db()
    .insert(clubMemberships)
    .values({ golferId, clubId, status: status as 'active' | 'pending' | 'revoked' });
}

interface CaddieOpts {
  name?: string;
  ratingAvg?: number;
  ratingCount?: number;
  status?: 'active' | 'inactive' | 'suspended';
  userId?: string;
}
async function newCaddie(opts: CaddieOpts = {}) {
  const userId = opts.userId ?? (await newUser()).userId;
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, ...opts, userId })
    .returning();
  return caddie!;
}

async function affiliate(
  caddieId: string,
  clubId: string,
  extra: Partial<typeof caddieAffiliations.$inferInsert> = {},
) {
  await db()
    .insert(caddieAffiliations)
    .values({ caddieId, clubId, status: 'approved', ...extra });
}

// Saturdays 7am–1pm New York, from Sat 6 Mar 2027.
async function saturdayWindow(caddieId: string, clubId: string, endLocal = '13:00') {
  await db()
    .insert(availabilities)
    .values({
      caddieId,
      clubId,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at(`2027-03-06T${endLocal}:00-05:00`),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
}

type BookingStatus = typeof bookings.$inferInsert.status;
async function book(
  caddieId: string,
  clubId: string,
  teeTime: Date,
  endsAt: Date,
  status: BookingStatus = 'confirmed',
  golferId?: string,
) {
  const gid = golferId ?? (await newGolfer()).id;
  await db().insert(bookings).values({ caddieId, clubId, golferId: gid, teeTime, endsAt, status });
}

/** A club, an active-member golfer, and a fully bookable caddie. Tee time: Sat 13 Mar 2027 8:00 NY. */
async function scenario(opts: ClubOpts = {}) {
  const club = await newClub(opts);
  const golfer = await newGolfer();
  await member(golfer.id, club.id);
  const caddie = await newCaddie();
  await affiliate(caddie.id, club.id, {
    suggestedRateCents: 12_000,
    loopsCompleted: 42,
    level: 'A',
  });
  await saturdayWindow(caddie.id, club.id);
  return { club, golfer, caddie, teeTime: at('2027-03-13T08:00:00-05:00') };
}

const search = (token: string | null, clubId: string, query: string) => {
  const r = request(app).get(`/clubs/${clubId}/caddies/available?${query}`);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};
const ids = async (clubId: string, teeTime: Date, golferId?: string) =>
  (await findAvailableCaddies(db(), { clubId, teeTime, golferId })).map((c) => c.id);

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('GET /clubs/:id/caddies/available', () => {
  it('returns card fields for an available caddie', async () => {
    const { club, golfer, caddie } = await scenario();
    const res = await search(golfer.token, club.id, 'tee_time=2027-03-13T08:00:00-05:00');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      teeTime: '2027-03-13T13:00:00.000Z',
      roundEndsAt: '2027-03-13T17:30:00.000Z',
      items: [
        {
          id: caddie.id,
          name: 'Bagger Vance',
          photoUrl: null,
          yearsExperience: 7,
          level: 'A',
          ratingAvg: 0,
          ratingCount: 0,
          age: null,
          handicap: null,
          trainedAt: null,
          loopsAtClub: 42,
          suggestedRateCents: 12_000,
          favorite: false,
          loopedWithYou: false,
        },
      ],
      page: { limit: 20, offset: 0, nextOffset: null },
    });
  });

  it('401 without a token; 403 for a caller without a golfer profile', async () => {
    const { club } = await scenario();
    const q = 'tee_time=2027-03-13T08:00:00-05:00';
    expect((await search(null, club.id, q)).status).toBe(401);
    const { token } = await newUser();
    expect((await search(token, club.id, q)).status).toBe(403);
  });

  it.each(['pending', 'revoked', null] as const)(
    '403 membership_required for a %s membership',
    async (status) => {
      const { club } = await scenario();
      const outsider = await newGolfer();
      if (status) {
        await db()
          .insert(clubMemberships)
          .values({ golferId: outsider.id, clubId: club.id, status });
      }
      const res = await search(outsider.token, club.id, 'tee_time=2027-03-13T08:00:00-05:00');
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'membership_required',
        details: { clubId: club.id, status },
      });
    },
  );

  it('403 for a member of a different club', async () => {
    const { club } = await scenario();
    const other = await scenario();
    const res = await search(other.golfer.token, club.id, 'tee_time=2027-03-13T08:00:00-05:00');
    expect(res.status).toBe(403);
  });

  it('404 club_not_found; 400 for a bad id or tee_time; 422 tee_time_in_past', async () => {
    const { golfer, club } = await scenario();
    const q = 'tee_time=2027-03-13T08:00:00-05:00';
    const missing = await search(golfer.token, randomUUID(), q);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('club_not_found');
    expect((await search(golfer.token, 'nope', q)).status).toBe(400);
    expect((await search(golfer.token, club.id, '')).status).toBe(400);
    // A bare local time is ambiguous: an offset is required.
    expect((await search(golfer.token, club.id, 'tee_time=2027-03-13T08:00:00')).status).toBe(400);
    const past = await search(golfer.token, club.id, 'tee_time=2020-01-01T08:00:00Z');
    expect(past.status).toBe(422);
    expect(past.body.error.code).toBe('tee_time_in_past');
  });

  it('paginates with limit / offset', async () => {
    const { club, golfer } = await scenario();
    for (let i = 0; i < 2; i++) {
      const c = await newCaddie({ name: `Extra ${i}` });
      await affiliate(c.id, club.id);
      await saturdayWindow(c.id, club.id);
    }
    const q = 'tee_time=2027-03-13T08:00:00-05:00';
    const first = await search(golfer.token, club.id, `${q}&limit=2`);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.page).toEqual({ limit: 2, offset: 0, nextOffset: 2 });
    const second = await search(golfer.token, club.id, `${q}&limit=2&offset=2`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.page.nextOffset).toBeNull();
    const all = [...first.body.items, ...second.body.items].map((c: { id: string }) => c.id);
    expect(new Set(all).size).toBe(3);
  });
});

describe('rule 1: approved affiliation and active caddie', () => {
  it.each(['pending', 'removed'] as const)('excludes a %s affiliation', async (status) => {
    const { club, caddie, teeTime } = await scenario();
    await db()
      .update(caddieAffiliations)
      .set({ status })
      .where(eq(caddieAffiliations.clubId, club.id));
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('excludes a caddie only affiliated with another club', async () => {
    const { club, teeTime } = await scenario();
    const elsewhere = await newClub();
    const c = await newCaddie();
    await affiliate(c.id, elsewhere.id);
    await saturdayWindow(c.id, club.id); // stale window at this club
    expect(await ids(club.id, teeTime)).not.toContain(c.id);
  });

  it.each(['inactive', 'suspended'] as const)('excludes an %s caddie', async (status) => {
    const { club, teeTime } = await scenario();
    const c = await newCaddie({ status });
    await affiliate(c.id, club.id);
    await saturdayWindow(c.id, club.id);
    expect(await ids(club.id, teeTime)).not.toContain(c.id);
  });
});

describe('rule 2: availability covers the whole round', () => {
  it('excludes a caddie with no window', async () => {
    const { club, teeTime } = await scenario();
    const c = await newCaddie();
    await affiliate(c.id, club.id);
    expect(await ids(club.id, teeTime)).not.toContain(c.id);
  });

  it('excludes a window that ends before the round does (8:00 + 270 min = 12:30)', async () => {
    const { club, teeTime } = await scenario();
    const c = await newCaddie();
    await affiliate(c.id, club.id);
    await saturdayWindow(c.id, club.id, '12:00');
    expect(await ids(club.id, teeTime)).not.toContain(c.id);
    // …but the same window covers an earlier tee time.
    expect(await ids(club.id, at('2027-03-13T07:30:00-05:00'))).toContain(c.id);
  });

  it('uses the club’s default_round_minutes', async () => {
    const { club, caddie, teeTime } = await scenario({ defaultRoundMinutes: 360 }); // to 14:00
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('ignores windows at other clubs', async () => {
    const { club, teeTime } = await scenario();
    const other = await newClub();
    const c = await newCaddie();
    await affiliate(c.id, club.id);
    await affiliate(c.id, other.id);
    await saturdayWindow(c.id, other.id);
    expect(await ids(club.id, teeTime)).not.toContain(c.id);
  });
});

describe('rule 3: no overlapping booking at any club, plus travel buffer', () => {
  it.each(['requested', 'confirmed', 'checked_in'] as const)(
    'excludes a caddie with an overlapping %s booking at another club',
    async (status) => {
      const { club, caddie, teeTime } = await scenario();
      const other = await newClub();
      await book(caddie.id, other.id, plus(teeTime, 60), plus(teeTime, 360), status);
      expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
    },
  );

  it.each(['declined', 'cancelled', 'completed', 'no_show'] as const)(
    'a %s booking does not block',
    async (status) => {
      const { club, caddie, teeTime } = await scenario();
      await book(caddie.id, club.id, teeTime, plus(teeTime, 300), status);
      expect(await ids(club.id, teeTime)).toContain(caddie.id);
    },
  );

  it('an earlier booking blocks until its ends_at (which already includes its buffer)', async () => {
    const { club, caddie, teeTime } = await scenario();
    const other = await newClub();
    const early = at('2027-03-13T03:00:00-05:00');
    await book(caddie.id, other.id, early, plus(teeTime, 1)); // ends 8:01
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('an earlier booking ending exactly at the tee time does not block', async () => {
    const { club, caddie, teeTime } = await scenario();
    const other = await newClub();
    await book(caddie.id, other.id, at('2027-03-13T03:00:00-05:00'), teeTime);
    expect(await ids(club.id, teeTime)).toContain(caddie.id);
  });

  it(`a later booking must start at least round + ${TRAVEL_BUFFER_MINUTES} min after the tee time`, async () => {
    const { club, caddie, teeTime } = await scenario();
    const other = await newClub();
    // The default buffer is a pending product decision; changing it should be deliberate.
    expect(TRAVEL_BUFFER_MINUTES).toBe(90);
    const holdEnd = holdEndsAt(teeTime, 270);
    expect(holdEnd).toEqual(at('2027-03-13T14:00:00-05:00')); // 8:00 + 4h30 round + 90 min

    await book(caddie.id, other.id, holdEnd, plus(holdEnd, 300));
    expect(await ids(club.id, teeTime)).toContain(caddie.id);

    const c2 = await newCaddie();
    await affiliate(c2.id, club.id);
    await saturdayWindow(c2.id, club.id);
    // Inside the buffer: after the round ends (12:30) but before 14:00.
    const inBuffer = at('2027-03-13T13:59:00-05:00');
    await book(c2.id, other.id, inBuffer, plus(inBuffer, 300));
    expect(await ids(club.id, teeTime)).not.toContain(c2.id);
  });

  it('matches the exclusion constraint: search excludes exactly what an insert would reject', async () => {
    const { club, caddie, teeTime } = await scenario();
    const other = await newClub();
    await book(caddie.id, other.id, plus(holdEndsAt(teeTime, 270), -1), plus(teeTime, 600));
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
    await expect(
      book(caddie.id, club.id, teeTime, holdEndsAt(teeTime, 270), 'requested'),
    ).rejects.toMatchObject({ cause: { constraint: 'bookings_no_caddie_overlap' } });
  });
});

describe('rule 4: daily loop cap in the club’s timezone', () => {
  it('excludes a caddie at the cap; no cap means no limit', async () => {
    const { club, caddie, teeTime } = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    // A dawn loop that day at this club (ends before the tee time).
    await book(
      caddie.id,
      club.id,
      at('2027-03-13T05:00:00-05:00'),
      at('2027-03-13T07:00:00-05:00'),
    );
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);

    await db().update(clubs).set({ maxLoopsPerCaddiePerDay: 2 }).where(eq(clubs.id, club.id));
    expect(await ids(club.id, teeTime)).toContain(caddie.id);
    await db().update(clubs).set({ maxLoopsPerCaddiePerDay: null }).where(eq(clubs.id, club.id));
    expect(await ids(club.id, teeTime)).toContain(caddie.id);
  });

  it('counts completed loops; ignores cancelled ones and loops at other clubs', async () => {
    const { club, caddie, teeTime } = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    const other = await newClub();
    const dawn = at('2027-03-13T05:00:00-05:00');
    await book(caddie.id, club.id, dawn, plus(dawn, 60), 'cancelled');
    await book(caddie.id, other.id, plus(dawn, 60), plus(dawn, 120), 'confirmed');
    expect(await ids(club.id, teeTime)).toContain(caddie.id);
    await book(caddie.id, club.id, plus(dawn, -120), plus(dawn, -60), 'completed');
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('uses the club’s local day, not the UTC day', async () => {
    // Club in Los Angeles; tee time Sat 13 Mar 8:00 PST (16:00Z).
    const club = await newClub({ timezone: 'America/Los_Angeles', maxLoopsPerCaddiePerDay: 1 });
    const caddie = await newCaddie();
    await affiliate(caddie.id, club.id);
    await db()
      .insert(availabilities)
      .values({
        caddieId: caddie.id,
        clubId: club.id,
        startAt: at('2027-03-06T07:00:00-08:00'),
        endAt: at('2027-03-06T13:00:00-08:00'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
      });
    const teeTime = at('2027-03-13T08:00:00-08:00');

    // Fri 12 Mar 22:00 PST = Sat 13 Mar 06:00Z: same UTC day, previous local day.
    await book(
      caddie.id,
      club.id,
      at('2027-03-12T22:00:00-08:00'),
      at('2027-03-12T23:59:00-08:00'),
    );
    expect(await ids(club.id, teeTime)).toContain(caddie.id);

    // Sat 13 Mar 22:00 PST = Sun 14 Mar 06:00Z: next UTC day, same local day.
    await book(
      caddie.id,
      club.id,
      at('2027-03-13T22:00:00-08:00'),
      at('2027-03-13T23:30:00-08:00'),
    );
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('a loop at local midnight belongs to the day it starts', async () => {
    const { club, caddie, teeTime } = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    // Sun 14 Mar 00:00 NY: the next day, so it doesn't count for Saturday.
    await book(
      caddie.id,
      club.id,
      at('2027-03-14T00:00:00-05:00'),
      at('2027-03-14T01:00:00-05:00'),
    );
    expect(await ids(club.id, teeTime)).toContain(caddie.id);
    // Sat 13 Mar 00:00 NY: counts.
    await book(
      caddie.id,
      club.id,
      at('2027-03-13T00:00:00-05:00'),
      at('2027-03-13T01:00:00-05:00'),
    );
    expect(await ids(club.id, teeTime)).not.toContain(caddie.id);
  });

  it('localDayBounds handles DST change days', () => {
    // Spring forward (14 Mar 2027 in New York): a 23-hour day.
    const spring = localDayBounds(at('2027-03-14T12:00:00-04:00'), 'America/New_York');
    expect(spring.start.toISOString()).toBe('2027-03-14T05:00:00.000Z');
    expect(spring.end.toISOString()).toBe('2027-03-15T04:00:00.000Z');
    // Fall back (7 Nov 2027): a 25-hour day.
    const fall = localDayBounds(at('2027-11-07T12:00:00-05:00'), 'America/New_York');
    expect(fall.start.toISOString()).toBe('2027-11-07T04:00:00.000Z');
    expect(fall.end.toISOString()).toBe('2027-11-08T05:00:00.000Z');
    // Just before local midnight stays on its own day.
    const late = localDayBounds(at('2027-03-13T23:59:59-08:00'), 'America/Los_Angeles');
    expect(late.start.toISOString()).toBe('2027-03-13T08:00:00.000Z');
  });
});

describe('sort order', () => {
  it('favorites, then looped with this golfer, then rating (avg, count), then name', async () => {
    const { club, golfer, caddie: plain, teeTime } = await scenario();
    await db()
      .update(caddies)
      .set({ ratingAvg: 3, ratingCount: 5 })
      .where(eq(caddies.id, plain.id));
    const mk = async (name: string, ratingAvg: number, ratingCount: number) => {
      const c = await newCaddie({ name, ratingAvg, ratingCount });
      await affiliate(c.id, club.id);
      await saturdayWindow(c.id, club.id);
      return c;
    };
    const fav = await mk('Fav Low', 2, 1);
    const looped = await mk('Looped Low', 1, 1);
    const star = await mk('Star', 5, 10);
    const starFewer = await mk('Ace Fewer', 5, 3);
    const tieB = await mk('Bea', 4, 4);
    const tieA = await mk('Abe', 4, 4);

    await db().insert(golferFavoriteCaddies).values({ golferId: golfer.id, caddieId: fav.id });
    const past = at('2026-06-01T08:00:00-04:00');
    await book(looped.id, club.id, past, plus(past, 300), 'completed', golfer.id);
    // A cancelled booking doesn't count as having looped together.
    await book(star.id, club.id, plus(past, 1440), plus(past, 1740), 'cancelled', golfer.id);

    const res = await findAvailableCaddies(db(), { clubId: club.id, teeTime, golferId: golfer.id });
    expect(res.map((c) => c.name)).toEqual([
      'Fav Low',
      'Looped Low',
      'Star',
      'Ace Fewer',
      'Abe',
      'Bea',
      'Bagger Vance',
    ]);
    expect(res.map((c) => c.id)).toEqual([
      fav.id,
      looped.id,
      star.id,
      starFewer.id,
      tieA.id,
      tieB.id,
      plain.id,
    ]);
    expect(res[0]).toMatchObject({ favorite: true, loopedWithYou: false });
    expect(res[1]).toMatchObject({ favorite: false, loopedWithYou: true });
    expect(res[2]).toMatchObject({ favorite: false, loopedWithYou: false });
  });

  it('another golfer’s favorites don’t affect the order', async () => {
    const { club, golfer, caddie, teeTime } = await scenario();
    const top = await newCaddie({ name: 'Top', ratingAvg: 5 });
    await affiliate(top.id, club.id);
    await saturdayWindow(top.id, club.id);
    const someoneElse = await newGolfer();
    await db()
      .insert(golferFavoriteCaddies)
      .values({ golferId: someoneElse.id, caddieId: caddie.id });
    expect(await ids(club.id, teeTime, golfer.id)).toEqual([top.id, caddie.id]);
  });

  it('hides the golfer’s own caddie profile', async () => {
    const { club, teeTime } = await scenario();
    const golfer = await newGolfer();
    await member(golfer.id, club.id);
    const self = await newCaddie({ userId: golfer.userId });
    await affiliate(self.id, club.id);
    await saturdayWindow(self.id, club.id);
    expect(await ids(club.id, teeTime, golfer.id)).not.toContain(self.id);
    expect(await ids(club.id, teeTime)).toContain(self.id);
  });
});

describe('checkCaddieAvailability (for BE-17)', () => {
  it('reports the first failing rule', async () => {
    const { club, caddie, teeTime } = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    const check = () => checkCaddieAvailability(db(), caddie.id, club.id, teeTime);
    expect(await check()).toEqual({ available: true });

    await book(
      caddie.id,
      club.id,
      at('2027-03-13T05:00:00-05:00'),
      at('2027-03-13T07:00:00-05:00'),
    );
    expect(await check()).toEqual({ available: false, reason: 'daily_loop_cap' });

    const other = await newClub();
    await book(caddie.id, other.id, plus(teeTime, 60), plus(teeTime, 120));
    expect(await check()).toEqual({ available: false, reason: 'already_booked' });

    expect(
      await checkCaddieAvailability(db(), caddie.id, club.id, at('2027-03-14T08:00:00-04:00')),
    ).toEqual({ available: false, reason: 'not_available' }); // a Sunday

    await db().update(caddies).set({ status: 'suspended' }).where(eq(caddies.id, caddie.id));
    expect(await check()).toEqual({ available: false, reason: 'caddie_inactive' });

    await db()
      .update(caddieAffiliations)
      .set({ status: 'removed' })
      .where(eq(caddieAffiliations.clubId, club.id));
    expect(await check()).toEqual({ available: false, reason: 'not_on_roster' });
    expect(await checkCaddieAvailability(db(), randomUUID(), club.id, teeTime)).toEqual({
      available: false,
      reason: 'not_on_roster',
    });
  });
});
