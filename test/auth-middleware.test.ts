import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { caddies, clubs, golfers, users } from '../src/db/schema/index.js';
import { authTestApp, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof authTestApp>;

// Bearer token -> claims the fake verifier returns.
const tokens: Record<string, VerifiedToken> = {};
let n = 0;

/** A new Firebase identity: returns its bearer token. */
function identity(claims: Partial<VerifiedToken> = {}): string {
  const token = `token-${++n}`;
  tokens[token] = { uid: `uid-${n}`, email: `user${n}@example.com`, ...claims };
  return token;
}

/** Sign the identity in once so its users row exists, and return the row id. */
async function signedIn(token: string): Promise<string> {
  const res = await request(app).get('/me').auth(token, { type: 'bearer' });
  expect(res.status).toBe(200);
  return res.body.userId;
}

async function withGolfer(token: string) {
  const userId = await signedIn(token);
  await testDb.db.insert(golfers).values({ userId, name: 'Gil Golfer', zipcode: '94110' });
}

async function withCaddie(token: string) {
  const userId = await signedIn(token);
  await testDb.db.insert(caddies).values({ userId, name: 'Cal Caddie' });
}

async function withClub(token: string) {
  const userId = await signedIn(token);
  await testDb.db.insert(clubs).values({
    userId,
    name: 'Pine Valley',
    address: '1 East Atlantic Ave',
    zipcode: '08021',
    timezone: 'America/New_York',
  });
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = authTestApp(fakeVerifier(tokens), testDb.db);
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('authenticate: 401s', () => {
  it('rejects a request with no Authorization header', async () => {
    const res = await request(app).get('/me');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: { code: 'token_missing', message: 'Missing Authorization header' },
    });
  });

  it.each([
    ['a non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
    ['Bearer with no token', 'Bearer'],
    ['Bearer with two parts', 'Bearer a b'],
  ])('rejects %s', async (_name, header) => {
    const res = await request(app).get('/me').set('Authorization', header);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_invalid');
  });

  it('rejects a token the verifier rejects', async () => {
    const res = await request(app).get('/me').auth('forged', { type: 'bearer' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: 'token_invalid', message: 'ID token is invalid' } });
  });

  it('rejects an expired token', async () => {
    const res = await request(app).get('/me').auth('expired', { type: 'bearer' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_expired');
  });

  it('accepts a lowercase scheme', async () => {
    const res = await request(app).get('/me').set('Authorization', `bearer ${identity()}`);
    expect(res.status).toBe(200);
  });

  it('turns a verifier outage into a 500, not a 401', async () => {
    const broken = authTestApp(
      {
        verifyIdToken: () => Promise.reject(new Error('could not fetch Google public keys')),
      },
      testDb.db,
    );
    const res = await request(broken).get('/me').auth('anything', { type: 'bearer' });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
  });

  it('fails closed when a guard runs without authenticate()', async () => {
    const res = await request(app).get('/unauthenticated/golfer');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });
});

describe('authenticate: users row', () => {
  it('creates the users row on the first request, with no profiles', async () => {
    const token = identity({ phone_number: '+14155550100' });
    const res = await request(app).get('/me').auth(token, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      uid: tokens[token]!.uid,
      email: tokens[token]!.email,
      roles: [],
      golferId: null,
      caddieId: null,
      clubId: null,
    });

    const [row] = await testDb.db
      .select()
      .from(users)
      .where(eq(users.firebaseUid, tokens[token]!.uid));
    expect(row).toMatchObject({
      id: res.body.userId,
      email: tokens[token]!.email,
      phone: '+14155550100',
    });
  });

  it('reuses the row on later requests', async () => {
    const token = identity();
    const first = await signedIn(token);
    const second = await signedIn(token);
    expect(second).toBe(first);
  });

  it('creates exactly one row under concurrent first requests', async () => {
    const token = identity();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => request(app).get('/me').auth(token, { type: 'bearer' })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(results.map((r) => r.body.userId)).size).toBe(1);
    const rows = await testDb.db
      .select()
      .from(users)
      .where(eq(users.firebaseUid, tokens[token]!.uid));
    expect(rows).toHaveLength(1);
  });

  it('loads every profile the user has', async () => {
    const token = identity();
    await withGolfer(token);
    await withCaddie(token);
    const res = await request(app).get('/me').auth(token, { type: 'bearer' });
    expect(res.body.roles).toEqual(['caddie', 'golfer']);
    expect(res.body.golferId).toEqual(expect.any(String));
    expect(res.body.caddieId).toEqual(expect.any(String));
    expect(res.body.clubId).toBeNull();
  });
});

describe('role guards', () => {
  const routes = ['/golfer', '/caddie', '/club', '/operator', '/golfer-or-caddie'] as const;

  async function statuses(token: string) {
    const out: Record<string, number> = {};
    for (const route of routes) {
      out[route] = (await request(app).get(route).auth(token, { type: 'bearer' })).status;
    }
    return out;
  }

  it('gives a user with no profile 403 everywhere', async () => {
    const token = identity();
    expect(await statuses(token)).toEqual({
      '/golfer': 403,
      '/caddie': 403,
      '/club': 403,
      '/operator': 403,
      '/golfer-or-caddie': 403,
    });
    const res = await request(app).get('/golfer').auth(token, { type: 'bearer' });
    expect(res.body).toEqual({
      error: {
        code: 'forbidden',
        message: 'Requires a golfer profile',
        details: { requiredRoles: ['golfer'] },
      },
    });
  });

  it('lets a golfer through requireGolfer only', async () => {
    const token = identity();
    await withGolfer(token);
    expect(await statuses(token)).toEqual({
      '/golfer': 200,
      '/caddie': 403,
      '/club': 403,
      '/operator': 403,
      '/golfer-or-caddie': 200,
    });
  });

  it('lets a caddie through requireCaddie only', async () => {
    const token = identity();
    await withCaddie(token);
    expect(await statuses(token)).toEqual({
      '/golfer': 403,
      '/caddie': 200,
      '/club': 403,
      '/operator': 403,
      '/golfer-or-caddie': 200,
    });
  });

  it('lets a club login through requireClub only', async () => {
    const token = identity();
    await withClub(token);
    expect(await statuses(token)).toEqual({
      '/golfer': 403,
      '/caddie': 403,
      '/club': 200,
      '/operator': 403,
      '/golfer-or-caddie': 403,
    });
  });

  it('lets the role: operator custom claim through requireOperator', async () => {
    expect(await statuses(identity({ role: 'operator' }))).toEqual({
      '/golfer': 403,
      '/caddie': 403,
      '/club': 403,
      '/operator': 200,
      '/golfer-or-caddie': 403,
    });
  });

  it('ignores other custom claim values', async () => {
    const res = await request(app)
      .get('/operator')
      .auth(identity({ role: 'admin' }), { type: 'bearer' });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Requires a Condor operator');
  });

  it('profileOf returns the profile or 403s', async () => {
    const golfer = identity();
    await withGolfer(golfer);
    const ok = await request(app).get('/golfer-name').auth(golfer, { type: 'bearer' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ name: 'Gil Golfer' });

    const other = await request(app).get('/golfer-name').auth(identity(), { type: 'bearer' });
    expect(other.status).toBe(403);
  });
});
