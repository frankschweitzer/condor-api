import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { caddies, golfers, users } from '../src/db/schema/index.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

// Each test signs in as a fresh uid so profiles don't leak between tests.
const tokens: Record<string, VerifiedToken> = {};
function signIn(email?: string): string {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: `uid-${randomUUID()}`, email: email ?? `${token}@example.com` };
  return token;
}

const post = (token: string | null, body: object) => {
  const r = request(app).post('/caddies/me');
  return (token ? r.auth(token, { type: 'bearer' }) : r).send(body);
};
const patch = (token: string, body: object) =>
  request(app).patch('/caddies/me').auth(token, { type: 'bearer' }).send(body);
const getCaddie = (token: string | null, id: string) => {
  const r = request(app).get(`/caddies/${id}`);
  return token ? r.auth(token, { type: 'bearer' }) : r;
};

async function userIdFor(token: string) {
  const user = await testDb.db.query.users.findFirst({
    where: eq(users.firebaseUid, tokens[token]!.uid),
  });
  return user!.id;
}

beforeAll(async () => {
  testDb = await createTestDatabase();
});

beforeEach(() => {
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /caddies/me', () => {
  it('401 without a token', async () => {
    const res = await post(null, { name: 'Bagger Vance' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_missing');
  });

  it('creates the caller’s caddie profile with defaults', async () => {
    const token = signIn();
    const res = await post(token, {
      name: 'Bagger Vance',
      bio: 'Reads greens like a book.',
      photoUrl: 'https://cdn.example.com/bv.jpg',
      yearsExperience: 12,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Bagger Vance',
      bio: 'Reads greens like a book.',
      photoUrl: 'https://cdn.example.com/bv.jpg',
      yearsExperience: 12,
      ratingAvg: 0,
      ratingCount: 0,
      status: 'active',
      userId: await userIdFor(token),
    });
    expect(res.body).not.toHaveProperty('email');
    expect(res.body).not.toHaveProperty('phone');
  });

  it('needs only a name', async () => {
    const res = await post(signIn(), { name: 'Minimal' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ photoUrl: null, bio: null, yearsExperience: 0 });
  });

  it('409 on a second profile for the same user', async () => {
    const token = signIn();
    expect((await post(token, { name: 'First' })).status).toBe(201);
    const res = await post(token, { name: 'Second' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('caddie_profile_exists');
  });

  it('409 for exactly one of two concurrent creates', async () => {
    const token = signIn();
    const results = await Promise.all([post(token, { name: 'A' }), post(token, { name: 'B' })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it.each([
    ['ratingAvg', { ratingAvg: 5 }],
    ['ratingCount', { ratingCount: 100 }],
    ['status', { status: 'active' }],
    ['userId', { userId: randomUUID() }],
    ['id', { id: randomUUID() }],
    ['phone', { phone: '+14155550123' }],
  ])('400 when the body sets server-owned %s', async (field, extra) => {
    const res = await post(signIn(), { name: 'Sneaky', ...extra });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(JSON.stringify(res.body.error.details)).toContain(field);
  });

  it.each([
    ['missing name', {}],
    ['blank name', { name: '   ' }],
    ['negative experience', { name: 'X', yearsExperience: -1 }],
    ['fractional experience', { name: 'X', yearsExperience: 1.5 }],
    ['non-http photo', { name: 'X', photoUrl: 'ftp://example.com/a.jpg' }],
    ['long bio', { name: 'X', bio: 'a'.repeat(2001) }],
  ])('400 for %s', async (_label, body) => {
    const res = await post(signIn(), body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
  });
});

describe('one user, golfer and caddie', () => {
  it('a golfer can add a caddie profile and keeps the golfer profile', async () => {
    const token = signIn();
    // Any authenticated request creates the users row; then give it a golfer profile.
    await getCaddie(token, randomUUID());
    const userId = await userIdFor(token);
    const [golfer] = await testDb.db
      .insert(golfers)
      .values({ userId, name: 'Two Hats', zipcode: '94110' })
      .returning();

    const res = await post(token, { name: 'Two Hats' });
    expect(res.status).toBe(201);
    expect(res.body.userId).toBe(userId);

    const user = await testDb.db.query.users.findFirst({
      where: eq(users.id, userId),
      with: { golfer: true, caddie: true },
    });
    expect(user!.golfer!.id).toBe(golfer!.id);
    expect(user!.caddie!.id).toBe(res.body.id);

    // Both roles are recognized on the next request: PATCH needs the caddie role.
    expect((await patch(token, { bio: 'Also plays.' })).status).toBe(200);
  });
});

describe('PATCH /caddies/me', () => {
  it('403 for a signed-in user without a caddie profile', async () => {
    const res = await patch(signIn(), { bio: 'x' });
    expect(res.status).toBe(403);
  });

  it('updates only the given fields and bumps updatedAt', async () => {
    const token = signIn();
    const created = (
      await post(token, { name: 'Old', bio: 'Old bio', photoUrl: 'https://x.test/a.png' })
    ).body;
    const res = await patch(token, { name: 'New', yearsExperience: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: created.id,
      name: 'New',
      yearsExperience: 3,
      bio: 'Old bio',
      photoUrl: 'https://x.test/a.png',
    });
    expect(new Date(res.body.updatedAt).getTime()).toBeGreaterThan(
      new Date(created.updatedAt).getTime(),
    );
  });

  it('null clears photoUrl and bio', async () => {
    const token = signIn();
    await post(token, { name: 'C', bio: 'b', photoUrl: 'https://x.test/a.png' });
    const res = await patch(token, { bio: null, photoUrl: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ bio: null, photoUrl: null });
  });

  it('400 for an empty body', async () => {
    const token = signIn();
    await post(token, { name: 'C' });
    const res = await patch(token, {});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it.each([
    ['ratingAvg', { ratingAvg: 5 }],
    ['ratingCount', { ratingCount: 9 }],
    ['status', { status: 'suspended' }],
    ['userId', { userId: randomUUID() }],
  ])('400 and no change when the body sets server-owned %s', async (field, extra) => {
    const token = signIn();
    const created = (await post(token, { name: 'C' })).body;
    const res = await patch(token, { name: 'Changed', ...extra });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.details)).toContain(field);

    const row = await testDb.db.query.caddies.findFirst({ where: eq(caddies.id, created.id) });
    expect(row).toMatchObject({ name: 'C', ratingAvg: 0, ratingCount: 0, status: 'active' });
  });

  it('400 for null name or yearsExperience', async () => {
    const token = signIn();
    await post(token, { name: 'C' });
    expect((await patch(token, { name: null })).status).toBe(400);
    expect((await patch(token, { yearsExperience: null })).status).toBe(400);
  });
});

describe('GET /caddies/:id', () => {
  it('401 without a token', async () => {
    expect((await getCaddie(null, randomUUID())).status).toBe(401);
  });

  it('returns the public profile to any signed-in user', async () => {
    const caddieToken = signIn();
    const created = (
      await post(caddieToken, {
        name: 'Public',
        bio: 'Hi',
        photoUrl: 'https://x.test/p.png',
        yearsExperience: 7,
      })
    ).body;
    // Ratings come from reviews; set them directly here.
    await testDb.db
      .update(caddies)
      .set({ ratingAvg: 4.75, ratingCount: 8 })
      .where(eq(caddies.id, created.id));

    const res = await getCaddie(signIn(), created.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: created.id,
      name: 'Public',
      photoUrl: 'https://x.test/p.png',
      bio: 'Hi',
      yearsExperience: 7,
      ratingAvg: 4.75,
      ratingCount: 8,
      age: null,
      handicap: null,
      trainedAt: null,
    });
  });

  it('404 for an unknown id', async () => {
    const res = await getCaddie(signIn(), randomUUID());
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('caddie_not_found');
  });

  it('404 for a suspended caddie, 200 for an inactive one', async () => {
    const a = (await post(signIn(), { name: 'Suspended' })).body;
    const b = (await post(signIn(), { name: 'Inactive' })).body;
    await testDb.db.update(caddies).set({ status: 'suspended' }).where(eq(caddies.id, a.id));
    await testDb.db.update(caddies).set({ status: 'inactive' }).where(eq(caddies.id, b.id));
    const viewer = signIn();
    expect((await getCaddie(viewer, a.id)).status).toBe(404);
    expect((await getCaddie(viewer, b.id)).status).toBe(200);
  });

  it('400 for a malformed id', async () => {
    const res = await getCaddie(signIn(), 'not-a-uuid');
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ source: 'params', field: 'id' });
  });
});
