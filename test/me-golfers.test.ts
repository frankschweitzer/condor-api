import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { caddies, clubs, golferFavoriteCaddies, golfers } from '../src/db/schema/index.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

// Bearer token -> claims the fake verifier returns.
const tokens: Record<string, VerifiedToken> = {};
let n = 0;

/** A new Firebase identity (no users row yet): returns its bearer token. */
function identity(claims: Partial<VerifiedToken> = {}): string {
  const token = `token-${++n}`;
  tokens[token] = { uid: `uid-${n}`, email: `user${n}@example.com`, ...claims };
  return token;
}

const get = (path: string, token: string) => request(app).get(path).auth(token, { type: 'bearer' });
const post = (path: string, token: string, body: object) =>
  request(app).post(path).auth(token, { type: 'bearer' }).send(body);
const patch = (path: string, token: string, body: object) =>
  request(app).patch(path).auth(token, { type: 'bearer' }).send(body);
const put = (path: string, token: string) => request(app).put(path).auth(token, { type: 'bearer' });
const del = (path: string, token: string) =>
  request(app).delete(path).auth(token, { type: 'bearer' });

const golferBody = { name: 'Gil Golfer', zipcode: '94110' };

async function newGolfer(body: object = golferBody) {
  const token = identity();
  const res = await post('/golfers/me', token, body);
  expect(res.status).toBe(201);
  return { token, golfer: res.body };
}

async function insertClub(token = identity()) {
  const userId = (await get('/me', token)).body.user.id;
  const [club] = await testDb.db
    .insert(clubs)
    .values({
      userId,
      name: 'Pine Valley',
      address: '1 East Atlantic Ave',
      zipcode: '08021',
      timezone: 'America/New_York',
    })
    .returning();
  return club!;
}

async function insertCaddie(name = 'Cal Caddie') {
  const userId = (await get('/me', identity())).body.user.id;
  const [caddie] = await testDb.db.insert(caddies).values({ userId, name }).returning();
  return caddie!;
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

describe('GET /me', () => {
  it('401 without a token', async () => {
    const res = await request(app).get('/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_missing');
  });

  it('a brand-new account: the user, no roles, every profile null', async () => {
    const token = identity({ phone_number: '+14155550123' });
    const res = await get('/me', token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: {
        id: expect.any(String),
        email: tokens[token]!.email,
        phone: '+14155550123',
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
      roles: [],
      golfer: null,
      caddie: null,
      club: null,
    });
  });

  it('a new Firebase user becomes a golfer and sees it in /me (acceptance)', async () => {
    const token = identity();
    const before = await get('/me', token);
    expect(before.body.golfer).toBeNull();

    const created = await post('/golfers/me', token, {
      name: '  Gil Golfer ',
      zipcode: '94110',
      handicap: 12.4,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      userId: before.body.user.id,
      name: 'Gil Golfer',
      zipcode: '94110',
      handicap: 12.4,
      homeClubId: null,
      photoUrl: null,
      favoriteCaddieIds: [],
    });

    const after = await get('/me', token);
    expect(after.body.roles).toEqual(['golfer']);
    expect(after.body.golfer).toEqual(created.body);
    expect(after.body.user.id).toBe(before.body.user.id);
  });

  it('one person can be golfer and caddie at once; both profiles are returned', async () => {
    const { token, golfer } = await newGolfer();
    const caddie = await testDb.db
      .insert(caddies)
      .values({ userId: golfer.userId, name: 'Gil Caddie' })
      .returning();
    const res = await get('/me', token);
    expect(res.body.roles).toEqual(['caddie', 'golfer']);
    expect(res.body.golfer.id).toBe(golfer.id);
    expect(res.body.caddie).toMatchObject({ id: caddie[0]!.id, name: 'Gil Caddie' });
    expect(res.body.club).toBeNull();
  });

  it('a club login sees its club; the operator claim shows up as a role', async () => {
    const clubToken = identity();
    const club = await insertClub(clubToken);
    const res = await get('/me', clubToken);
    expect(res.body.roles).toEqual(['club']);
    expect(res.body.club).toMatchObject({ id: club.id, name: 'Pine Valley' });

    const ops = await get('/me', identity({ role: 'operator' }));
    expect(ops.body.roles).toEqual(['operator']);
  });
});

describe('GET /me matches the caddie (BE-11) and club (BE-12) endpoints', () => {
  it('caddie: same object as POST /caddies/me returned', async () => {
    const { token } = await newGolfer();
    const created = await post('/caddies/me', token, { name: 'Gil Caddie', yearsExperience: 3 });
    expect(created.status).toBe(201);
    const me = await get('/me', token);
    expect(me.body.roles).toEqual(['caddie', 'golfer']);
    expect(me.body.caddie).toEqual(created.body);
  });

  it('club: same object as GET /clubs/me', async () => {
    const token = identity();
    await insertClub(token);
    const club = await get('/clubs/me', token);
    expect(club.status).toBe(200);
    expect((await get('/me', token)).body.club).toEqual(club.body);
  });
});

describe('POST /golfers/me', () => {
  it('409 golfer_profile_exists the second time', async () => {
    const { token } = await newGolfer();
    const res = await post('/golfers/me', token, golferBody);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('golfer_profile_exists');
  });

  it('400 with field details for invalid input, and creates nothing', async () => {
    const token = identity();
    const res = await post('/golfers/me', token, {
      name: '   ',
      zipcode: 'abc',
      handicap: 60,
      photoUrl: 'ftp://x',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    const fields = res.body.error.details.map((d: { field: string }) => d.field).sort();
    expect(fields).toEqual(['handicap', 'name', 'photoUrl', 'zipcode']);
    expect((await get('/me', token)).body.golfer).toBeNull();
  });

  it('400 for server-owned or unknown fields (userId, email), and creates nothing', async () => {
    const token = identity();
    const res = await post('/golfers/me', token, {
      ...golferBody,
      userId: randomUUID(),
      email: 'x@example.com',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ source: 'body', code: 'unrecognized_keys' }),
    ]);
    expect((await get('/me', token)).body.golfer).toBeNull();
  });

  it('accepts a home club and a plus handicap; 400 for an unknown home club', async () => {
    const club = await insertClub();
    const ok = await newGolfer({ ...golferBody, homeClubId: club.id, handicap: -2.5 });
    expect(ok.golfer).toMatchObject({ homeClubId: club.id, handicap: -2.5 });

    const res = await post('/golfers/me', identity(), { ...golferBody, homeClubId: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ source: 'body', field: 'homeClubId', code: 'not_found' }),
    ]);
  });
});

describe('PATCH /golfers/me', () => {
  it('403 for a user without a golfer profile', async () => {
    const res = await patch('/golfers/me', identity(), { name: 'X' });
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ requiredRoles: ['golfer'] });
  });

  it('updates only the fields given, and null clears a nullable field', async () => {
    const club = await insertClub();
    const { token, golfer } = await newGolfer({
      ...golferBody,
      handicap: 8,
      homeClubId: club.id,
      photoUrl: 'https://img.example.com/g.png',
    });

    const res = await patch('/golfers/me', token, { zipcode: '10001', handicap: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: golfer.id,
      name: 'Gil Golfer',
      zipcode: '10001',
      handicap: null,
      homeClubId: club.id,
      photoUrl: 'https://img.example.com/g.png',
    });
    expect(new Date(res.body.updatedAt) >= new Date(golfer.updatedAt)).toBe(true);
    expect((await get('/me', token)).body.golfer).toEqual(res.body);
  });

  it('400 for an empty body or an unknown field', async () => {
    const { token } = await newGolfer();
    expect((await patch('/golfers/me', token, {})).status).toBe(400);
    const res = await patch('/golfers/me', token, { userId: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ code: 'unrecognized_keys' });
  });

  it('400 for invalid values (name cannot be cleared)', async () => {
    const { token } = await newGolfer();
    const res = await patch('/golfers/me', token, { name: null, homeClubId: 'nope' });
    expect(res.status).toBe(400);
    const fields = res.body.error.details.map((d: { field: string }) => d.field).sort();
    expect(fields).toEqual(['homeClubId', 'name']);
  });

  it('400 for an unknown home club', async () => {
    const { token } = await newGolfer();
    const res = await patch('/golfers/me', token, { homeClubId: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ field: 'homeClubId', code: 'not_found' });
  });
});

describe('PUT/DELETE /golfers/me/favorites/:caddieId', () => {
  it('adds and removes favorites idempotently; /me shows them in the order added', async () => {
    const { token, golfer } = await newGolfer();
    const a = await insertCaddie('A');
    const b = await insertCaddie('B');

    expect((await put(`/golfers/me/favorites/${a.id}`, token)).body).toEqual({
      favoriteCaddieIds: [a.id],
    });
    const twice = await put(`/golfers/me/favorites/${b.id}`, token);
    expect((await put(`/golfers/me/favorites/${b.id}`, token)).body).toEqual(twice.body);
    expect(twice.body).toEqual({ favoriteCaddieIds: [a.id, b.id] });
    expect((await get('/me', token)).body.golfer.favoriteCaddieIds).toEqual([a.id, b.id]);

    const removed = await del(`/golfers/me/favorites/${a.id}`, token);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ favoriteCaddieIds: [b.id] });
    expect((await del(`/golfers/me/favorites/${a.id}`, token)).body).toEqual(removed.body);

    // Only this golfer's favorites were touched.
    const rows = await testDb.db.select().from(golferFavoriteCaddies);
    expect(rows.filter((r) => r.golferId === golfer.id).map((r) => r.caddieId)).toEqual([b.id]);
  });

  it('404 caddie_not_found for an unknown caddie; 400 for a malformed id', async () => {
    const { token } = await newGolfer();
    const missing = await put(`/golfers/me/favorites/${randomUUID()}`, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('caddie_not_found');

    const bad = await put('/golfers/me/favorites/not-a-uuid', token);
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]).toMatchObject({ source: 'params', field: 'caddieId' });
  });

  it('403 without a golfer profile', async () => {
    const caddie = await insertCaddie();
    expect((await put(`/golfers/me/favorites/${caddie.id}`, identity())).status).toBe(403);
    expect((await del(`/golfers/me/favorites/${caddie.id}`, identity())).status).toBe(403);
  });

  it('deleting the golfer profile removes its favorites (cascade)', async () => {
    const { token, golfer } = await newGolfer();
    const caddie = await insertCaddie();
    await put(`/golfers/me/favorites/${caddie.id}`, token);
    await testDb.db.delete(golfers).where(eq(golfers.id, golfer.id));
    const rows = await testDb.db
      .select()
      .from(golferFavoriteCaddies)
      .where(eq(golferFavoriteCaddies.golferId, golfer.id));
    expect(rows).toEqual([]);
  });
});

it('unknown paths are still 404, not 401', async () => {
  const res = await request(app).get('/nope');
  expect(res.status).toBe(404);
});
