import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createGoogleOidcVerifier } from '../src/auth/google-oidc.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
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
import { autoCompleteBookings } from '../src/jobs/sweep/auto-complete.js';
import { createLogger } from '../src/logger.js';
import {
  bookingTransitions,
  CHECK_IN_OPENS_MINUTES,
  lifecycleActions,
} from '../src/services/booking-transitions.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// BE-21: check-in / complete / no-show, the auto-complete sweep step, and
// exactly-once loop counting.

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};
const log = createLogger({ level: 'silent' });

const db = () => testDb.db;
const MIN = 60_000;
const minutesFromNow = (m: number) => new Date(Date.now() + m * MIN);
type Status = (typeof bookingStatus.enumValues)[number];
type LifecycleAction = (typeof lifecycleActions)[number];

// ---- OIDC for /internal/jobs/sweep (same approach as job-auth.test.ts) ----
const AUDIENCE = 'https://condor-api-test.run.app';
const INVOKER = 'condor-jobs-invoker@condor-test.iam.gserviceaccount.com';
const KID = 'be21-key';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certs = { [KID]: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const b64url = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
function invokerToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: 'RS256', typ: 'JWT', kid: KID });
  const payload = b64url({
    iss: 'https://accounts.google.com',
    aud: AUDIENCE,
    sub: '1',
    email: INVOKER,
    email_verified: true,
    iat: now,
    exp: now + 3600,
  });
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

// ---- Fixtures ----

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
  return { ...club!, token, userId };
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

/** A club, its member golfer, and an approved caddie (loops_completed 0). */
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
  return { club, golfer, caddie };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

/**
 * A booking written directly. Default: tee time 30 min ago (check-in open,
 * no-show allowed), hold ending in 4 h (not yet due for auto-complete).
 */
async function bookingIn(
  s: Scenario,
  status: Status,
  { teeInMinutes = -30, endsInMinutes = 240 } = {},
) {
  const [b] = await db()
    .insert(bookings)
    .values({
      clubId: s.club.id,
      golferId: s.golfer.id,
      caddieId: s.caddie.id,
      teeTime: minutesFromNow(teeInMinutes),
      endsAt: minutesFromNow(endsInMinutes),
      status,
    })
    .returning();
  return b!;
}

const paths: Record<LifecycleAction, string> = {
  check_in: 'check-in',
  complete: 'complete',
  no_show: 'no-show',
};
const act = (token: string | null, id: string, action: LifecycleAction) => {
  const r = request(app).post(`/bookings/${id}/${paths[action]}`);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};
const statusOf = async (id: string) =>
  (await db().select().from(bookings).where(eq(bookings.id, id)))[0]!.status;
const loopsOf = async (s: Scenario) =>
  (
    await db()
      .select()
      .from(caddieAffiliations)
      .where(
        and(eq(caddieAffiliations.caddieId, s.caddie.id), eq(caddieAffiliations.clubId, s.club.id)),
      )
  )[0]!.loopsCompleted;
/** First actor of each action, as a token. */
const actorToken = (s: Scenario, action: LifecycleAction) =>
  ({ caddie: s.caddie.token, golfer: s.golfer.token, club: s.club.token })[
    bookingTransitions[action].actors[0]
  ];

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
    jobs: {
      verifier: createGoogleOidcVerifier({ audience: AUDIENCE, certs: async () => certs }),
      invokerEmail: INVOKER,
    },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('lifecycle table', () => {
  it('check_in / complete / no_show rules', () => {
    expect(bookingTransitions.check_in).toEqual({
      actors: ['caddie'],
      from: ['confirmed'],
      to: 'checked_in',
    });
    expect(bookingTransitions.complete).toEqual({
      actors: ['caddie', 'golfer'],
      from: ['checked_in'],
      to: 'completed',
    });
    expect(bookingTransitions.no_show).toEqual({
      actors: ['golfer', 'club'],
      from: ['confirmed'],
      to: 'no_show',
    });
    // checked_in keeps holding the caddie; the end states free them.
    expect(caddieHoldingStatuses).toContain('checked_in');
    expect(caddieHoldingStatuses).not.toContain('completed');
    expect(caddieHoldingStatuses).not.toContain('no_show');
  });
});

describe('every lifecycle action from every status (as an allowed actor)', () => {
  const cases = lifecycleActions.flatMap((action) =>
    bookingStatus.enumValues.map((status) => [action, status] as const),
  );

  it.each(cases)('%s from %s', async (action, status) => {
    const rule = bookingTransitions[action];
    const s = await scenario();
    const b = await bookingIn(s, status);
    const res = await act(actorToken(s, action), b.id, action);

    if ((rule.from as readonly Status[]).includes(status)) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: b.id, status: rule.to });
      expect(await statusOf(b.id)).toBe(rule.to);
    } else if (status === rule.to) {
      expect(res.status).toBe(200); // safe retry
      expect(res.body.updatedAt).toBe(b.updatedAt.toISOString());
    } else {
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'invalid_transition',
        details: { action, status },
      });
      expect(await statusOf(b.id)).toBe(status);
    }
    // Only a real move into `completed` counts a loop.
    const counted = action === 'complete' && status === 'checked_in' ? 1 : 0;
    expect(await loopsOf(s)).toBe(counted);
  });
});

describe('happy path: confirmed → checked_in → completed', () => {
  it('caddie checks in, golfer completes, one loop counted', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');

    const checkIn = await act(s.caddie.token, b.id, 'check_in');
    expect(checkIn.status).toBe(200);
    expect(checkIn.body).toMatchObject({ status: 'checked_in', caddie: { id: s.caddie.id } });

    const done = await act(s.golfer.token, b.id, 'complete');
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('completed');
    expect(await loopsOf(s)).toBe(1);

    // Completing again (either side) is a no-op and doesn't count twice.
    expect((await act(s.caddie.token, b.id, 'complete')).status).toBe(200);
    expect((await act(s.golfer.token, b.id, 'complete')).status).toBe(200);
    expect(await loopsOf(s)).toBe(1);
  });

  it('the caddie can complete too', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'checked_in');
    const res = await act(s.caddie.token, b.id, 'complete');
    expect(res.status).toBe(200);
    expect(await loopsOf(s)).toBe(1);
  });

  it('no-show by the golfer or the club', async () => {
    for (const who of ['golfer', 'club'] as const) {
      const s = await scenario();
      const b = await bookingIn(s, 'confirmed');
      const res = await act(s[who].token, b.id, 'no_show');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('no_show');
      expect(await loopsOf(s)).toBe(0);
    }
  });

  it('loops add up per caddie and club', async () => {
    const s = await scenario();
    const first = await bookingIn(s, 'checked_in', { teeInMinutes: -600, endsInMinutes: -300 });
    const second = await bookingIn(s, 'checked_in');
    await act(s.caddie.token, first.id, 'complete');
    await act(s.golfer.token, second.id, 'complete');
    expect(await loopsOf(s)).toBe(2);
  });
});

describe('time guards', () => {
  it(`check-in opens ${CHECK_IN_OPENS_MINUTES} min before the tee time`, async () => {
    const s = await scenario();
    const early = await bookingIn(s, 'confirmed', {
      teeInMinutes: CHECK_IN_OPENS_MINUTES + 30,
      endsInMinutes: CHECK_IN_OPENS_MINUTES + 400,
    });
    const res = await act(s.caddie.token, early.id, 'check_in');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('check_in_not_open');
    expect(await statusOf(early.id)).toBe('confirmed');

    const s2 = await scenario();
    const open = await bookingIn(s2, 'confirmed', {
      teeInMinutes: CHECK_IN_OPENS_MINUTES - 10,
      endsInMinutes: 400,
    });
    expect((await act(s2.caddie.token, open.id, 'check_in')).status).toBe(200);
  });

  it('no-show only once the tee time has come', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed', { teeInMinutes: 30, endsInMinutes: 400 });
    const res = await act(s.golfer.token, b.id, 'no_show');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('tee_time_not_reached');
    expect(await statusOf(b.id)).toBe('confirmed');
  });
});

describe('who may act', () => {
  it('check-in: only the booking’s caddie', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');

    expect((await act(null, b.id, 'check_in')).status).toBe(401);
    // No caddie profile: the golfer, the club → 403 from the role check.
    for (const token of [s.golfer.token, s.club.token]) {
      expect((await act(token, b.id, 'check_in')).status).toBe(403);
    }
    // Another caddie: can't see it.
    const other = await scenario();
    const res = await act(other.caddie.token, b.id, 'check_in');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('booking_not_found');
    // The booking's golfer who also has a caddie profile.
    await newCaddie({ token: s.golfer.token, userId: s.golfer.userId });
    const sameUser = await act(s.golfer.token, b.id, 'check_in');
    expect(sameUser.status).toBe(403);
    expect(sameUser.body.error).toMatchObject({
      code: 'booking_action_forbidden',
      details: { action: 'check_in', actors: ['caddie'] },
    });
    expect(await statusOf(b.id)).toBe('confirmed');
  });

  it('complete: the booking’s caddie or golfer, never the club', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'checked_in');

    expect((await act(null, b.id, 'complete')).status).toBe(401);
    expect((await act(s.club.token, b.id, 'complete')).status).toBe(403);
    const other = await scenario();
    for (const token of [other.caddie.token, other.golfer.token]) {
      const res = await act(token, b.id, 'complete');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('booking_not_found');
    }
    // The club’s user who is also a golfer (not this booking’s): 403, seen as the club.
    await newGolfer({ token: s.club.token, userId: s.club.userId });
    const clubAsGolfer = await act(s.club.token, b.id, 'complete');
    expect(clubAsGolfer.status).toBe(403);
    expect(clubAsGolfer.body.error).toMatchObject({
      code: 'booking_action_forbidden',
      details: { action: 'complete', actors: ['caddie', 'golfer'] },
    });
    expect(await statusOf(b.id)).toBe('checked_in');
    expect(await loopsOf(s)).toBe(0);
  });

  it('no-show: the booking’s golfer or club, never the caddie', async () => {
    const s = await scenario();
    const b = await bookingIn(s, 'confirmed');

    expect((await act(null, b.id, 'no_show')).status).toBe(401);
    expect((await act(s.caddie.token, b.id, 'no_show')).status).toBe(403);
    const other = await scenario();
    for (const token of [other.golfer.token, other.club.token]) {
      const res = await act(token, b.id, 'no_show');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('booking_not_found');
    }
    // The booking's caddie who is also a golfer.
    await newGolfer({ token: s.caddie.token, userId: s.caddie.userId });
    const sameUser = await act(s.caddie.token, b.id, 'no_show');
    expect(sameUser.status).toBe(403);
    expect(sameUser.body.error.code).toBe('booking_action_forbidden');
    expect(await statusOf(b.id)).toBe('confirmed');
  });

  it('404 for an unknown booking, 400 for a bad id', async () => {
    const s = await scenario();
    expect((await act(s.caddie.token, randomUUID(), 'check_in')).status).toBe(404);
    expect((await act(s.caddie.token, 'nope', 'check_in')).status).toBe(400);
  });
});

describe('auto-complete sweep step', () => {
  it('completes checked_in bookings past ends_at, once, and nothing else', async () => {
    const s = await scenario();
    const due = await bookingIn(s, 'checked_in', { teeInMinutes: -400, endsInMinutes: -60 });
    const notYet = await bookingIn(s, 'checked_in', { teeInMinutes: -30, endsInMinutes: 240 });
    const s2 = await scenario();
    const confirmedPast = await bookingIn(s2, 'confirmed', {
      teeInMinutes: -400,
      endsInMinutes: -1,
    });

    const { completed } = await autoCompleteBookings(db(), log);
    expect(completed).toContain(due.id);
    expect(completed).not.toContain(notYet.id);
    expect(completed).not.toContain(confirmedPast.id);
    expect(await statusOf(due.id)).toBe('completed');
    expect(await statusOf(notYet.id)).toBe('checked_in');
    expect(await statusOf(confirmedPast.id)).toBe('confirmed');
    expect(await loopsOf(s)).toBe(1);

    // Re-running (a retried sweep) changes nothing.
    expect((await autoCompleteBookings(db(), log)).completed).not.toContain(due.id);
    expect(await loopsOf(s)).toBe(1);
    // A user completing after the sweep: 200 no-op, still one loop.
    const late = await act(s.caddie.token, due.id, 'complete');
    expect(late.status).toBe(200);
    expect(late.body.status).toBe('completed');
    expect(await loopsOf(s)).toBe(1);
  });

  it('runs from POST /internal/jobs/sweep', async () => {
    const s = await scenario();
    const due = await bookingIn(s, 'checked_in', { teeInMinutes: -400, endsInMinutes: -5 });
    const res = await request(app)
      .post('/internal/jobs/sweep')
      .set('Authorization', `Bearer ${invokerToken()}`);
    expect(res.status).toBe(204);
    expect(await statusOf(due.id)).toBe('completed');
    expect(await loopsOf(s)).toBe(1);
  });

  it('still needs the invoker token', async () => {
    const s = await scenario();
    const due = await bookingIn(s, 'checked_in', { teeInMinutes: -400, endsInMinutes: -5 });
    expect((await request(app).post('/internal/jobs/sweep')).status).toBe(401);
    expect(await statusOf(due.id)).toBe('checked_in');
  });
});

describe('loop counts are exactly-once under races (acceptance)', () => {
  it('a user completing and the sweep completing, held mid-transaction', async () => {
    // Deterministic interleaving: a "user" transaction moves the booking to
    // completed and credits the loop but hasn't committed; the sweep then
    // blocks on the row, re-checks status after the commit, and skips it.
    const s = await scenario();
    const b = await bookingIn(s, 'checked_in', { teeInMinutes: -400, endsInMinutes: -1 });
    const client = await testDb.pool.connect();
    try {
      await client.query('BEGIN');
      const moved = await client.query(
        `UPDATE bookings SET status = 'completed' WHERE id = $1 AND status = 'checked_in' RETURNING id`,
        [b.id],
      );
      expect(moved.rowCount).toBe(1);
      await client.query(
        `UPDATE caddie_affiliations SET loops_completed = loops_completed + 1
           WHERE caddie_id = $1 AND club_id = $2`,
        [s.caddie.id, s.club.id],
      );
      const sweep = autoCompleteBookings(db(), log);
      await new Promise((r) => setTimeout(r, 200)); // let the sweep reach the row lock
      await client.query('COMMIT');
      const { completed } = await sweep;
      expect(completed).not.toContain(b.id);
    } finally {
      client.release();
    }
    expect(await statusOf(b.id)).toBe('completed');
    expect(await loopsOf(s)).toBe(1);
  });

  it('many bookings: users (both sides) and two sweeps all at once', async () => {
    for (let round = 0; round < 3; round++) {
      const s = await scenario();
      const N = 8;
      // One caddie, non-overlapping past loops, all due for auto-complete.
      const due = [];
      for (let i = 0; i < N; i++) {
        due.push(
          await bookingIn(s, 'checked_in', {
            teeInMinutes: -(i + 1) * 600,
            endsInMinutes: -(i + 1) * 600 + 300,
          }),
        );
      }
      const results = await Promise.all([
        autoCompleteBookings(db(), log),
        ...due.map((b, i) => act(i % 2 ? s.golfer.token : s.caddie.token, b.id, 'complete')),
        autoCompleteBookings(db(), log),
        ...due.map((b) => act(s.caddie.token, b.id, 'complete')),
      ]);
      for (const r of results) {
        if ('status' in r) {
          expect(r.status).toBe(200);
          expect(r.body.status).toBe('completed');
        }
      }
      for (const b of due) expect(await statusOf(b.id)).toBe('completed');
      expect(await loopsOf(s)).toBe(N);
    }
  });
});
