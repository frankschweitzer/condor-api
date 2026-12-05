import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  availabilities,
  bookings,
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  deviceTokens,
  golfers,
  users,
} from '../src/db/schema/index.js';
import { createLogger } from '../src/logger.js';
import {
  bookingEventRecipient,
  bookingMessage,
  createNotifier,
  type BookingContext,
  type Notifier,
} from '../src/notifications/notifier.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';
import { fakePushSender } from './helpers/push.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
let notifier: Notifier;
const push = fakePushSender();
const tokens: Record<string, VerifiedToken> = {};
const logLines: Record<string, unknown>[] = [];
const WAIT_MS = 200;

const db = () => testDb.db;
const at = (iso: string) => new Date(iso);

async function newUser() {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await db()
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com` })
    .returning();
  return { token, userId: user!.id };
}

const fcm = () => `fake-fcm:${randomUUID().replaceAll('-', '')}_APA91b`;

/** Register `n` devices for a user through the API; returns their tokens. */
async function devices(auth: string, n: number) {
  const list = Array.from({ length: n }, fcm);
  for (const token of list) {
    const res = await request(app)
      .post('/me/device-tokens')
      .auth(auth, { type: 'bearer' })
      .send({ token, platform: 'ios' });
    expect(res.status).toBe(201);
  }
  return list.sort();
}

const TEE = '2027-03-13T08:00:00-05:00';

/** A club, an active-member golfer and a bookable caddie, each with devices. */
async function scenario({ golferDevices = 1, caddieDevices = 2 } = {}) {
  const clubUser = await newUser();
  const [club] = await db()
    .insert(clubs)
    .values({
      userId: clubUser.userId,
      name: 'Pine Valley',
      address: '1 Main St',
      zipcode: '08021',
      timezone: 'America/New_York',
      caddieResponseWindowMinutes: 120,
    })
    .returning();
  const gu = await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: gu.userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  await db()
    .insert(clubMemberships)
    .values({ golferId: golfer!.id, clubId: club!.id, status: 'active' });
  const cu = await newUser();
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, userId: cu.userId })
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
    club: { ...club!, token: clubUser.token },
    golfer: { ...golfer!, token: gu.token, devices: await devices(gu.token, golferDevices) },
    caddie: { ...caddie!, token: cu.token, devices: await devices(cu.token, caddieDevices) },
  };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function requestBooking(s: Scenario) {
  const res = await request(app)
    .post('/bookings')
    .auth(s.golfer.token, { type: 'bearer' })
    .send({ clubId: s.club.id, caddieId: s.caddie.id, teeTime: TEE });
  return res;
}

const act = (auth: string, id: string, action: 'accept' | 'decline' | 'cancel') =>
  request(app).post(`/bookings/${id}/${action}`).auth(auth, { type: 'bearer' });

beforeAll(async () => {
  testDb = await createTestDatabase();
  notifier = createNotifier({ db: testDb.db, sender: push.sender, waitMs: WAIT_MS });
  const destination = new Writable({
    write(chunk, _enc, done) {
      logLines.push(JSON.parse(String(chunk)));
      done();
    },
  });
  app = createApp({
    logger: createLogger({ level: 'info', destination }),
    api: {
      db: testDb.db,
      verifier: fakeVerifier(tokens),
      admin: fakeAuthAdmin().admin,
      notifier,
    },
  });
});

afterAll(async () => {
  await notifier?.idle();
  await testDb?.destroy();
});

beforeEach(async () => {
  await notifier.idle();
  push.sent.length = 0;
  push.invalid.clear();
  logLines.length = 0;
});

describe('who gets which push', () => {
  it('new request → every device of the caddie, nothing to the golfer', async () => {
    const s = await scenario();
    const res = await requestBooking(s);
    expect(res.status).toBe(201);
    await notifier.idle();

    expect(push.sent).toEqual([
      {
        tokens: s.caddie.devices,
        message: {
          title: 'New loop request',
          // Respond-by is now + the club's 2 h window, in New York time.
          body: expect.stringMatching(
            /^Gil Golfer requested you for Sat, Mar 13, 8:00 AM at Pine Valley\. Respond by \d{1,2}:\d{2} [AP]M\.$/,
          ),
          data: { type: 'booking.requested', bookingId: res.body.id, status: 'requested' },
        },
      },
    ]);
  });

  it('a retried identical request (200) sends nothing more', async () => {
    const s = await scenario();
    expect((await requestBooking(s)).status).toBe(201);
    await notifier.idle();
    push.sent.length = 0;
    expect((await requestBooking(s)).status).toBe(200);
    await notifier.idle();
    expect(push.sent).toEqual([]);
  });

  it.each([
    ['accept', 'golfer', 'Caddie confirmed', 'confirmed'],
    ['decline', 'golfer', 'Caddie unavailable', 'declined'],
    ['cancel', 'caddie', 'Loop cancelled', 'cancelled'],
  ] as const)('%s → the %s', async (action, recipient, title, status) => {
    const s = await scenario();
    const id = (await requestBooking(s)).body.id as string;
    await notifier.idle();
    push.sent.length = 0;

    const actor = action === 'cancel' ? s.golfer : s.caddie;
    expect((await act(actor.token, id, action)).status).toBe(200);
    await notifier.idle();

    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]!.tokens).toEqual(s[recipient].devices);
    expect(push.sent[0]!.message).toMatchObject({
      title,
      data: {
        type: `booking.${status === 'confirmed' ? 'accepted' : status}`,
        bookingId: id,
        status,
      },
    });

    // Repeating the action is a no-op 200: no second push.
    push.sent.length = 0;
    expect((await act(actor.token, id, action)).status).toBe(200);
    await notifier.idle();
    expect(push.sent).toEqual([]);
  });

  it('cancelling a confirmed booking also tells the caddie', async () => {
    const s = await scenario();
    const id = (await requestBooking(s)).body.id as string;
    await act(s.caddie.token, id, 'accept');
    await notifier.idle();
    push.sent.length = 0;
    expect((await act(s.golfer.token, id, 'cancel')).status).toBe(200);
    await notifier.idle();
    expect(push.sent.map((p) => [p.tokens, p.message.data.type])).toEqual([
      [s.caddie.devices, 'booking.cancelled'],
    ]);
  });

  it('a recipient with no devices: nothing sent, booking unaffected', async () => {
    const s = await scenario({ caddieDevices: 0 });
    expect((await requestBooking(s)).status).toBe(201);
    await notifier.idle();
    expect(push.sent).toEqual([]);
    expect(
      logLines.some((l) => l.message === 'push skipped: recipient has no registered devices'),
    ).toBe(true);
  });
});

describe('failures never touch the booking', () => {
  it('drops tokens FCM reports invalid, keeps the rest', async () => {
    const s = await scenario({ caddieDevices: 3 });
    const [dead, ...alive] = s.caddie.devices;
    push.invalid.add(dead!);
    expect((await requestBooking(s)).status).toBe(201);
    await notifier.idle();

    const left = await db()
      .select({ token: deviceTokens.token })
      .from(deviceTokens)
      .where(eq(deviceTokens.userId, s.caddie.userId));
    expect(left.map((r) => r.token).sort()).toEqual(alive);
    expect(logLines.find((l) => l.message === 'push sent')).toMatchObject({
      sent: 2,
      failed: 1,
      dropped: 1,
      recipient: 'caddie',
    });
  });

  it('a send that throws: still 201, booking stored, error logged', async () => {
    const s = await scenario();
    push.state.failNext = new Error('FCM is down');
    const res = await requestBooking(s);
    expect(res.status).toBe(201);
    await notifier.idle();

    const [row] = await db().select().from(bookings).where(eq(bookings.id, res.body.id));
    expect(row!.status).toBe('requested');
    expect(logLines.find((l) => l.message === 'push failed')).toMatchObject({
      severity: 'ERROR',
      bookingId: res.body.id,
      event: 'requested',
      err: { message: 'FCM is down' },
    });
  });

  it('a send that hangs: the response comes back after the wait, the push finishes later', async () => {
    const s = await scenario();
    push.state.hangNext = true;
    const started = Date.now();
    const res = await requestBooking(s);
    const took = Date.now() - started;
    expect(res.status).toBe(201);
    expect(took).toBeGreaterThanOrEqual(WAIT_MS - 20);
    expect(took).toBeLessThan(WAIT_MS + 2000);
    expect(push.sent).toEqual([]);
    expect(logLines.some((l) => l.message === 'push still sending; responding without it')).toBe(
      true,
    );

    push.state.release!();
    await notifier.idle();
    expect(push.sent).toHaveLength(1);
  });

  it('a failing transition push still returns 200 with the new status', async () => {
    const s = await scenario();
    const id = (await requestBooking(s)).body.id as string;
    await notifier.idle();
    push.state.failNext = new Error('quota exceeded');
    const res = await act(s.caddie.token, id, 'accept');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('confirmed');
    await notifier.idle();
    expect(logLines.some((l) => l.message === 'push failed')).toBe(true);
  });
});

describe('message text', () => {
  const ctx: BookingContext = {
    bookingId: 'b1',
    status: 'requested',
    teeTime: at('2027-07-10T14:10:00Z'), // 7:10 AM in Los Angeles (PDT)
    expiresAt: at('2027-07-08T19:30:00Z'),
    club: { name: 'Riviera', timezone: 'America/Los_Angeles' },
    golfer: { name: 'Gil Golfer', userId: 'u1' },
    caddie: { name: 'Bagger Vance', userId: 'u2' },
  };

  it('uses the club’s timezone and names the other side', () => {
    expect(bookingMessage('requested', ctx)).toEqual({
      title: 'New loop request',
      body: 'Gil Golfer requested you for Sat, Jul 10, 7:10 AM at Riviera. Respond by 12:30 PM.',
      data: { type: 'booking.requested', bookingId: 'b1', status: 'requested' },
    });
    expect(bookingMessage('accepted', { ...ctx, status: 'confirmed' }).body).toBe(
      'Bagger Vance accepted your round, Sat, Jul 10, 7:10 AM at Riviera.',
    );
    expect(bookingMessage('declined', ctx).body).toContain('Pick another caddie.');
    expect(bookingMessage('cancelled', ctx).body).toBe(
      'Gil Golfer cancelled the round, Sat, Jul 10, 7:10 AM at Riviera.',
    );
    expect(bookingMessage('expired', ctx)).toMatchObject({
      title: 'Request expired',
      data: { type: 'booking.expired' },
    });
  });

  it('every event has a recipient', () => {
    expect(bookingEventRecipient).toEqual({
      requested: 'caddie',
      accepted: 'golfer',
      declined: 'golfer',
      cancelled: 'caddie',
      expired: 'golfer',
      assigned: 'caddie',
      reassigned: 'golfer',
      unassigned: 'previousCaddie',
    });
  });

  it('reassign texts', () => {
    const moved = { ...ctx, previousCaddie: { name: 'Old Caddie', userId: 'u3' } };
    expect(bookingMessage('assigned', moved)).toMatchObject({
      title: 'New loop request',
      body: 'Riviera asked you to caddie for Gil Golfer, Sat, Jul 10, 7:10 AM. Respond by 12:30 PM.',
      data: { type: 'booking.assigned' },
    });
    expect(bookingMessage('reassigned', moved).body).toBe(
      'Riviera moved your round, Sat, Jul 10, 7:10 AM at Riviera, to Bagger Vance. Waiting for them to accept.',
    );
    expect(bookingMessage('unassigned', moved)).toMatchObject({
      title: 'Loop reassigned',
      body: 'Riviera moved Gil Golfer’s round, Sat, Jul 10, 7:10 AM, to another caddie. You’re no longer on it.',
    });
  });
});

/** Another caddie on the club's roster, free for the same round. */
async function otherCaddie(s: Scenario, n = 1) {
  const u = await newUser();
  const [c] = await db()
    .insert(caddies)
    .values({ name: 'Carl Spackler', yearsExperience: 3, userId: u.userId })
    .returning();
  await db()
    .insert(caddieAffiliations)
    .values({ caddieId: c!.id, clubId: s.club.id, status: 'approved' });
  await db()
    .insert(availabilities)
    .values({
      caddieId: c!.id,
      clubId: s.club.id,
      startAt: at('2027-03-06T07:00:00-05:00'),
      endAt: at('2027-03-06T13:00:00-05:00'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
  return { ...c!, token: u.token, userId: u.userId, devices: await devices(u.token, n) };
}

const reassign = (s: Scenario, id: string, caddieId: string) =>
  request(app)
    .post(`/bookings/${id}/reassign`)
    .auth(s.club.token, { type: 'bearer' })
    .send({ caddieId });

describe('club reassign (BE-20)', () => {
  /** A booking through the API, its own pushes already flushed. */
  async function booked(s: Scenario, confirm: boolean) {
    const id = (await requestBooking(s)).body.id as string;
    if (confirm) expect((await act(s.caddie.token, id, 'accept')).status).toBe(200);
    await notifier.idle();
    push.sent.length = 0;
    logLines.length = 0;
    return id;
  }
  const byType = () => Object.fromEntries(push.sent.map((p) => [p.message.data.type, p] as const));

  it.each([
    ['requested', false],
    ['confirmed', true],
  ] as const)(
    'from %s: new caddie must accept, golfer and previous caddie are told',
    async (_from, confirm) => {
      const s = await scenario();
      const id = await booked(s, confirm);
      const next = await otherCaddie(s, 2);

      const res = await reassign(s, id, next.id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'requested', caddie: { id: next.id } });
      await notifier.idle();

      expect(push.sent).toHaveLength(3);
      const pushes = byType();
      expect(pushes['booking.assigned']).toMatchObject({
        tokens: next.devices,
        message: {
          title: 'New loop request',
          body: expect.stringMatching(
            /^Pine Valley asked you to caddie for Gil Golfer, Sat, Mar 13, 8:00 AM\. Respond by /,
          ),
          data: { bookingId: id, status: 'requested' },
        },
      });
      expect(pushes['booking.reassigned']).toMatchObject({
        tokens: s.golfer.devices,
        message: { title: 'Caddie changed', body: expect.stringContaining('to Carl Spackler.') },
      });
      expect(pushes['booking.unassigned']).toMatchObject({
        tokens: s.caddie.devices,
        message: { title: 'Loop reassigned' },
      });
    },
  );

  it('repeating the same reassign changes nothing and sends nothing', async () => {
    const s = await scenario();
    const id = await booked(s, false);
    const next = await otherCaddie(s);
    expect((await reassign(s, id, next.id)).status).toBe(200);
    await notifier.idle();
    push.sent.length = 0;

    expect((await reassign(s, id, next.id)).status).toBe(200);
    await notifier.idle();
    expect(push.sent).toEqual([]);
  });

  it('a refused reassign sends nothing', async () => {
    const s = await scenario();
    const id = await booked(s, true);
    // Confirmed with this caddie already: 409 caddie_already_assigned.
    expect((await reassign(s, id, s.caddie.id)).status).toBe(409);
    await notifier.idle();
    expect(push.sent).toEqual([]);
  });

  it('one push failing doesn’t stop the others, and the reassign still returns 200', async () => {
    const s = await scenario();
    const id = await booked(s, false);
    const next = await otherCaddie(s);
    push.state.failNext = new Error('FCM is down');

    const res = await reassign(s, id, next.id);
    expect(res.status).toBe(200);
    await notifier.idle();

    expect(push.sent).toHaveLength(2);
    const failed = logLines.filter((l) => l.message === 'push failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ severity: 'ERROR', bookingId: id });
    const [row] = await db().select().from(bookings).where(eq(bookings.id, id));
    expect(row!.caddieId).toBe(next.id);
  });
});
