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
  golfers,
  users,
} from '../src/db/schema/index.js';
import { createBookingRequest } from '../src/services/bookings.js';
import { holdEndsAt, TRAVEL_BUFFER_MINUTES } from '../src/services/search.js';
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

async function newClub(opts: Partial<typeof clubs.$inferInsert> = {}) {
  const { token, userId } = await newUser();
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
  return { ...club!, token };
}

async function newGolfer(userId?: string, token = '') {
  const user = userId ? { token, userId } : await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: user.userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  return { token: user.token, id: golfer!.id, userId: user.userId };
}

async function member(
  golferId: string,
  clubId: string,
  status: 'active' | 'pending' | 'revoked' = 'active',
) {
  await db().insert(clubMemberships).values({ golferId, clubId, status });
}

async function newCaddie(opts: Partial<typeof caddies.$inferInsert> = {}) {
  const user = opts.userId ? { token: '', userId: opts.userId } : await newUser();
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, ...opts, userId: user.userId })
    .returning();
  return { ...caddie!, token: user.token };
}

// Saturdays 7am–1pm New York, from Sat 6 Mar 2027.
async function saturdayWindow(caddieId: string, clubId: string) {
  await db()
    .insert(availabilities)
    .values({
      caddieId,
      clubId,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at('2027-03-06T13:00:00-05:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
}

const TEE = '2027-03-13T08:00:00-05:00';

/** A club, an active-member golfer, and a bookable caddie at $120. Tee: Sat 13 Mar 2027 8:00 NY. */
async function scenario(clubOpts: Partial<typeof clubs.$inferInsert> = {}) {
  const club = await newClub(clubOpts);
  const golfer = await newGolfer();
  await member(golfer.id, club.id);
  const caddie = await newCaddie();
  await db().insert(caddieAffiliations).values({
    caddieId: caddie.id,
    clubId: club.id,
    status: 'approved',
    suggestedRateCents: 12_000,
  });
  await saturdayWindow(caddie.id, club.id);
  return { club, golfer, caddie, teeTime: at(TEE) };
}

async function activeGolferAt(clubId: string) {
  const golfer = await newGolfer();
  await member(golfer.id, clubId);
  return golfer;
}

const post = (token: string | null, body: object) => {
  const r = request(app).post('/bookings').send(body);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};
const get = (token: string, path: string) => request(app).get(path).auth(token, { type: 'bearer' });
const body = (s: { club: { id: string }; caddie: { id: string } }, extra: object = {}) => ({
  clubId: s.club.id,
  caddieId: s.caddie.id,
  teeTime: TEE,
  ...extra,
});

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /bookings', () => {
  it('201: a requested booking with hold, rate snapshot and expiry', async () => {
    const s = await scenario({ defaultRoundMinutes: 270, caddieResponseWindowMinutes: 45 });
    const before = Date.now();
    const res = await post(s.golfer.token, body(s, { players: 3, notes: 'Walking, 18' }));
    const after = Date.now();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      clubId: s.club.id,
      golferId: s.golfer.id,
      caddieId: s.caddie.id,
      status: 'requested',
      teeTime: '2027-03-13T13:00:00.000Z',
      // 8:00 + 270 min round + 90 min travel buffer = 14:00 NY.
      endsAt: '2027-03-13T19:00:00.000Z',
      players: 3,
      notes: 'Walking, 18',
      suggestedRateCents: 12_000,
    });
    expect(TRAVEL_BUFFER_MINUTES).toBe(90);
    expect(res.body.endsAt).toBe(holdEndsAt(s.teeTime, 270).toISOString());

    const expiresAt = new Date(res.body.expiresAt).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 45 * MIN);
    expect(expiresAt).toBeLessThanOrEqual(after + 45 * MIN);

    const [row] = await db().select().from(bookings).where(eq(bookings.id, res.body.id));
    expect(row).toMatchObject({ status: 'requested', suggestedRateCents: 12_000 });
  });

  it('expires_at = now + the club response window (service clock)', async () => {
    const s = await scenario({ caddieResponseWindowMinutes: 120 });
    const now = at('2027-03-01T12:00:00Z');
    const { booking, created } = await createBookingRequest(
      db(),
      s.golfer.id,
      { clubId: s.club.id, caddieId: s.caddie.id, teeTime: s.teeTime, players: 1, notes: null },
      now,
    );
    expect(created).toBe(true);
    expect(booking.expiresAt).toEqual(at('2027-03-01T14:00:00Z'));
    expect(booking.players).toBe(1);
  });

  it('snapshots the rate: later rate changes do not move the booking; no rate → null', async () => {
    const s = await scenario();
    const res = await post(s.golfer.token, body(s));
    expect(res.body.suggestedRateCents).toBe(12_000);
    await db()
      .update(caddieAffiliations)
      .set({ suggestedRateCents: 20_000 })
      .where(eq(caddieAffiliations.caddieId, s.caddie.id));
    const read = await get(s.golfer.token, `/bookings/${res.body.id}`);
    expect(read.body.suggestedRateCents).toBe(12_000);

    const noRate = await scenario();
    await db()
      .update(caddieAffiliations)
      .set({ suggestedRateCents: null })
      .where(eq(caddieAffiliations.caddieId, noRate.caddie.id));
    const res2 = await post(noRate.golfer.token, body(noRate));
    expect(res2.status).toBe(201);
    expect(res2.body.suggestedRateCents).toBeNull();
  });

  it('defaults players to 1 and notes to null', async () => {
    const s = await scenario();
    const res = await post(s.golfer.token, body(s));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ players: 1, notes: null });
  });

  it('two golfers racing for the same caddie and time: one 201, one 409', async () => {
    const s = await scenario();
    const rival = await activeGolferAt(s.club.id);
    const results = await Promise.all([post(s.golfer.token, body(s)), post(rival.token, body(s))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.error.code).toBe('caddie_unavailable');
    const rows = await db().select().from(bookings).where(eq(bookings.caddieId, s.caddie.id));
    expect(rows).toHaveLength(1);
  });

  it('many golfers racing (overlapping tee times): exactly one wins, all others 409', async () => {
    const s = await scenario({ teeIntervalMinutes: 4 });
    const rivals = await Promise.all(Array.from({ length: 8 }, () => activeGolferAt(s.club.id)));
    // Staggered within the hold, so every pair overlaps but none is identical.
    const results = await Promise.all(
      rivals.map((g, i) =>
        post(g.token, body(s, { teeTime: plus(s.teeTime, i * 4).toISOString() })),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((x) => x === 201)).toHaveLength(1);
    expect(statuses.filter((x) => x === 409)).toHaveLength(7);
    for (const r of results.filter((r) => r.status === 409)) {
      expect(r.body.error.code).toBe('caddie_unavailable');
    }
    const rows = await db().select().from(bookings).where(eq(bookings.caddieId, s.caddie.id));
    expect(rows).toHaveLength(1);
  });

  it('the exclusion constraint catches a rival the pre-check cannot see yet: 409', async () => {
    const s = await scenario();
    const rival = await activeGolferAt(s.club.id);
    // The rival's insert is in an open transaction: invisible to the pre-check,
    // but it holds the constraint, so our insert waits and then fails (23P01).
    const client = await testDb.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO bookings (club_id, golfer_id, caddie_id, tee_time, ends_at, status)
         VALUES ($1, $2, $3, $4, $5, 'requested')`,
        [s.club.id, rival.id, s.caddie.id, s.teeTime, holdEndsAt(s.teeTime, 270)],
      );
      let settled = false;
      const pending = post(s.golfer.token, body(s)).then((r) => {
        settled = true;
        return r;
      });
      // The request passes the check and blocks on the insert until we commit.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await client.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('caddie_unavailable');
    } finally {
      client.release();
    }
    const rows = await db().select().from(bookings).where(eq(bookings.caddieId, s.caddie.id));
    expect(rows.map((r) => r.golferId)).toEqual([rival.id]);
  });

  it('a retried identical request returns the same booking (200), also when concurrent', async () => {
    const s = await scenario();
    const first = await post(s.golfer.token, body(s));
    expect(first.status).toBe(201);
    const retry = await post(s.golfer.token, body(s));
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);

    const t = await scenario();
    const both = await Promise.all([post(t.golfer.token, body(t)), post(t.golfer.token, body(t))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0]!.body.id).toBe(both[1]!.body.id);

    // A different time from the same golfer is not a retry: the caddie is held.
    const other = await post(
      s.golfer.token,
      body(s, { teeTime: plus(s.teeTime, 30).toISOString() }),
    );
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('caddie_unavailable');
  });

  it('after a decline the slot can be requested again', async () => {
    const s = await scenario();
    const first = await post(s.golfer.token, body(s));
    await db().update(bookings).set({ status: 'declined' }).where(eq(bookings.id, first.body.id));
    const again = await post(s.golfer.token, body(s));
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(first.body.id);
  });

  describe('availability refusals (same rules as search)', () => {
    it('422 caddie_not_on_roster: pending, removed, other club, or unknown caddie', async () => {
      for (const status of ['pending', 'removed'] as const) {
        const s = await scenario();
        await db()
          .update(caddieAffiliations)
          .set({ status })
          .where(eq(caddieAffiliations.caddieId, s.caddie.id));
        const res = await post(s.golfer.token, body(s));
        expect(res.status).toBe(422);
        expect(res.body.error).toMatchObject({
          code: 'caddie_not_on_roster',
          details: { reason: 'not_on_roster' },
        });
      }
      const s = await scenario();
      const elsewhere = await scenario();
      const res = await post(s.golfer.token, body(s, { caddieId: elsewhere.caddie.id }));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('caddie_not_on_roster');
      const unknown = await post(s.golfer.token, body(s, { caddieId: randomUUID() }));
      expect(unknown.status).toBe(422);
      expect(unknown.body.error.code).toBe('caddie_not_on_roster');
    });

    it('409 caddie_inactive', async () => {
      for (const status of ['inactive', 'suspended'] as const) {
        const s = await scenario();
        await db().update(caddies).set({ status }).where(eq(caddies.id, s.caddie.id));
        const res = await post(s.golfer.token, body(s));
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({
          code: 'caddie_inactive',
          details: { reason: 'caddie_inactive' },
        });
      }
    });

    it('409 caddie_not_available: windows do not cover the round', async () => {
      const s = await scenario();
      // 10:00 + 270 min ends 14:30, past the 13:00 window end.
      const res = await post(s.golfer.token, body(s, { teeTime: '2027-03-13T10:00:00-05:00' }));
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'caddie_not_available',
        details: { reason: 'not_available' },
      });
      // A Sunday: no window at all.
      const sunday = await post(s.golfer.token, body(s, { teeTime: '2027-03-14T08:00:00-05:00' }));
      expect(sunday.body.error.code).toBe('caddie_not_available');
    });

    it('409 caddie_unavailable: overlapping booking at any club, travel buffer included', async () => {
      const s = await scenario({ maxLoopsPerCaddiePerDay: null });
      const otherClub = await newClub();
      const someone = await newGolfer();
      // A loop at another club ending (with buffer) at 8:30 NY overlaps the 8:00 tee time.
      await db()
        .insert(bookings)
        .values({
          clubId: otherClub.id,
          golferId: someone.id,
          caddieId: s.caddie.id,
          teeTime: at('2027-03-13T01:00:00-05:00'),
          endsAt: at('2027-03-13T08:30:00-05:00'),
          status: 'confirmed',
        });
      const res = await post(s.golfer.token, body(s));
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'caddie_unavailable',
        details: { reason: 'already_booked' },
      });
    });

    it('409 caddie_daily_loop_cap', async () => {
      const s = await scenario({ maxLoopsPerCaddiePerDay: 1 });
      const someone = await newGolfer();
      // A completed early loop the same local day uses up the cap without overlapping.
      await db()
        .insert(bookings)
        .values({
          clubId: s.club.id,
          golferId: someone.id,
          caddieId: s.caddie.id,
          teeTime: at('2027-03-13T00:30:00-05:00'),
          endsAt: at('2027-03-13T06:00:00-05:00'),
          status: 'completed',
        });
      const res = await post(s.golfer.token, body(s));
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'caddie_daily_loop_cap',
        details: { reason: 'daily_loop_cap' },
      });
    });

    it('422 cannot_book_self for a golfer who is also the caddie', async () => {
      const s = await scenario();
      const user = await newUser();
      const golfer = await newGolfer(user.userId, user.token);
      await member(golfer.id, s.club.id);
      const caddie = await newCaddie({ userId: user.userId });
      await db()
        .insert(caddieAffiliations)
        .values({ caddieId: caddie.id, clubId: s.club.id, status: 'approved' });
      await saturdayWindow(caddie.id, s.club.id);
      const res = await post(user.token, body(s, { caddieId: caddie.id }));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('cannot_book_self');
    });
  });

  describe('who can book', () => {
    it('401 without a token; 403 without a golfer profile (e.g. the caddie)', async () => {
      const s = await scenario();
      expect((await post(null, body(s))).status).toBe(401);
      const res = await post(s.caddie.token, body(s));
      expect(res.status).toBe(403);
    });

    it.each(['pending', 'revoked', null] as const)(
      '403 membership_required for a %s membership',
      async (status) => {
        const s = await scenario();
        const outsider = await newGolfer();
        if (status) await member(outsider.id, s.club.id, status);
        const res = await post(outsider.token, body(s));
        expect(res.status).toBe(403);
        expect(res.body.error).toMatchObject({
          code: 'membership_required',
          details: { clubId: s.club.id, status },
        });
      },
    );

    it('only as themselves: golferId and server-owned fields are rejected', async () => {
      const s = await scenario();
      const victim = await activeGolferAt(s.club.id);
      for (const extra of [
        { golferId: victim.id },
        { status: 'confirmed' },
        { suggestedRateCents: 1 },
        { endsAt: '2027-03-13T09:00:00-05:00' },
        { expiresAt: '2030-01-01T00:00:00Z' },
      ]) {
        const res = await post(s.golfer.token, body(s, extra));
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('validation_failed');
      }
    });

    it('404 club_not_found; 400 for bad input; 422 tee_time_in_past', async () => {
      const s = await scenario();
      const missing = await post(s.golfer.token, body(s, { clubId: randomUUID() }));
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('club_not_found');
      for (const bad of [
        { clubId: 'nope' },
        { teeTime: '2027-03-13T08:00:00' }, // no offset
        { players: 5 },
        { players: 0 },
        { notes: 'x'.repeat(1001) },
      ]) {
        expect((await post(s.golfer.token, body(s, bad))).status).toBe(400);
      }
      expect((await post(s.golfer.token, { clubId: s.club.id })).status).toBe(400);
      const past = await post(s.golfer.token, body(s, { teeTime: '2020-01-01T08:00:00Z' }));
      expect(past.status).toBe(422);
      expect(past.body.error.code).toBe('tee_time_in_past');
    });
  });
});

describe('GET /bookings/:id', () => {
  it('visible to its golfer, caddie and club, with summaries; 404 to anyone else', async () => {
    const s = await scenario();
    const created = await post(s.golfer.token, body(s));
    const path = `/bookings/${created.body.id}`;

    for (const token of [s.golfer.token, s.caddie.token, s.club.token]) {
      const res = await get(token, path);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: created.body.id,
        status: 'requested',
        club: { id: s.club.id, name: 'Pine Valley', timezone: 'America/New_York' },
        caddie: { id: s.caddie.id, name: 'Bagger Vance', photoUrl: null },
        golfer: { id: s.golfer.id, name: 'Gil Golfer', photoUrl: null },
      });
    }

    const other = await scenario();
    for (const token of [other.golfer.token, other.caddie.token, other.club.token]) {
      const res = await get(token, path);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('booking_not_found');
    }
    // A user with no profiles at all, and an unknown id.
    expect((await get((await newUser()).token, path)).status).toBe(404);
    expect((await get(s.golfer.token, `/bookings/${randomUUID()}`)).status).toBe(404);
    expect((await get(s.golfer.token, '/bookings/nope')).status).toBe(400);
    expect((await request(app).get(path)).status).toBe(401);
  });
});

describe('GET /golfers/me/bookings', () => {
  it('lists only the golfer’s own bookings, latest tee time first, by status, paginated', async () => {
    const s = await scenario();
    const later = await post(s.golfer.token, body(s, { teeTime: '2027-03-20T08:00:00-04:00' }));
    const earlier = await post(s.golfer.token, body(s));
    await db().update(bookings).set({ status: 'declined' }).where(eq(bookings.id, earlier.body.id));
    // Someone else's booking doesn't show.
    const other = await scenario();
    await post(other.golfer.token, body(other));

    const all = await get(s.golfer.token, '/golfers/me/bookings');
    expect(all.status).toBe(200);
    expect(all.body.items.map((b: { id: string }) => b.id)).toEqual([
      later.body.id,
      earlier.body.id,
    ]);
    expect(all.body.items[0]).toMatchObject({
      caddie: { id: s.caddie.id },
      club: { id: s.club.id },
    });
    expect(all.body.page).toEqual({ limit: 20, offset: 0, nextOffset: null });

    const declined = await get(s.golfer.token, '/golfers/me/bookings?status=declined');
    expect(declined.body.items.map((b: { id: string }) => b.id)).toEqual([earlier.body.id]);

    const page1 = await get(s.golfer.token, '/golfers/me/bookings?limit=1');
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.page.nextOffset).toBe(1);

    expect((await get(s.golfer.token, '/golfers/me/bookings?status=nope')).status).toBe(400);
    expect((await get(s.caddie.token, '/golfers/me/bookings')).status).toBe(403);
  });
});
