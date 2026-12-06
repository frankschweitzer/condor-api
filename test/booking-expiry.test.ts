import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { InvalidOidcTokenError, type GoogleOidcVerifier } from '../src/auth/google-oidc.js';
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
import {
  enqueueBookingExpiry,
  EXPIRE_BOOKING_PATH,
  expiryTaskId,
} from '../src/jobs/booking-expiry.js';
import { expireRequests } from '../src/jobs/sweep/expire-requests.js';
import { memoryTaskEnqueuer } from '../src/jobs/task-enqueuer.js';
import { createLogger } from '../src/logger.js';
import type { BookingEvent, Notifier } from '../src/notifications/notifier.js';
import {
  SYSTEM_ACTOR,
  systemTransitions,
  transitionBooking,
} from '../src/services/booking-transitions.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// BE-19: a `requested` booking the caddie doesn't answer by expires_at is
// declined (reason timeout) by a Cloud Task enqueued at creation, with the
// 15-minute sweep as a safety net.

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};
const enqueuer = memoryTaskEnqueuer();
const log = createLogger({ level: 'silent' });

/** Records every push the API asks for. */
const events: { event: BookingEvent; bookingId: string }[] = [];
const notifier: Notifier = {
  bookingEvent: async (event, bookingId) => {
    events.push({ event, bookingId });
  },
  bookingEvents: async (evs, bookingId) => {
    for (const event of evs) events.push({ event, bookingId });
  },
  idle: async () => {},
};
const eventsFor = (id: string) => events.filter((e) => e.bookingId === id).map((e) => e.event);

// The OIDC check itself is covered in job-auth.test.ts; here one fixed token
// stands for the invoker service account.
const INVOKER = 'condor-jobs-invoker@condor-dev-0fa3.iam.gserviceaccount.com';
const JOB_TOKEN = 'invoker-token';
const jobVerifier: GoogleOidcVerifier = {
  verify: async (token) => {
    if (token !== JOB_TOKEN) throw new InvalidOidcTokenError('test: unknown token');
    return { email: INVOKER, email_verified: true, iss: 'accounts.google.com', sub: '1' } as never;
  },
};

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

const TEE = '2027-03-13T08:00:00-05:00';

/** A club, an active-member golfer, and a bookable caddie (Saturdays 7am–1pm NY). */
async function scenario() {
  const clubUser = await newUser();
  const [club] = await db()
    .insert(clubs)
    .values({
      userId: clubUser.userId,
      name: 'Pine Valley',
      address: '1 Main St',
      zipcode: '08021',
      timezone: 'America/New_York',
    })
    .returning();
  const golferUser = await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: golferUser.userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  await db()
    .insert(clubMemberships)
    .values({ golferId: golfer!.id, clubId: club!.id, status: 'active' });
  const caddieUser = await newUser();
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, userId: caddieUser.userId })
    .returning();
  await db()
    .insert(caddieAffiliations)
    .values({ caddieId: caddie!.id, clubId: club!.id, status: 'approved' });
  await db()
    .insert(availabilities)
    .values({
      caddieId: caddie!.id,
      clubId: club!.id,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at('2027-03-06T13:00:00-05:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
  return {
    club: club!,
    golfer: { ...golfer!, token: golferUser.token },
    caddie: { ...caddie!, token: caddieUser.token },
  };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

/** A booking in any status, written directly. Each gets its own tee time so they never overlap. */
let slot = 0;
async function bookingIn(
  s: Scenario,
  status: Status,
  extra: Partial<typeof bookings.$inferInsert> = {},
) {
  const tee = new Date(at(TEE).getTime() + slot++ * 7 * 24 * 60 * MIN);
  const [b] = await db()
    .insert(bookings)
    .values({
      clubId: s.club.id,
      golferId: s.golfer.id,
      caddieId: s.caddie.id,
      teeTime: tee,
      endsAt: new Date(tee.getTime() + 300 * MIN),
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
  return res.body as { id: string; expiresAt: string };
}

const row = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!;

/** What Cloud Tasks sends when an expiry task fires. */
const fireTask = (body: object, token: string | null = JOB_TOKEN) => {
  const r = request(app)
    .post(EXPIRE_BOOKING_PATH)
    .set('X-CloudTasks-TaskName', 'test-task')
    .send(body);
  return token ? r.set('Authorization', `Bearer ${token}`) : r;
};
const sweep = () =>
  request(app).post('/internal/jobs/sweep').set('Authorization', `Bearer ${JOB_TOKEN}`);

/** Move a booking's expiry into the past, as if the window had run out. */
async function expire(id: string, minutesAgo = 1) {
  const expiresAt = minutesFromNow(-minutesAgo);
  await db().update(bookings).set({ expiresAt }).where(eq(bookings.id, id));
  return expiresAt;
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: {
      db: testDb.db,
      verifier: fakeVerifier(tokens),
      admin: fakeAuthAdmin().admin,
      notifier,
      enqueuer,
    },
    jobs: { verifier: jobVerifier, invokerEmail: INVOKER },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

beforeEach(() => {
  events.length = 0;
});

describe('timeout transition', () => {
  it('is a system action: requested → declined', () => {
    expect(systemTransitions).toEqual({
      timeout: { actors: ['system'], from: ['requested'], to: 'declined' },
    });
  });

  it('cannot be taken by a person (403), and the system cannot accept', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const viewer = { golferId: s.golfer.id, caddieId: s.caddie.id, clubId: s.club.id };
    await expect(transitionBooking(db(), viewer, b.id, 'timeout')).rejects.toMatchObject({
      status: 403,
      code: 'booking_action_forbidden',
    });
    await expect(transitionBooking(db(), SYSTEM_ACTOR, b.id, 'accept')).rejects.toMatchObject({
      status: 403,
    });
    expect((await row(b.id)).status).toBe('requested');
  });

  it('is not offered as a route', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const res = await request(app)
      .post(`/bookings/${b.id}/timeout`)
      .auth(s.caddie.token, { type: 'bearer' });
    expect(res.status).toBe(404);
    expect((await row(b.id)).status).toBe('requested');
  });
});

describe('enqueue on create', () => {
  it('POST /bookings enqueues one task for expires_at', async () => {
    const s = await scenario();
    const b = await requested(s);
    const expiresAt = new Date(b.expiresAt);
    const tasks = enqueuer.tasks.filter((t) => t.id === expiryTaskId(b.id, expiresAt));
    expect(tasks).toEqual([
      {
        id: expiryTaskId(b.id, expiresAt),
        path: '/internal/jobs/expire-booking',
        body: { bookingId: b.id, expiresAt: expiresAt.toISOString() },
        scheduleTime: expiresAt,
      },
    ]);
    // The id is a valid Cloud Tasks task name.
    expect(tasks[0]!.id).toMatch(/^[A-Za-z0-9_-]{1,500}$/);
  });

  it('a failed enqueue does not fail the booking; the sweep expires it later', async () => {
    const s = await scenario();
    const before = enqueuer.tasks.length;
    enqueuer.failNext(new Error('Cloud Tasks unavailable'));
    const b = await requested(s);
    expect(enqueuer.tasks.length).toBe(before);
    expect((await row(b.id)).status).toBe('requested');

    await expire(b.id);
    expect((await sweep()).status).toBe(204);
    expect((await row(b.id)).status).toBe('declined');
    expect(eventsFor(b.id)).toEqual(['requested', 'expired']);
  });

  it('enqueueBookingExpiry skips non-requested bookings and dedupes by id', async () => {
    const e = memoryTaskEnqueuer();
    const expiresAt = minutesFromNow(30);
    const id = randomUUID();
    await enqueueBookingExpiry(e, { id, status: 'confirmed', expiresAt }, log);
    await enqueueBookingExpiry(e, { id, status: 'requested', expiresAt: null }, log);
    expect(e.tasks).toEqual([]);
    await enqueueBookingExpiry(e, { id, status: 'requested', expiresAt }, log);
    await enqueueBookingExpiry(e, { id, status: 'requested', expiresAt }, log);
    expect(e.tasks).toHaveLength(1);
    // A new expires_at (club reassign) is a new task.
    await enqueueBookingExpiry(e, { id, status: 'requested', expiresAt: minutesFromNow(90) }, log);
    expect(e.tasks).toHaveLength(2);
  });

  it('enqueueBookingExpiry never throws', async () => {
    const e = memoryTaskEnqueuer();
    e.failNext();
    await expect(
      enqueueBookingExpiry(
        e,
        { id: randomUUID(), status: 'requested', expiresAt: minutesFromNow(5) },
        log,
      ),
    ).resolves.toBeUndefined();
  });
});

describe('POST /internal/jobs/expire-booking', () => {
  it('declines an unanswered request after the window (reason timeout) and pushes `expired`', async () => {
    const s = await scenario();
    const b = await requested(s);
    const expiresAt = await expire(b.id);

    const res = await fireTask({ bookingId: b.id, expiresAt: expiresAt.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bookingId: b.id, outcome: 'declined', status: 'declined' });
    expect((await row(b.id)).status).toBe('declined');
    expect(eventsFor(b.id)).toEqual(['requested', 'expired']);

    // The caddie's time is free again: the same tee time can be requested.
    const again = await request(app)
      .post('/bookings')
      .auth(s.golfer.token, { type: 'bearer' })
      .send({ clubId: s.club.id, caddieId: s.caddie.id, teeTime: TEE });
    expect(again.status).toBe(201);
  });

  it('leaves an accepted request untouched (200, no retry)', async () => {
    const s = await scenario();
    const b = await requested(s);
    const accept = await request(app)
      .post(`/bookings/${b.id}/accept`)
      .auth(s.caddie.token, { type: 'bearer' });
    expect(accept.status).toBe(200);
    const expiresAt = await expire(b.id);

    const res = await fireTask({ bookingId: b.id, expiresAt: expiresAt.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bookingId: b.id, outcome: 'skipped', status: 'confirmed' });
    expect((await row(b.id)).status).toBe('confirmed');
    expect(eventsFor(b.id)).toEqual(['requested', 'accepted']);
  });

  it.each([
    ['confirmed', 'skipped'],
    ['cancelled', 'skipped'],
    ['declined', 'already_declined'],
    ['checked_in', 'skipped'],
    ['completed', 'skipped'],
    ['no_show', 'skipped'],
  ] as const)('leaves a %s booking untouched (%s)', async (status, outcome) => {
    const s = await scenario();
    const b = await bookingIn(s, status, { expiresAt: minutesFromNow(-5) });
    const res = await fireTask({ bookingId: b.id, expiresAt: b.expiresAt!.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bookingId: b.id, outcome, status });
    const after = await row(b.id);
    expect(after.status).toBe(status);
    expect(after.updatedAt).toEqual(b.updatedAt);
    expect(eventsFor(b.id)).toEqual([]);
  });

  it('is idempotent: running twice declines once and pushes once', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const body = { bookingId: b.id, expiresAt: b.expiresAt!.toISOString() };

    const first = await fireTask(body);
    const second = await fireTask(body);
    expect(first.body.outcome).toBe('declined');
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      bookingId: b.id,
      outcome: 'already_declined',
      status: 'declined',
    });
    expect(eventsFor(b.id)).toEqual(['expired']);
  });

  it('two concurrent runs decline once', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    const body = { bookingId: b.id, expiresAt: b.expiresAt!.toISOString() };
    const results = await Promise.all([fireTask(body), fireTask(body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.map((r) => r.body.outcome).sort()).toEqual(['already_declined', 'declined']);
    expect(eventsFor(b.id)).toEqual(['expired']);
  });

  it('409 booking_not_expired when the task fires before its expires_at (Cloud Tasks retries)', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(10) });
    const res = await fireTask({ bookingId: b.id, expiresAt: b.expiresAt!.toISOString() });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('booking_not_expired');
    expect((await row(b.id)).status).toBe('requested');
  });

  it('200 stale for a task scheduled for an older expires_at (club reassigned)', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(60) });
    const res = await fireTask({ bookingId: b.id, expiresAt: minutesFromNow(-1).toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bookingId: b.id, outcome: 'stale', status: 'requested' });
    expect((await row(b.id)).status).toBe('requested');
  });

  it('200 not_found for an unknown booking', async () => {
    const id = randomUUID();
    const res = await fireTask({ bookingId: id, expiresAt: new Date().toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ bookingId: id, outcome: 'not_found' });
  });

  it('400 for a malformed body', async () => {
    const res = await fireTask({ bookingId: 'nope' });
    expect(res.status).toBe(400);
  });

  it('needs the invoker OIDC token', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    expect((await fireTask({ bookingId: b.id }, null)).status).toBe(401);
    expect((await fireTask({ bookingId: b.id }, 'firebase-token')).status).toBe(401);
    expect((await row(b.id)).status).toBe('requested');
  });

  it('does not swallow other job paths', async () => {
    expect((await sweep()).status).toBe(204);
    const unknown = await request(app)
      .post('/internal/jobs/nope')
      .set('Authorization', `Bearer ${JOB_TOKEN}`);
    expect(unknown.status).toBe(404);
  });
});

describe('sweep: expire-requests', () => {
  it('declines expired requests a task missed and leaves everything else', async () => {
    const s = await scenario();
    const missed1 = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-30) });
    const missed2 = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-2) });
    const pending = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(30) });
    const accepted = await bookingIn(s, 'confirmed', { expiresAt: minutesFromNow(-30) });
    const cancelled = await bookingIn(s, 'cancelled', { expiresAt: minutesFromNow(-30) });

    expect((await sweep()).status).toBe(204);
    expect((await row(missed1.id)).status).toBe('declined');
    expect((await row(missed2.id)).status).toBe('declined');
    expect((await row(pending.id)).status).toBe('requested');
    expect((await row(accepted.id)).status).toBe('confirmed');
    expect((await row(cancelled.id)).status).toBe('cancelled');
    expect(eventsFor(missed1.id)).toEqual(['expired']);
    expect(eventsFor(missed2.id)).toEqual(['expired']);

    // A second sweep finds nothing to do.
    expect((await sweep()).status).toBe(204);
    expect(eventsFor(missed1.id)).toEqual(['expired']);
  });

  it('after the sweep, the late task is a no-op', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-1) });
    await sweep();
    const res = await fireTask({ bookingId: b.id, expiresAt: b.expiresAt!.toISOString() });
    expect(res.body.outcome).toBe('already_declined');
    expect(eventsFor(b.id)).toEqual(['expired']);
  });

  it('keeps going when one booking fails, and reports counts', async () => {
    const s = await scenario();
    const ok = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-3) });
    const failing = await bookingIn(s, 'requested', { expiresAt: minutesFromNow(-4) });
    const flaky: Notifier = {
      ...notifier,
      bookingEvent: async (event, bookingId, l) => {
        if (bookingId === failing.id) throw new Error('boom');
        return notifier.bookingEvent(event, bookingId, l);
      },
    };
    const errors = vi.spyOn(log, 'error');
    const result = await expireRequests({ db: db(), log, notifier: flaky });
    expect(result.failed).toBe(1);
    expect(result.outcomes.declined).toBeGreaterThanOrEqual(1);
    expect((await row(ok.id)).status).toBe('declined');
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });
});
