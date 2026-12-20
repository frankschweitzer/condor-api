import { eq, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bookings,
  caddies,
  clubs,
  golfers,
  reviews,
  users,
  caddieHoldingStatuses,
} from '../src/db/schema/index.js';
import { errorHandler } from '../src/middleware/errors.js';
import { bookingInsertSchema, reviewInsertSchema, serverOwned } from '../src/db/zod.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let n = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
});

afterAll(async () => {
  await testDb?.destroy();
});

const OVERLAP = { code: '23P01', constraint: 'bookings_no_caddie_overlap' };

type PgError = { code: string; constraint?: string };

/** Postgres error from a rejected query (Drizzle wraps it in .cause; raw pg doesn't). */
async function pgError(p: Promise<unknown>): Promise<PgError> {
  try {
    await p;
  } catch (err) {
    const e = err as PgError & { cause?: PgError };
    return e.cause ?? e;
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

async function newGolfer() {
  const user = await newUser();
  const [golfer] = await testDb.db
    .insert(golfers)
    .values({ userId: user.id, name: 'G', zipcode: '94110' })
    .returning();
  return golfer!;
}

async function newCaddie() {
  const user = await newUser();
  const [caddie] = await testDb.db
    .insert(caddies)
    .values({ userId: user.id, name: 'C' })
    .returning();
  return caddie!;
}

/** A club, a golfer and a caddie to book. */
async function fixture() {
  return { club: await newClub(), golfer: await newGolfer(), caddie: await newCaddie() };
}

const at = (hhmm: string) => new Date(`2027-06-01T${hhmm}:00Z`);

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Status = (typeof bookings.$inferInsert)['status'];

/** Values for a booking from `from` to `to` (HH:MM, UTC) on a fixed day. */
function slot(f: Fixture, from: string, to: string, status?: Status) {
  return {
    clubId: f.club.id,
    golferId: f.golfer.id,
    caddieId: f.caddie.id,
    teeTime: at(from),
    endsAt: at(to),
    ...(status && { status }),
  };
}

describe('bookings', () => {
  it('defaults to a requested single-player booking', async () => {
    const f = await fixture();
    const [b] = await testDb.db
      .insert(bookings)
      .values(slot(f, '08:00', '12:30'))
      .returning();
    expect(b).toMatchObject({
      status: 'requested',
      players: 1,
      suggestedRateCents: null,
      notes: null,
      expiresAt: null,
    });
    expect(b!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b!.teeTime).toEqual(at('08:00'));
    expect(b!.createdAt).toBeInstanceOf(Date);
    expect(b!.updatedAt).toBeInstanceOf(Date);
  });

  it('rejects an unknown status', async () => {
    const f = await fixture();
    const err = await pgError(
      testDb.db.execute(
        sql`insert into bookings (club_id, golfer_id, caddie_id, tee_time, ends_at, status)
            values (${f.club.id}, ${f.golfer.id}, ${f.caddie.id}, now(), now() + interval '4 hours', 'pending')`,
      ),
    );
    expect(err.code).toBe('22P02');
  });

  it('checks ends_at, players and rate', async () => {
    const f = await fixture();
    const backwards = await pgError(testDb.db.insert(bookings).values(slot(f, '10:00', '09:00')));
    expect(backwards).toMatchObject({ code: '23514', constraint: 'bookings_ends_after_tee_time' });
    const empty = await pgError(testDb.db.insert(bookings).values(slot(f, '10:00', '10:00')));
    expect(empty).toMatchObject({ code: '23514', constraint: 'bookings_ends_after_tee_time' });
    for (const players of [0, 5]) {
      const err = await pgError(
        testDb.db.insert(bookings).values({ ...slot(f, '06:00', '07:00'), players }),
      );
      expect(err).toMatchObject({ code: '23514', constraint: 'bookings_players_range' });
    }
    const rate = await pgError(
      testDb.db.insert(bookings).values({ ...slot(f, '06:00', '07:00'), suggestedRateCents: -1 }),
    );
    expect(rate).toMatchObject({ code: '23514', constraint: 'bookings_rate_nonnegative' });
  });

  it('refuses to delete a club, golfer or caddie that has a booking', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    const cases = [
      [testDb.db.delete(clubs).where(eq(clubs.id, f.club.id)), 'bookings_club_id_clubs_id_fk'],
      [
        testDb.db.delete(golfers).where(eq(golfers.id, f.golfer.id)),
        'bookings_golfer_id_golfers_id_fk',
      ],
      [
        testDb.db.delete(caddies).where(eq(caddies.id, f.caddie.id)),
        'bookings_caddie_id_caddies_id_fk',
      ],
    ] as const;
    for (const [query, constraint] of cases) {
      expect(await pgError(query)).toMatchObject({ code: '23503', constraint });
    }
    // Deleting the caddie's user would cascade to the caddie, so it's refused too.
    const u = await pgError(testDb.db.delete(users).where(eq(users.id, f.caddie.userId)));
    expect(u.code).toBe('23503');
  });

  it('loads bookings through relations', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    const found = await testDb.db.query.caddies.findFirst({
      where: eq(caddies.id, f.caddie.id),
      with: { bookings: { with: { club: true, golfer: true } } },
    });
    expect(found?.bookings).toHaveLength(1);
    expect(found?.bookings[0]?.club.id).toBe(f.club.id);
    expect(found?.bookings[0]?.golfer.id).toBe(f.golfer.id);
  });
});

describe('no double-booking (bookings_no_caddie_overlap)', () => {
  it('rejects an overlapping booking for the same caddie', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    // Overlap at the end, at the start, contained, and containing.
    for (const [from, to] of [
      ['12:00', '16:00'],
      ['07:00', '08:01'],
      ['09:00', '10:00'],
      ['07:00', '13:00'],
    ] as const) {
      expect(await pgError(testDb.db.insert(bookings).values(slot(f, from, to)))).toMatchObject(
        OVERLAP,
      );
    }
  });

  it('blocks across clubs and golfers: the hold is on the caddie', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    const other = { ...f, club: await newClub(), golfer: await newGolfer() };
    expect(
      await pgError(testDb.db.insert(bookings).values(slot(other, '10:00', '14:30'))),
    ).toMatchObject(OVERLAP);
  });

  it('allows back-to-back and non-overlapping bookings', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    // [tee_time, ends_at) is half-open: a loop can start exactly when the last one ends.
    await testDb.db.insert(bookings).values(slot(f, '12:30', '17:00'));
    await testDb.db.insert(bookings).values(slot(f, '05:00', '08:00'));
    const rows = await testDb.db.select().from(bookings).where(eq(bookings.caddieId, f.caddie.id));
    expect(rows).toHaveLength(3);
  });

  it('lets two caddies work the same tee time', async () => {
    const f = await fixture();
    const g = { ...f, caddie: await newCaddie() };
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    await testDb.db.insert(bookings).values(slot(g, '08:00', '12:30'));
  });

  it('only requested, confirmed and checked_in bookings hold the caddie', async () => {
    expect(caddieHoldingStatuses).toEqual(['requested', 'confirmed', 'checked_in']);
    for (const status of caddieHoldingStatuses) {
      const f = await fixture();
      await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30', status));
      expect(await pgError(testDb.db.insert(bookings).values(slot(f, '09:00', '13:00')))).toEqual(
        expect.objectContaining(OVERLAP),
      );
    }
    for (const status of ['declined', 'cancelled', 'completed', 'no_show'] as const) {
      const f = await fixture();
      await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30', status));
      await testDb.db.insert(bookings).values(slot(f, '09:00', '13:00'));
    }
  });

  it('frees the slot when a booking is declined, and re-checks on reactivation', async () => {
    const f = await fixture();
    const [first] = await testDb.db
      .insert(bookings)
      .values(slot(f, '08:00', '12:30'))
      .returning();
    await testDb.db.update(bookings).set({ status: 'declined' }).where(eq(bookings.id, first!.id));
    await testDb.db.insert(bookings).values(slot(f, '09:00', '13:00'));
    // Moving the declined booking back to a holding status must clash.
    const err = await pgError(
      testDb.db.update(bookings).set({ status: 'requested' }).where(eq(bookings.id, first!.id)),
    );
    expect(err).toMatchObject(OVERLAP);
  });

  it('surfaces as HTTP 409 through the error handler', async () => {
    const f = await fixture();
    await testDb.db.insert(bookings).values(slot(f, '08:00', '12:30'));
    const app = express();
    app.post('/book', async (_req, res) => {
      await testDb.db.insert(bookings).values(slot(f, '10:00', '14:30'));
      res.status(201).end();
    });
    app.use(errorHandler);
    const res = await request(app).post('/book');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: { code: 'caddie_unavailable', message: 'Caddie is not available for that time' },
    });
  });

  it('rejects the second of two concurrent transactions', async () => {
    const f = await fixture();
    const a = await testDb.pool.connect();
    const b = await testDb.pool.connect();
    const insert = (from: string, to: string) =>
      `insert into bookings (club_id, golfer_id, caddie_id, tee_time, ends_at)
       values ('${f.club.id}', '${f.golfer.id}', '${f.caddie.id}', '${at(from).toISOString()}', '${at(to).toISOString()}')`;
    try {
      await a.query('begin');
      await b.query('begin');
      await a.query(insert('08:00', '12:30'));
      // b can't see a's uncommitted row, so it has to wait on it rather than pass.
      const second = b.query(insert('10:00', '14:30')).then(
        () => null,
        (err: PgError) => err,
      );
      await waitForLockWait();
      await a.query('commit');
      expect(await second).toMatchObject(OVERLAP);
      await b.query('rollback');
    } finally {
      a.release();
      b.release();
    }
    const rows = await testDb.db.select().from(bookings).where(eq(bookings.caddieId, f.caddie.id));
    expect(rows).toHaveLength(1);
  });

  // Racing inserts against the exclusion constraint can briefly wait on each
  // other until Postgres's deadlock check (deadlock_timeout, 1s) sorts them out.
  // The outcome is always one winner, but on a slow CI runner a few of those
  // 1s waits in a row exceed Vitest's 5s default, so give this test room.
  it('lets exactly one of many racing inserts win', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        testDb.db.insert(bookings).values(slot(f, `08:0${i}`, `12:3${i}`)),
      ),
    );
    const failed = results.filter((r) => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // A loser either sees the winner's row (23P01) or is the victim Postgres's
    // deadlock check picks while the inserts wait on each other (40P01).
    for (const r of failed) {
      const cause = (r.reason as { cause: PgError }).cause;
      if (cause.code !== '40P01') expect(cause).toMatchObject(OVERLAP);
    }
  });
});

/** Wait until some backend in the test database is blocked on a lock. */
async function waitForLockWait() {
  for (let i = 0; i < 100; i++) {
    const { rows } = await testDb.pool.query(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('second insert never waited on the first');
}

describe('reviews', () => {
  async function newBooking() {
    const f = await fixture();
    const [b] = await testDb.db
      .insert(bookings)
      .values(slot(f, '08:00', '12:30', 'completed'))
      .returning();
    return b!;
  }

  it('stores one review per author per booking', async () => {
    const booking = await newBooking();
    const [r] = await testDb.db
      .insert(reviews)
      .values({ bookingId: booking.id, author: 'golfer', rating: 5, comment: 'Great reads' })
      .returning();
    expect(r).toMatchObject({ author: 'golfer', rating: 5, comment: 'Great reads' });
    expect(r!.createdAt).toBeInstanceOf(Date);
    // The caddie can review the same booking.
    await testDb.db.insert(reviews).values({ bookingId: booking.id, author: 'caddie', rating: 4 });
    const dup = await pgError(
      testDb.db.insert(reviews).values({ bookingId: booking.id, author: 'golfer', rating: 1 }),
    );
    expect(dup).toMatchObject({ code: '23505', constraint: 'reviews_booking_author_unique' });
  });

  it('keeps ratings between 1 and 5', async () => {
    const booking = await newBooking();
    for (const rating of [0, 6]) {
      const err = await pgError(
        testDb.db.insert(reviews).values({ bookingId: booking.id, author: 'golfer', rating }),
      );
      expect(err).toMatchObject({ code: '23514', constraint: 'reviews_rating_range' });
    }
  });

  it('rejects an unknown author', async () => {
    const booking = await newBooking();
    const err = await pgError(
      testDb.db.execute(
        sql`insert into reviews (booking_id, author, rating) values (${booking.id}, 'club', 3)`,
      ),
    );
    expect(err.code).toBe('22P02');
  });

  it('refuses to delete a reviewed booking', async () => {
    const booking = await newBooking();
    await testDb.db.insert(reviews).values({ bookingId: booking.id, author: 'golfer', rating: 5 });
    const err = await pgError(testDb.db.delete(bookings).where(eq(bookings.id, booking.id)));
    expect(err).toMatchObject({ code: '23503', constraint: 'reviews_booking_id_bookings_id_fk' });
  });

  it('loads reviews through relations', async () => {
    const booking = await newBooking();
    await testDb.db.insert(reviews).values({ bookingId: booking.id, author: 'caddie', rating: 3 });
    const found = await testDb.db.query.bookings.findFirst({
      where: eq(bookings.id, booking.id),
      with: { reviews: true },
    });
    expect(found?.reviews.map((r) => r.author)).toEqual(['caddie']);
  });
});

describe('booking and review Zod schemas', () => {
  const uuid = '3f1e7a52-8a7b-4c33-9a43-5d6b1c2e9f10';
  const booking = {
    clubId: uuid,
    golferId: uuid,
    caddieId: uuid,
    teeTime: at('08:00'),
    endsAt: at('12:30'),
  };

  it('validates bookings', () => {
    expect(bookingInsertSchema.parse(booking)).toEqual(booking);
    expect(bookingInsertSchema.parse({ ...booking, players: 4, suggestedRateCents: 0 })).toEqual({
      ...booking,
      players: 4,
      suggestedRateCents: 0,
    });
    for (const bad of [
      { players: 0 },
      { players: 5 },
      { players: 1.5 },
      { suggestedRateCents: -1 },
      { status: 'pending' },
      { notes: 'x'.repeat(1001) },
    ]) {
      expect(bookingInsertSchema.safeParse({ ...booking, ...bad }).success).toBe(false);
    }
    expect(bookingInsertSchema.safeParse({ ...booking, teeTime: 'tomorrow' }).success).toBe(false);
    const body = bookingInsertSchema.omit(serverOwned);
    expect(Object.keys(body.shape)).not.toContain('id');
  });

  it('validates reviews', () => {
    const review = { bookingId: uuid, author: 'golfer' as const, rating: 5 };
    expect(reviewInsertSchema.parse(review)).toEqual(review);
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, { author: 'club' }]) {
      expect(reviewInsertSchema.safeParse({ ...review, ...bad }).success).toBe(false);
    }
    expect(reviewInsertSchema.safeParse({ bookingId: uuid, rating: 5 }).success).toBe(false);
  });
});
