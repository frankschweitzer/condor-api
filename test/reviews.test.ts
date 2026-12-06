import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  bookings,
  bookingStatus,
  caddies,
  clubs,
  golfers,
  reviews,
  users,
} from '../src/db/schema/index.js';
import { MAX_REVIEW_COMMENT } from '../src/services/reviews.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};

const db = () => testDb.db;
const at = (iso: string) => new Date(iso);
type Status = (typeof bookingStatus.enumValues)[number];

async function newUser() {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await db()
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com`, phone: '+14155550123' })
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
  return { id: club!.id, token };
}

async function newGolfer(name = 'Gil Golfer') {
  const u = await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId: u.userId, name, zipcode: '94110' })
    .returning();
  return { token: u.token, id: golfer!.id };
}

async function newCaddie() {
  const u = await newUser();
  const [caddie] = await db()
    .insert(caddies)
    .values({ name: 'Bagger Vance', yearsExperience: 7, userId: u.userId })
    .returning();
  return { token: u.token, id: caddie!.id };
}

interface Parties {
  club: { id: string; token: string };
  golfer: { id: string; token: string };
  caddie: { id: string; token: string };
}

async function parties(): Promise<Parties> {
  return { club: await newClub(), golfer: await newGolfer(), caddie: await newCaddie() };
}

let teeOffset = 0;
/** A booking written directly in any status (BE-21's complete endpoint isn't needed). */
async function bookingIn(p: Parties, status: Status = 'completed') {
  // Distinct past tee times, so ordering and overlap never interfere.
  const tee = new Date(at('2026-06-01T08:00:00-04:00').getTime() + teeOffset++ * 86_400_000);
  const [b] = await db()
    .insert(bookings)
    .values({
      clubId: p.club.id,
      golferId: p.golfer.id,
      caddieId: p.caddie.id,
      teeTime: tee,
      endsAt: new Date(tee.getTime() + 5 * 3_600_000),
      status,
    })
    .returning();
  return b!;
}

const review = (token: string | null, bookingId: string, body: unknown) => {
  const r = request(app)
    .post(`/bookings/${bookingId}/reviews`)
    .send(body as object);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};

const listReviews = (token: string, caddieId: string, query: Record<string, unknown> = {}) =>
  request(app).get(`/caddies/${caddieId}/reviews`).query(query).auth(token, { type: 'bearer' });

const caddieRating = async (id: string) => {
  const [c] = await db()
    .select({ avg: caddies.ratingAvg, count: caddies.ratingCount })
    .from(caddies)
    .where(eq(caddies.id, id));
  return c!;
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

describe('POST /bookings/:id/reviews', () => {
  it('golfer → caddie: 201, stored, and the caddie rating updated', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    const res = await review(p.golfer.token, b.id, { rating: 4, comment: '  Great reads  ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      bookingId: b.id,
      author: 'golfer',
      rating: 4,
      comment: 'Great reads',
    });
    expect(res.body.id).toEqual(expect.any(String));
    expect(await caddieRating(p.caddie.id)).toEqual({ avg: 4, count: 1 });
  });

  it('caddie → golfer: 201, and the caddie rating untouched', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    const res = await review(p.caddie.token, b.id, { rating: 2 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ bookingId: b.id, author: 'caddie', rating: 2, comment: null });
    expect(await caddieRating(p.caddie.id)).toEqual({ avg: 0, count: 0 });
  });

  it('both sides can review the same booking, once each', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    expect((await review(p.golfer.token, b.id, { rating: 5 })).status).toBe(201);
    expect((await review(p.caddie.token, b.id, { rating: 5 })).status).toBe(201);
    const rows = await db().select().from(reviews).where(eq(reviews.bookingId, b.id));
    expect(rows.map((r) => r.author).sort()).toEqual(['caddie', 'golfer']);
  });

  it('a duplicate review is 409 review_exists and changes nothing', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    expect((await review(p.golfer.token, b.id, { rating: 5 })).status).toBe(201);
    const dup = await review(p.golfer.token, b.id, { rating: 1, comment: 'changed my mind' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('review_exists');
    expect(await caddieRating(p.caddie.id)).toEqual({ avg: 5, count: 1 });

    expect((await review(p.caddie.token, b.id, { rating: 3 })).status).toBe(201);
    const dup2 = await review(p.caddie.token, b.id, { rating: 3 });
    expect(dup2.status).toBe(409);
    expect(dup2.body.error.code).toBe('review_exists');
  });

  it('racing duplicates: exactly one wins, the rest are 409', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => review(p.golfer.token, b.id, { rating: 4 })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
    expect(await caddieRating(p.caddie.id)).toEqual({ avg: 4, count: 1 });
  });

  const notCompleted = bookingStatus.enumValues.filter((s) => s !== 'completed');
  it.each(notCompleted)('before completion (%s) is 409 booking_not_completed', async (status) => {
    const p = await parties();
    const b = await bookingIn(p, status);
    for (const token of [p.golfer.token, p.caddie.token]) {
      const res = await review(token, b.id, { rating: 5 });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'booking_not_completed', details: { status } });
    }
    expect(await db().select().from(reviews).where(eq(reviews.bookingId, b.id))).toEqual([]);
  });

  it('non-participants get 404 booking_not_found (golfer, caddie, the club, no profile)', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    const otherGolfer = await newGolfer();
    const otherCaddie = await newCaddie();
    const nobody = await newUser();
    for (const token of [otherGolfer.token, otherCaddie.token, p.club.token, nobody.token]) {
      const res = await review(token, b.id, { rating: 5 });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('booking_not_found');
    }
  });

  it('an unknown booking is 404, a malformed id 400', async () => {
    const p = await parties();
    expect((await review(p.golfer.token, randomUUID(), { rating: 5 })).status).toBe(404);
    const bad = await review(p.golfer.token, 'nope', { rating: 5 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_failed');
  });

  it('needs a token', async () => {
    const p = await parties();
    const b = await bookingIn(p);
    expect((await review(null, b.id, { rating: 5 })).status).toBe(401);
  });

  it.each([
    [{}],
    [{ rating: 0 }],
    [{ rating: 6 }],
    [{ rating: 3.5 }],
    [{ rating: '5' }],
    [{ rating: 5, comment: 'x'.repeat(MAX_REVIEW_COMMENT + 1) }],
    [{ rating: 5, author: 'caddie' }],
    [{ rating: 5, bookingId: randomUUID() }],
  ])('rejects body %j with 400', async (body) => {
    const p = await parties();
    const b = await bookingIn(p);
    const res = await review(p.golfer.token, b.id, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it('accepts a comment at the max length and stores a blank one as null', async () => {
    const p = await parties();
    const b1 = await bookingIn(p);
    const b2 = await bookingIn(p);
    const long = await review(p.golfer.token, b1.id, {
      rating: 5,
      comment: 'x'.repeat(MAX_REVIEW_COMMENT),
    });
    expect(long.status).toBe(201);
    const blank = await review(p.golfer.token, b2.id, { rating: 5, comment: '   ' });
    expect(blank.status).toBe(201);
    expect(blank.body.comment).toBeNull();
  });
});

describe('caddie rating average', () => {
  it('is correct after several reviews (rounded to 2 places)', async () => {
    const p = await parties();
    const ratings = [5, 4, 4, 3, 5, 1, 2];
    for (const rating of ratings) {
      const golfer = await newGolfer();
      const b = await bookingIn({ ...p, golfer });
      expect((await review(golfer.token, b.id, { rating })).status).toBe(201);
    }
    const mean = ratings.reduce((a, r) => a + r, 0) / ratings.length; // 3.428…
    expect(await caddieRating(p.caddie.id)).toEqual({
      avg: Math.round(mean * 100) / 100,
      count: ratings.length,
    });
  });

  it('matches the exact mean over many reviews (no rounding drift)', async () => {
    const p = await parties();
    const ratings = [5, 5, 4, 4, 4, 5, 4, 4, 5, 4, 4, 5];
    for (const rating of ratings) {
      const b = await bookingIn(p);
      expect((await review(p.golfer.token, b.id, { rating })).status).toBe(201);
    }
    const mean = ratings.reduce((a, r) => a + r, 0) / ratings.length;
    expect(await caddieRating(p.caddie.id)).toEqual({
      avg: Math.round(mean * 100) / 100,
      count: ratings.length,
    });
  });

  it('stays correct under concurrent reviews from many golfers', async () => {
    const p = await parties();
    const ratings = [5, 1, 4, 2, 3, 5, 4, 1, 2, 5, 3, 4, 5, 2, 1, 3];
    const golfersAndBookings = [];
    for (const rating of ratings) {
      const golfer = await newGolfer();
      golfersAndBookings.push({ golfer, booking: await bookingIn({ ...p, golfer }), rating });
    }
    const results = await Promise.all(
      golfersAndBookings.map(({ golfer, booking, rating }) =>
        review(golfer.token, booking.id, { rating }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(ratings.map(() => 201));
    const mean = ratings.reduce((a, r) => a + r, 0) / ratings.length;
    expect(await caddieRating(p.caddie.id)).toEqual({
      avg: Math.round(mean * 100) / 100,
      count: ratings.length,
    });
  });

  it('counts only golfer reviews of this caddie', async () => {
    const p = await parties();
    const other = await newCaddie();
    const b1 = await bookingIn(p);
    const b2 = await bookingIn({ ...p, caddie: other });
    await review(p.golfer.token, b1.id, { rating: 2 });
    await review(p.caddie.token, b1.id, { rating: 5 }); // about the golfer
    await review(p.golfer.token, b2.id, { rating: 5 }); // another caddie
    expect(await caddieRating(p.caddie.id)).toEqual({ avg: 2, count: 1 });
    expect(await caddieRating(other.id)).toEqual({ avg: 5, count: 1 });
  });
});

describe('GET /caddies/:id/reviews', () => {
  it('lists golfer reviews newest first, paginated, without contact info', async () => {
    const p = await parties();
    const ids: string[] = [];
    for (const [i, rating] of [3, 4, 5].entries()) {
      const golfer = await newGolfer(`Golfer ${i}`);
      const b = await bookingIn({ ...p, golfer });
      const res = await review(golfer.token, b.id, { rating, comment: `round ${i}` });
      ids.push(res.body.id);
      // The caddie's review of the golfer must not show up here.
      await review(p.caddie.token, b.id, { rating: 1, comment: 'about the golfer' });
    }
    const viewer = await newUser(); // any signed-in user, no profile needed

    const first = await listReviews(viewer.token, p.caddie.id, { limit: 2 });
    expect(first.status).toBe(200);
    expect(first.body.items.map((r: { id: string }) => r.id)).toEqual([ids[2], ids[1]]);
    expect(first.body.page).toEqual({ limit: 2, offset: 0, nextOffset: 2 });
    expect(first.body.items[0]).toEqual({
      id: ids[2],
      rating: 5,
      comment: 'round 2',
      createdAt: expect.any(String),
      reviewer: { id: expect.any(String), name: 'Golfer 2', photoUrl: null },
    });
    const text = JSON.stringify(first.body);
    expect(text).not.toMatch(/@example\.com|\+1415|email|phone|firebase/i);

    const second = await listReviews(viewer.token, p.caddie.id, { limit: 2, offset: 2 });
    expect(second.body.items.map((r: { id: string }) => r.id)).toEqual([ids[0]]);
    expect(second.body.page.nextOffset).toBeNull();
  });

  it('is empty for a caddie with no reviews', async () => {
    const p = await parties();
    const res = await listReviews(p.golfer.token, p.caddie.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], page: { limit: 20, offset: 0, nextOffset: null } });
  });

  it('404s for an unknown or suspended caddie, 400s a bad id or limit, 401s without a token', async () => {
    const p = await parties();
    expect((await listReviews(p.golfer.token, randomUUID())).body.error.code).toBe(
      'caddie_not_found',
    );
    await db().update(caddies).set({ status: 'suspended' }).where(eq(caddies.id, p.caddie.id));
    expect((await listReviews(p.golfer.token, p.caddie.id)).status).toBe(404);
    expect((await listReviews(p.golfer.token, 'nope')).status).toBe(400);
    expect((await listReviews(p.golfer.token, p.caddie.id, { limit: 101 })).status).toBe(400);
    expect((await request(app).get(`/caddies/${p.caddie.id}/reviews`)).status).toBe(401);
  });

  it('leaves GET /caddies/:id working', async () => {
    const p = await parties();
    const res = await request(app)
      .get(`/caddies/${p.caddie.id}`)
      .auth(p.golfer.token, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(p.caddie.id);
  });
});
