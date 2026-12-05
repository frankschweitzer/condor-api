import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  availabilities,
  bookings,
  bookingStatus,
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  golfers,
  users,
} from '../src/db/schema/index.js';
import { reassignTransition } from '../src/services/booking-transitions.js';
import { clubDayBounds } from '../src/services/club-bookings.js';
import { checkCaddieAvailability, holdEndsAt } from '../src/services/search.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};

const db = () => testDb.db;
const MIN = 60_000;
const at = (iso: string) => new Date(iso);
const minutesFromNow = (m: number) => new Date(Date.now() + m * MIN);
type Status = (typeof bookingStatus.enumValues)[number];

async function newUser() {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await db()
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com` })
    .returning();
  return { token, userId: user!.id };
}

async function newClub(extra: Partial<typeof clubs.$inferInsert> = {}) {
  const { token, userId } = await newUser();
  const [club] = await db()
    .insert(clubs)
    .values({
      userId,
      name: 'Pine Valley',
      address: '1 Main St',
      zipcode: '08021',
      timezone: 'America/New_York',
      ...extra,
    })
    .returning();
  return { ...club!, token };
}

async function newGolfer(user?: { token: string; userId: string }) {
  const u = user ?? (await newUser());
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: u.userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  return { token: u.token, id: golfer!.id, userId: u.userId };
}

async function newCaddie(user?: { token: string; userId: string }) {
  const u = user ?? (await newUser());
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, userId: u.userId })
    .returning();
  return { token: u.token, id: caddie!.id, userId: u.userId };
}

const TEE = '2027-03-13T08:00:00-05:00'; // a Saturday

/** Approved at the club, Saturdays 7am–1pm NY. */
async function rosterCaddie(
  clubId: string,
  rate: number | null = null,
  user?: { token: string; userId: string },
) {
  const caddie = await newCaddie(user);
  await db()
    .insert(caddieAffiliations)
    .values({ caddieId: caddie.id, clubId, status: 'approved', suggestedRateCents: rate });
  await db()
    .insert(availabilities)
    .values({
      caddieId: caddie.id,
      clubId,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at('2027-03-06T13:00:00-05:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
  return caddie;
}

/** A club, a member golfer, the booked caddie (rate $70) and a spare one (rate $90). */
async function scenario(clubExtra: Partial<typeof clubs.$inferInsert> = {}) {
  const club = await newClub(clubExtra);
  const golfer = await newGolfer();
  await db()
    .insert(clubMemberships)
    .values({ golferId: golfer.id, clubId: club.id, status: 'active' });
  const caddie = await rosterCaddie(club.id, 7000);
  const spare = await rosterCaddie(club.id, 9000);
  return { club, golfer, caddie, spare };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function bookingIn(
  s: Scenario,
  status: Status,
  extra: Partial<typeof bookings.$inferInsert> = {},
) {
  const [b] = await db()
    .insert(bookings)
    .values({
      clubId: s.club.id,
      golferId: s.golfer.id,
      caddieId: s.caddie.id,
      teeTime: at(TEE),
      endsAt: at('2027-03-13T14:00:00-05:00'),
      status,
      suggestedRateCents: 7000,
      expiresAt: minutesFromNow(60),
      ...extra,
    })
    .returning();
  return b!;
}

const reassign = (token: string, id: string, caddieId: string) =>
  request(app).post(`/bookings/${id}/reassign`).auth(token, { type: 'bearer' }).send({ caddieId });
const tee = (token: string, query: Record<string, string>) =>
  request(app).get('/clubs/me/bookings').query(query).auth(token, { type: 'bearer' });
const row = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('club day bounds', () => {
  it('a normal day is midnight to midnight in the club’s timezone', () => {
    expect(clubDayBounds('2027-03-13', 'America/New_York')).toEqual({
      start: at('2027-03-13T05:00:00Z'),
      end: at('2027-03-14T05:00:00Z'),
    });
  });

  it('DST change days are 23h / 25h', () => {
    expect(clubDayBounds('2027-03-14', 'America/New_York')).toEqual({
      start: at('2027-03-14T05:00:00Z'),
      end: at('2027-03-15T04:00:00Z'),
    });
    expect(clubDayBounds('2027-11-07', 'America/New_York')).toEqual({
      start: at('2027-11-07T04:00:00Z'),
      end: at('2027-11-08T05:00:00Z'),
    });
  });
});

describe('GET /clubs/me/bookings?date=', () => {
  it('lists only the club’s bookings teed off that local day, earliest first, with golfer and caddie', async () => {
    const s = await scenario();
    const other = await scenario();
    const late = await bookingIn(s, 'confirmed', {
      teeTime: at('2027-03-13T23:30:00-05:00'),
      endsAt: at('2027-03-14T05:00:00-05:00'),
    });
    const early = await bookingIn(s, 'requested', {
      teeTime: at('2027-03-13T00:30:00-05:00'),
      endsAt: at('2027-03-13T06:00:00-05:00'),
    });
    const cancelled = await bookingIn(s, 'cancelled');
    // Just outside the local day on each side (inside it in UTC).
    await bookingIn(s, 'confirmed', {
      teeTime: at('2027-03-12T23:30:00-05:00'),
      endsAt: at('2027-03-13T00:15:00-05:00'),
    });
    await bookingIn(s, 'confirmed', {
      teeTime: at('2027-03-14T00:10:00-05:00'),
      endsAt: at('2027-03-14T06:00:00-05:00'),
      caddieId: s.spare.id,
    });
    await bookingIn(other, 'confirmed'); // another club, same day

    const res = await tee(s.club.token, { date: '2027-03-13' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      date: '2027-03-13',
      timezone: 'America/New_York',
      start: '2027-03-13T05:00:00.000Z',
      end: '2027-03-14T05:00:00.000Z',
    });
    expect(res.body.items.map((b: { id: string }) => b.id)).toEqual([
      early.id,
      cancelled.id,
      late.id,
    ]);
    expect(res.body.items[0]).toMatchObject({
      golfer: { id: s.golfer.id, name: 'Gil Golfer' },
      caddie: { id: s.caddie.id, name: 'Bagger Vance' },
      club: { id: s.club.id },
    });

    const confirmed = await tee(s.club.token, { date: '2027-03-13', status: 'confirmed' });
    expect(confirmed.body.items.map((b: { id: string }) => b.id)).toEqual([late.id]);

    const empty = await tee(other.club.token, { date: '2027-03-14' });
    expect(empty.body.items).toEqual([]);
  });

  it('400 for a missing or malformed date, 403 for anyone but a club', async () => {
    const s = await scenario();
    expect((await tee(s.club.token, {})).status).toBe(400);
    expect((await tee(s.club.token, { date: '13/03/2027' })).status).toBe(400);
    expect((await tee(s.club.token, { date: '2027-02-30' })).status).toBe(400);
    expect((await tee(s.golfer.token, { date: '2027-03-13' })).status).toBe(403);
    expect((await tee(s.caddie.token, { date: '2027-03-13' })).status).toBe(403);
    expect(
      (await request(app).get('/clubs/me/bookings').query({ date: '2027-03-13' })).status,
    ).toBe(401);
  });

  it('does not disturb GET /clubs/me and GET /clubs/:id', async () => {
    const s = await scenario();
    const me = await request(app).get('/clubs/me').auth(s.club.token, { type: 'bearer' });
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(s.club.id);
    const pub = await request(app)
      .get(`/clubs/${s.club.id}`)
      .auth(s.golfer.token, { type: 'bearer' });
    expect(pub.status).toBe(200);
  });
});

describe('POST /bookings/:id/reassign', () => {
  it('rule: club only, from requested or confirmed, back to requested', () => {
    expect(reassignTransition).toEqual({
      actor: 'club',
      from: ['requested', 'confirmed'],
      to: 'requested',
    });
  });

  it.each(['confirmed', 'requested'] as const)(
    'from %s: moves to the new caddie, back to requested, new rate, ends_at and expiry',
    async (status) => {
      const s = await scenario({ defaultRoundMinutes: 240 });
      const b = await bookingIn(s, status, { expiresAt: minutesFromNow(-5) });
      const before = Date.now();

      const res = await reassign(s.club.token, b.id, s.spare.id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: b.id,
        status: 'requested',
        caddieId: s.spare.id,
        caddie: { id: s.spare.id },
        suggestedRateCents: 9000,
        endsAt: holdEndsAt(at(TEE), 240).toISOString(),
      });
      const expires = new Date(res.body.expiresAt).getTime();
      expect(expires).toBeGreaterThanOrEqual(before + 120 * MIN - 1000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 120 * MIN + 1000);

      // The new caddie accepts through BE-18; the old one no longer can.
      const old = await request(app)
        .post(`/bookings/${b.id}/accept`)
        .auth(s.caddie.token, { type: 'bearer' });
      expect(old.status).toBe(404);
      const accept = await request(app)
        .post(`/bookings/${b.id}/accept`)
        .auth(s.spare.token, { type: 'bearer' });
      expect(accept.status).toBe(200);
      expect(accept.body.status).toBe('confirmed');

      // The previous caddie is free again for that slot.
      expect(await checkCaddieAvailability(db(), s.caddie.id, s.club.id, at(TEE))).toEqual({
        available: true,
      });
    },
  );

  it('a retried reassign to the same caddie is a no-op 200', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');
    expect((await reassign(s.club.token, b.id, s.spare.id)).status).toBe(200);
    const first = await row(b.id);
    const again = await reassign(s.club.token, b.id, s.spare.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: 'requested', caddieId: s.spare.id });
    expect((await row(b.id)).expiresAt).toEqual(first.expiresAt);
  });

  it('409 caddie_already_assigned: a confirmed booking to its own caddie', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');
    const res = await reassign(s.club.token, b.id, s.caddie.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('caddie_already_assigned');
  });

  it('only the booking’s own club: 404 for another club, 403 for golfer or caddie, 400 bad input', async () => {
    const s = await scenario();
    const other = await scenario();
    const b = await bookingIn(s, 'confirmed');

    const foreign = await reassign(other.club.token, b.id, other.spare.id);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('booking_not_found');
    expect((await reassign(s.golfer.token, b.id, s.spare.id)).status).toBe(403);
    expect((await reassign(s.caddie.token, b.id, s.spare.id)).status).toBe(403);
    expect((await reassign(s.club.token, randomUUID(), s.spare.id)).status).toBe(404);
    expect((await reassign(s.club.token, 'nope', s.spare.id)).status).toBe(400);
    expect((await reassign(s.club.token, b.id, 'nope')).status).toBe(400);
    const extra = await request(app)
      .post(`/bookings/${b.id}/reassign`)
      .auth(s.club.token, { type: 'bearer' })
      .send({ caddieId: s.spare.id, status: 'confirmed' });
    expect(extra.status).toBe(400);

    // Another club's own caddie is not on this club's roster.
    const notRoster = await reassign(s.club.token, b.id, other.spare.id);
    expect(notRoster.status).toBe(422);
    expect(notRoster.body.error).toMatchObject({
      code: 'caddie_not_on_roster',
      details: { reason: 'not_on_roster' },
    });

    expect(await row(b.id)).toMatchObject({ caddieId: s.caddie.id, status: 'confirmed' });
  });

  it.each(['declined', 'cancelled', 'checked_in', 'completed', 'no_show'] as const)(
    '409 invalid_transition from %s',
    async (status) => {
      const s = await scenario();
      const b = await bookingIn(s, status);
      const res = await reassign(s.club.token, b.id, s.spare.id);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'invalid_transition',
        details: { action: 'reassign', status },
      });
    },
  );

  it('409 tee_time_passed at or after the tee time', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed', {
      teeTime: minutesFromNow(-10),
      endsAt: minutesFromNow(300),
    });
    const res = await reassign(s.club.token, b.id, s.spare.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('tee_time_passed');
  });

  it('422 cannot_book_self: the golfer’s own caddie profile', async () => {
    const s = await scenario();
    const self = await rosterCaddie(s.club.id, null, {
      token: s.golfer.token,
      userId: s.golfer.userId,
    });
    const b = await bookingIn(s, 'confirmed');
    const res = await reassign(s.club.token, b.id, self.id);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('cannot_book_self');
  });

  it('409 caddie_inactive', async () => {
    const s = await scenario();
    await db().update(caddies).set({ status: 'inactive' }).where(eq(caddies.id, s.spare.id));
    const b = await bookingIn(s, 'confirmed');
    const res = await reassign(s.club.token, b.id, s.spare.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'caddie_inactive',
      details: { reason: 'caddie_inactive' },
    });
  });

  it('409 caddie_not_available: windows don’t cover the round', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed', {
      teeTime: at('2027-03-13T10:00:00-05:00'), // round ends 14:30, window ends 13:00
      endsAt: at('2027-03-13T16:00:00-05:00'),
    });
    const res = await reassign(s.club.token, b.id, s.spare.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'caddie_not_available',
      details: { reason: 'not_available' },
    });
  });

  it('409 caddie_unavailable: the new caddie is already held then', async () => {
    const s = await scenario();
    const rival = await newGolfer();
    await bookingIn(s, 'confirmed', {
      golferId: rival.id,
      caddieId: s.spare.id,
      teeTime: at('2027-03-13T09:00:00-05:00'),
      endsAt: at('2027-03-13T15:00:00-05:00'),
    });
    const b = await bookingIn(s, 'confirmed');
    const res = await reassign(s.club.token, b.id, s.spare.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'caddie_unavailable',
      details: { reason: 'already_booked' },
    });
    expect(await row(b.id)).toMatchObject({ caddieId: s.caddie.id, status: 'confirmed' });
  });

  it('409 caddie_daily_loop_cap at the club', async () => {
    const s = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    await bookingIn(s, 'completed', {
      caddieId: s.spare.id,
      teeTime: at('2027-03-13T00:30:00-05:00'),
      endsAt: at('2027-03-13T02:00:00-05:00'),
    });
    const b = await bookingIn(s, 'confirmed');
    const res = await reassign(s.club.token, b.id, s.spare.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'caddie_daily_loop_cap',
      details: { reason: 'daily_loop_cap' },
    });
  });

  it('the availability check can ignore the booking being reassigned', async () => {
    const s = await scenario({ maxLoopsPerCaddiePerDay: 1 });
    const b = await bookingIn(s, 'confirmed');
    expect(await checkCaddieAvailability(db(), s.caddie.id, s.club.id, at(TEE))).toEqual({
      available: false,
      reason: 'already_booked',
    });
    expect(
      await checkCaddieAvailability(db(), s.caddie.id, s.club.id, at(TEE), {
        excludeBookingId: b.id,
      }),
    ).toEqual({ available: true });
  });

  it('the exclusion constraint is the final guard: a hold committed after the check wins', async () => {
    const s = await scenario();
    const rival = await newGolfer();
    const b = await bookingIn(s, 'confirmed');
    // A rival booking of the spare caddie is inserted but not committed: the
    // reassign's pre-check can't see it, its UPDATE waits on the constraint,
    // and gets 23P01 once the rival commits.
    const client = await testDb.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO bookings (club_id, golfer_id, caddie_id, tee_time, ends_at, status)
         VALUES ($1, $2, $3, $4, $5, 'confirmed')`,
        [
          s.club.id,
          rival.id,
          s.spare.id,
          at('2027-03-13T09:00:00-05:00'),
          at('2027-03-13T15:00:00-05:00'),
        ],
      );
      let settled = false;
      const pending = reassign(s.club.token, b.id, s.spare.id).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await client.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('caddie_unavailable');
    } finally {
      client.release();
    }
    expect(await row(b.id)).toMatchObject({ caddieId: s.caddie.id, status: 'confirmed' });
  });

  it('a reassign racing the golfer’s cancel: never both', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');
    const [r, c] = await Promise.all([
      reassign(s.club.token, b.id, s.spare.id),
      request(app).post(`/bookings/${b.id}/cancel`).auth(s.golfer.token, { type: 'bearer' }),
    ]);
    const final = await row(b.id);
    expect(final.status).toBe('cancelled'); // cancel works from requested too
    expect(c.status).toBe(200);
    expect([200, 409]).toContain(r.status);
  });
});
