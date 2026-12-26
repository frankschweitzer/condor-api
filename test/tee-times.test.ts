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
import { isOfferedTeeTime, teeSlotMinutes } from '../src/services/tee-times.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// BE-28: golfers can only book the club's tee times, checked on create only.

const at = (iso: string) => new Date(iso);
const defaults = { firstTeeMinutes: 480, lastTeeMinutes: 960, teeIntervalMinutes: 10 };

describe('teeSlotMinutes', () => {
  it('runs from the first tee to the last one at or before the last tee', () => {
    const slots = teeSlotMinutes(defaults);
    expect(slots).toHaveLength(49);
    expect([slots[0], slots[1], slots.at(-1)]).toEqual([480, 490, 960]);
    expect(teeSlotMinutes({ ...defaults, lastTeeMinutes: 505 })).toEqual([480, 490, 500]);
    expect(teeSlotMinutes({ ...defaults, lastTeeMinutes: 480 })).toEqual([480]);
  });
});

describe('isOfferedTeeTime', () => {
  const ny = { ...defaults, timezone: 'America/New_York' };

  it.each([
    ['first tee', '2027-03-13T08:00:00-05:00', true],
    ['on the interval', '2027-03-13T11:10:00-05:00', true],
    ['last tee', '2027-03-13T16:00:00-05:00', true],
    ['off the interval', '2027-03-13T08:05:00-05:00', false],
    ['one interval before the first', '2027-03-13T07:50:00-05:00', false],
    ['one interval after the last', '2027-03-13T16:10:00-05:00', false],
    ['with seconds', '2027-03-13T08:10:01-05:00', false],
    ['with milliseconds', '2027-03-13T08:10:00.001-05:00', false],
  ])('%s: %s → %s', (_name, iso, offered) => {
    expect(isOfferedTeeTime(at(iso), ny)).toBe(offered);
  });

  it('follows the wall clock on DST days themselves', () => {
    // Mar 14 2027 is 23h long in New York, Nov 7 is 25h: 8:00 AM both days.
    expect(isOfferedTeeTime(at('2027-03-14T12:00:00Z'), ny)).toBe(true);
    expect(isOfferedTeeTime(at('2027-03-14T11:00:00Z'), ny)).toBe(false);
    expect(isOfferedTeeTime(at('2027-11-07T13:00:00Z'), ny)).toBe(true);
    expect(isOfferedTeeTime(at('2027-11-07T12:00:00Z'), ny)).toBe(false);
  });

  it('works in a zone with a part-hour offset', () => {
    const adelaide = { ...ny, teeIntervalMinutes: 60, timezone: 'Australia/Adelaide' };
    expect(isOfferedTeeTime(at('2027-06-12T08:00:00+09:30'), adelaide)).toBe(true);
    expect(isOfferedTeeTime(at('2027-06-12T08:30:00+09:30'), adelaide)).toBe(false);
  });
});

describe('POST /bookings', () => {
  let testDb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  const tokens: Record<string, VerifiedToken> = {};
  const db = () => testDb.db;

  async function newUser() {
    const token = `t-${randomUUID()}`;
    tokens[token] = { uid: token, email: `${token}@example.com` };
    const [user] = await db()
      .insert(users)
      .values({ firebaseUid: token, email: `${token}@example.com` })
      .returning();
    return { token, userId: user!.id };
  }

  async function newCaddie(clubId: string) {
    const u = await newUser();
    const [caddie] = await db()
      .insert(caddies)
      .values({ userId: u.userId, name: 'Bagger Vance', yearsExperience: 7 })
      .returning();
    await db()
      .insert(caddieAffiliations)
      .values({ caddieId: caddie!.id, clubId, status: 'approved' });
    // One window covering every date the tests use, so only the tee time decides.
    await db()
      .insert(availabilities)
      .values({
        caddieId: caddie!.id,
        clubId,
        startAt: new Date(Date.now() - 86_400_000),
        endAt: at('2028-01-01T00:00:00Z'),
      });
    return { token: u.token, id: caddie!.id };
  }

  async function scenario(opts: Partial<typeof clubs.$inferInsert> = {}) {
    const c = await newUser();
    const [club] = await db()
      .insert(clubs)
      .values({
        userId: c.userId,
        name: 'Pine Valley',
        address: '1 Main St',
        zipcode: '08021',
        timezone: 'America/New_York',
        ...opts,
      })
      .returning();
    const g = await newUser();
    const [golfer] = await db()
      .insert(golfers)
      .values({ userId: g.userId, name: 'Gil Golfer', zipcode: '94110' })
      .returning();
    await db()
      .insert(clubMemberships)
      .values({ golferId: golfer!.id, clubId: club!.id, status: 'active' });
    return {
      club: { id: club!.id, token: c.token },
      golfer: { id: golfer!.id, token: g.token },
      caddie: await newCaddie(club!.id),
    };
  }
  type Scenario = Awaited<ReturnType<typeof scenario>>;

  const send = (token: string, method: 'post' | 'patch', path: string, body: object = {}) =>
    request(app)[method](path).auth(token, { type: 'bearer' }).send(body);
  const book = (s: Scenario, teeTime: string) =>
    send(s.golfer.token, 'post', '/bookings', {
      clubId: s.club.id,
      caddieId: s.caddie.id,
      teeTime,
    });

  async function expectNotOffered(s: Scenario, teeTime: string) {
    const res = await book(s, teeTime);
    expect(res.status, teeTime).toBe(422);
    expect(res.body.error.code).toBe('tee_time_not_offered');
    return res;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    app = createApp({
      api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
    });
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('defaults: 8:00 AM to 4:00 PM every 10 minutes; anything else is 422', async () => {
    const s = await scenario();
    for (const time of ['07:50:00', '08:05:00', '16:10:00', '08:10:30', '08:10:00.500']) {
      await expectNotOffered(s, `2027-06-12T${time}-04:00`);
    }
    const res = await expectNotOffered(s, '2027-06-12T03:00:00-04:00');
    expect(res.body.error.details).toEqual({ timezone: 'America/New_York', ...defaults });
    expect(await db().select().from(bookings).where(eq(bookings.clubId, s.club.id))).toEqual([]);

    // One day each, so the caddie is free.
    expect((await book(s, '2027-06-12T08:00:00-04:00')).status).toBe(201);
    expect((await book(s, '2027-06-13T11:10:00-04:00')).status).toBe(201);
    expect((await book(s, '2027-06-14T16:00:00-04:00')).status).toBe(201);
  });

  it('a last tee off the interval: the last slot at or before it is the final one', async () => {
    const s = await scenario({ lastTeeMinutes: 965 }); // 16:05
    await expectNotOffered(s, '2027-06-12T16:05:00-04:00');
    await expectNotOffered(s, '2027-06-12T16:10:00-04:00');
    expect((await book(s, '2027-06-12T16:00:00-04:00')).status).toBe(201);
  });

  it('keeps local hours across a DST change', async () => {
    const s = await scenario(); // New York springs forward on Sun 14 Mar 2027
    // Saturday, EST: 8:00 = 13:00Z.
    await expectNotOffered(s, '2027-03-13T12:00:00Z');
    expect((await book(s, '2027-03-13T13:00:00Z')).status).toBe(201);
    // Sunday, EDT: 8:00 = 12:00Z, 16:00 = 20:00Z.
    await expectNotOffered(s, '2027-03-14T11:00:00Z');
    await expectNotOffered(s, '2027-03-14T21:00:00Z');
    expect((await book(s, '2027-03-14T12:00:00Z')).status).toBe(201);
  });

  describe('after the club changes its tee times', () => {
    const MIN = 60_000;
    const change = async (s: Scenario) => {
      // 3:00 to 3:07 AM every 7 minutes.
      const settings = { firstTeeMinutes: 180, lastTeeMinutes: 187, teeIntervalMinutes: 7 };
      expect((await send(s.club.token, 'patch', '/clubs/me', settings)).status).toBe(200);
    };
    const act = (token: string, id: string, action: string, body?: object) =>
      send(token, 'post', `/bookings/${id}/${action}`, body);

    it('existing bookings are untouched, and a retried request still returns its booking', async () => {
      const s = await scenario();
      const tee = '2027-06-12T08:10:00-04:00';
      const created = await book(s, tee);
      const row = () => db().select().from(bookings).where(eq(bookings.id, created.body.id));
      const before = await row();
      await change(s);
      expect(await row()).toEqual(before);

      const retry = await book(s, tee);
      expect(retry.status).toBe(200);
      expect(retry.body.id).toBe(created.body.id);
      await expectNotOffered(s, '2027-06-13T08:10:00-04:00');
      expect((await book(s, '2027-06-13T03:07:00-04:00')).status).toBe(201);
    });

    it('reassign, accept, decline and cancel still work', async () => {
      const s = await scenario();
      const a = (await book(s, '2027-06-12T08:10:00-04:00')).body.id as string;
      const b = (await book(s, '2027-06-13T08:10:00-04:00')).body.id as string;
      const spare = await newCaddie(s.club.id);
      await change(s);

      const moved = await act(s.club.token, a, 'reassign', { caddieId: spare.id });
      expect(moved.status).toBe(200);
      expect(moved.body).toMatchObject({ status: 'requested', caddieId: spare.id });
      expect((await act(spare.token, a, 'accept')).body.status).toBe('confirmed');
      expect((await act(s.golfer.token, a, 'cancel')).body.status).toBe('cancelled');
      expect((await act(s.caddie.token, b, 'decline')).body.status).toBe('declined');
    });

    it('check-in, complete and no-show still work', async () => {
      const s = await scenario();
      const confirmed = async (teeOffset: number, endOffset: number) => {
        // Seconds past the minute: never on a slot.
        const now = Math.floor(Date.now() / MIN) * MIN + 1000;
        const [b] = await db()
          .insert(bookings)
          .values({
            clubId: s.club.id,
            golferId: s.golfer.id,
            caddieId: s.caddie.id,
            teeTime: new Date(now + teeOffset * MIN),
            endsAt: new Date(now + endOffset * MIN),
            status: 'confirmed',
          })
          .returning();
        return b!.id;
      };
      const played = await confirmed(-30, 240);
      await change(s);
      expect((await act(s.caddie.token, played, 'check-in')).body.status).toBe('checked_in');
      expect((await act(s.caddie.token, played, 'complete')).body.status).toBe('completed');
      const missed = await confirmed(-30, 240);
      expect((await act(s.golfer.token, missed, 'no-show')).body.status).toBe('no_show');
    });
  });
});
