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
  caddieHoldingStatuses,
  caddies,
  clubMemberships,
  clubs,
  golfers,
  users,
} from '../src/db/schema/index.js';
import {
  responseActions,
  bookingTransitions,
  transitionBooking,
  type BookingAction,
} from '../src/services/booking-transitions.js';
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

async function newClub() {
  const { token, userId } = await newUser();
  const [club] = await db()
    .insert(clubs)
    .values({
      userId,
      name: 'Pine Valley',
      address: '1 Main St',
      zipcode: '08021',
      timezone: 'America/New_York',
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

const TEE = '2027-03-13T08:00:00-05:00';

/** A club, an active-member golfer, and a bookable caddie (Saturdays 7am–1pm NY). */
async function scenario() {
  const club = await newClub();
  const golfer = await newGolfer();
  await db()
    .insert(clubMemberships)
    .values({ golferId: golfer.id, clubId: club.id, status: 'active' });
  const caddie = await newCaddie();
  await db()
    .insert(caddieAffiliations)
    .values({ caddieId: caddie.id, clubId: club.id, status: 'approved' });
  await db()
    .insert(availabilities)
    .values({
      caddieId: caddie.id,
      clubId: club.id,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at('2027-03-06T13:00:00-05:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
  return { club, golfer, caddie };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

/** A booking in any status, written directly (tee time Sat 13 Mar 2027, unexpired). */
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
      expiresAt: minutesFromNow(60),
      ...extra,
    })
    .returning();
  return b!;
}

/** A real request made through POST /bookings. */
async function requested(s: Scenario) {
  const res = await request(app)
    .post('/bookings')
    .auth(s.golfer.token, { type: 'bearer' })
    .send({ clubId: s.club.id, caddieId: s.caddie.id, teeTime: TEE });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

const act = (token: string | null, id: string, action: BookingAction) => {
  const r = request(app).post(`/bookings/${id}/${action}`);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};
const actorToken = (s: Scenario, action: BookingAction) =>
  bookingTransitions[action].actors[0] === 'caddie' ? s.caddie.token : s.golfer.token;
const statusOf = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!.status;
const searchIds = async (s: Scenario) => {
  const res = await request(app)
    .get(`/clubs/${s.club.id}/caddies/available`)
    .query({ tee_time: TEE })
    .auth(s.golfer.token, { type: 'bearer' });
  expect(res.status).toBe(200);
  return res.body.items.map((c: { id: string }) => c.id) as string[];
};

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('allowed-transitions table', () => {
  it('matches the booking lifecycle', () => {
    expect(bookingTransitions).toEqual({
      accept: { actors: ['caddie'], from: ['requested'], to: 'confirmed' },
      decline: { actors: ['caddie'], from: ['requested'], to: 'declined' },
      cancel: { actors: ['golfer'], from: ['requested', 'confirmed'], to: 'cancelled' },
      check_in: { actors: ['caddie'], from: ['confirmed'], to: 'checked_in' },
      complete: { actors: ['caddie', 'golfer'], from: ['checked_in'], to: 'completed' },
      no_show: { actors: ['golfer', 'club'], from: ['confirmed'], to: 'no_show' },
    });
    // Every end state frees the caddie; accept keeps holding.
    expect(caddieHoldingStatuses).not.toContain('declined');
    expect(caddieHoldingStatuses).not.toContain('cancelled');
    expect(caddieHoldingStatuses).toContain('confirmed');
  });
});

describe('every action from every status (as the right actor)', () => {
  const cases = responseActions.flatMap((action) =>
    bookingStatus.enumValues.map((status) => [action, status] as const),
  );

  it.each(cases)('%s from %s', async (action, status) => {
    const rule = bookingTransitions[action];
    const s = await scenario();
    const b = await bookingIn(s, status);
    const res = await act(actorToken(s, action), b.id, action);

    if ((rule.from as readonly Status[]).includes(status)) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: b.id, status: rule.to, caddie: { id: s.caddie.id } });
      expect(await statusOf(b.id)).toBe(rule.to);
      expect(new Date(res.body.updatedAt).getTime()).toBeGreaterThan(b.updatedAt.getTime());
    } else if (status === rule.to) {
      // Repeating an action that already took effect: safe retry, no change.
      expect(res.status).toBe(200);
      expect(res.body.status).toBe(status);
      expect(res.body.updatedAt).toBe(b.updatedAt.toISOString());
    } else {
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'invalid_transition',
        details: { action, status },
      });
      expect(await statusOf(b.id)).toBe(status);
    }
  });
});

describe('who may act', () => {
  it.each(['accept', 'decline'] as const)('%s: only the booking’s caddie', async (action) => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested');

    expect((await act(null, b.id, action)).status).toBe(401);
    // No caddie profile at all: the golfer, the club.
    for (const token of [s.golfer.token, s.club.token]) {
      const res = await act(token, b.id, action);
      expect(res.status).toBe(403);
    }
    // Another caddie can't see it.
    const other = await scenario();
    const res = await act(other.caddie.token, b.id, action);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('booking_not_found');
    // The booking's golfer who also has a (different) caddie profile.
    await newCaddie({ token: s.golfer.token, userId: s.golfer.userId });
    const sameUser = await act(s.golfer.token, b.id, action);
    expect(sameUser.status).toBe(403);
    expect(sameUser.body.error).toMatchObject({
      code: 'booking_action_forbidden',
      details: { action, actors: ['caddie'] },
    });

    expect(await statusOf(b.id)).toBe('requested');
    expect((await act(s.caddie.token, b.id, action)).status).toBe(200);
  });

  it('cancel: only the booking’s golfer', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested');

    expect((await act(null, b.id, 'cancel')).status).toBe(401);
    for (const token of [s.caddie.token, s.club.token]) {
      expect((await act(token, b.id, 'cancel')).status).toBe(403);
    }
    const other = await scenario();
    const res = await act(other.golfer.token, b.id, 'cancel');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('booking_not_found');
    // The booking's caddie who is also a golfer.
    await newGolfer({ token: s.caddie.token, userId: s.caddie.userId });
    const sameUser = await act(s.caddie.token, b.id, 'cancel');
    expect(sameUser.status).toBe(403);
    expect(sameUser.body.error).toMatchObject({
      code: 'booking_action_forbidden',
      details: { action: 'cancel', actors: ['golfer'] },
    });

    expect(await statusOf(b.id)).toBe('requested');
    expect((await act(s.golfer.token, b.id, 'cancel')).status).toBe(200);
  });

  it('404 for an unknown booking, 400 for a bad id', async () => {
    const s = await scenario();
    const res = await act(s.caddie.token, randomUUID(), 'accept');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('booking_not_found');
    expect((await act(s.caddie.token, 'nope', 'accept')).status).toBe(400);
  });
});

describe('time guards', () => {
  it('409 booking_expired: accept after expires_at, even before BE-19 declines it', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const res = await act(s.caddie.token, b.id, 'accept');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'booking_expired',
      details: { action: 'accept', expiresAt: b.expiresAt!.toISOString() },
    });
    expect(await statusOf(b.id)).toBe('requested');
  });

  it('the expiry is checked in the UPDATE too (service clock past expires_at)', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: at('2027-01-01T12:00:00Z') });
    const viewer = { golferId: null, caddieId: s.caddie.id, clubId: null };
    await expect(
      transitionBooking(db(), viewer, b.id, 'accept', at('2027-01-01T12:00:00Z')),
    ).rejects.toMatchObject({ status: 409, code: 'booking_expired' });
    const ok = await transitionBooking(db(), viewer, b.id, 'accept', at('2027-01-01T11:59:59Z'));
    expect(ok).toMatchObject({
      changed: true,
      from: 'requested',
      booking: { status: 'confirmed' },
    });
  });

  it('decline after expires_at is allowed: same end state as the timeout', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const res = await act(s.caddie.token, b.id, 'decline');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('declined');
  });

  it('409 tee_time_passed: a confirmed booking can’t be cancelled after the tee time', async () => {
    const s = await scenario();
    const past = { teeTime: minutesFromNow(-10), endsAt: minutesFromNow(300) };
    const b = await bookingIn(s, 'confirmed', past);
    const res = await act(s.golfer.token, b.id, 'cancel');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('tee_time_passed');
    expect(await statusOf(b.id)).toBe('confirmed');

    // A stale request can still be withdrawn.
    const t = await scenario();
    const r = await bookingIn(t, 'requested', past);
    expect((await act(t.golfer.token, r.id, 'cancel')).status).toBe(200);
  });
});

describe('races', () => {
  it('decline vs cancel at once: exactly one wins, the other gets 409', async () => {
    for (let i = 0; i < 10; i++) {
      const s = await scenario();
      const b = await bookingIn(s, 'requested');
      const [decline, cancel] = await Promise.all([
        act(s.caddie.token, b.id, 'decline'),
        act(s.golfer.token, b.id, 'cancel'),
      ]);
      expect([decline.status, cancel.status].sort()).toEqual([200, 409]);
      const [winner, loser] = decline.status === 200 ? [decline, cancel] : [cancel, decline];
      expect(loser.body.error).toMatchObject({
        code: 'invalid_transition',
        details: { status: winner.body.status },
      });
      expect(await statusOf(b.id)).toBe(winner.body.status);
    }
  });

  it('accept vs cancel at once: never a lost update; the booking always ends cancelled', async () => {
    // Cancel is allowed from confirmed, so "accept, then cancel" is two valid
    // steps (both 200). "Cancel, then accept" refuses the accept with 409.
    for (let i = 0; i < 10; i++) {
      const s = await scenario();
      const b = await bookingIn(s, 'requested');
      const [accept, cancel] = await Promise.all([
        act(s.caddie.token, b.id, 'accept'),
        act(s.golfer.token, b.id, 'cancel'),
      ]);
      expect(cancel.status).toBe(200);
      expect([200, 409]).toContain(accept.status);
      if (accept.status === 409) {
        expect(accept.body.error).toMatchObject({
          code: 'invalid_transition',
          details: { action: 'accept', status: 'cancelled' },
        });
      }
      expect(await statusOf(b.id)).toBe('cancelled');
    }
  });

  it('accept blocked behind an uncommitted cancel gets 409 once the cancel commits', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested');
    // The golfer's cancel holds the row lock in an open transaction. The
    // caddie's accept read `requested` and waits on the UPDATE; when the
    // cancel commits, its WHERE status = 'requested' no longer matches.
    const client = await testDb.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [b.id]);
      let settled = false;
      const pending = act(s.caddie.token, b.id, 'accept').then((r) => {
        settled = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await client.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'invalid_transition',
        details: { action: 'accept', status: 'cancelled' },
      });
    } finally {
      client.release();
    }
    expect(await statusOf(b.id)).toBe('cancelled');
  });

  it('accepting twice at once: both 200, one change', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested');
    const viewer = { golferId: null, caddieId: s.caddie.id, clubId: null };
    const results = await Promise.all([
      transitionBooking(db(), viewer, b.id, 'accept'),
      transitionBooking(db(), viewer, b.id, 'accept'),
    ]).catch((e: unknown) => e);
    // Either both read `requested` (one UPDATE wins, the other sees confirmed
    // and reports 409) or the second read `confirmed` (no-op 200).
    if (Array.isArray(results)) {
      expect(results.filter((r) => r.changed)).toHaveLength(1);
    } else {
      expect(results).toMatchObject({ status: 409, code: 'invalid_transition' });
    }
    expect(await statusOf(b.id)).toBe('confirmed');
  });
});

describe('freeing the caddie', () => {
  it.each([
    ['decline', 'caddie', false],
    ['cancel', 'golfer', false],
    ['cancel', 'golfer', true],
  ] as const)(
    'after %s by the %s (confirmed first: %s) the caddie is back in search and bookable',
    async (action, _side, acceptFirst) => {
      const s = await scenario();
      expect(await searchIds(s)).toEqual([s.caddie.id]);
      const b = await requested(s);
      expect(await searchIds(s)).toEqual([]);
      if (acceptFirst) {
        expect((await act(s.caddie.token, b.id, 'accept')).status).toBe(200);
        expect(await searchIds(s)).toEqual([]);
      }

      expect((await act(actorToken(s, action), b.id, action)).status).toBe(200);
      expect(await searchIds(s)).toEqual([s.caddie.id]);

      // Another golfer can now book the same slot (the exclusion constraint is freed too).
      const rival = await newGolfer();
      await db()
        .insert(clubMemberships)
        .values({ golferId: rival.id, clubId: s.club.id, status: 'active' });
      const again = await request(app)
        .post('/bookings')
        .auth(rival.token, { type: 'bearer' })
        .send({ clubId: s.club.id, caddieId: s.caddie.id, teeTime: TEE });
      expect(again.status).toBe(201);
    },
  );

  it('an accepted booking keeps holding the caddie', async () => {
    const s = await scenario();
    const b = await requested(s);
    const res = await act(s.caddie.token, b.id, 'accept');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('confirmed');
    expect(await searchIds(s)).toEqual([]);
  });
});

describe('GET /caddies/me/bookings', () => {
  it('lists only the caddie’s own bookings, latest tee time first, by status, paginated', async () => {
    const s = await scenario();
    const earlier = await bookingIn(s, 'requested');
    const later = await bookingIn(s, 'declined', {
      teeTime: at('2027-03-20T08:00:00-04:00'),
      endsAt: at('2027-03-20T14:00:00-04:00'),
    });
    const other = await scenario();
    await bookingIn(other, 'requested');

    const get = (token: string, q = '') =>
      request(app).get(`/caddies/me/bookings${q}`).auth(token, { type: 'bearer' });
    const all = await get(s.caddie.token);
    expect(all.status).toBe(200);
    expect(all.body.items.map((b: { id: string }) => b.id)).toEqual([later.id, earlier.id]);
    expect(all.body.items[0]).toMatchObject({
      golfer: { id: s.golfer.id, name: 'Gil Golfer' },
      club: { id: s.club.id },
    });
    expect(all.body.page).toEqual({ limit: 20, offset: 0, nextOffset: null });

    const req = await get(s.caddie.token, '?status=requested');
    expect(req.body.items.map((b: { id: string }) => b.id)).toEqual([earlier.id]);
    const page1 = await get(s.caddie.token, '?limit=1');
    expect(page1.body.page.nextOffset).toBe(1);

    expect((await get(s.caddie.token, '?status=nope')).status).toBe(400);
    expect((await get(s.golfer.token)).status).toBe(403);
    expect((await request(app).get('/caddies/me/bookings')).status).toBe(401);
  });

  it('does not disturb other /caddies routes', async () => {
    const s = await scenario();
    const res = await request(app)
      .get(`/caddies/${s.caddie.id}`)
      .auth(s.golfer.token, { type: 'bearer' });
    expect(res.status).toBe(200);
  });
});
