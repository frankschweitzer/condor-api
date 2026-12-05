import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { deviceTokens, users } from '../src/db/schema/index.js';
import {
  dropDeviceTokens,
  MAX_DEVICE_TOKENS_PER_USER,
  tokensForUsers,
} from '../src/services/device-tokens.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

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

/** Looks like an FCM registration token (no real token is ever used). */
const fcm = () => `fake-fcm:${randomUUID().replaceAll('-', '')}_APA91b`;

const register = (auth: string | null, body: unknown) => {
  const r = request(app)
    .post('/me/device-tokens')
    .send(body as object);
  return auth ? r.auth(auth, { type: 'bearer' }) : r;
};
const unregister = (auth: string | null, token: string) => {
  const r = request(app).delete(`/me/device-tokens/${encodeURIComponent(token)}`);
  return auth ? r.auth(auth, { type: 'bearer' }) : r;
};
const list = (auth: string) => request(app).get('/me/device-tokens').auth(auth, { type: 'bearer' });
const rowsOf = (userId: string) =>
  db().select().from(deviceTokens).where(eq(deviceTokens.userId, userId));

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /me/device-tokens', () => {
  it('registers a token for the signed-in user (any user, no profile needed)', async () => {
    const u = await newUser();
    const token = fcm();
    const res = await register(u.token, { token, platform: 'ios' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ token, platform: 'ios' });
    expect(res.body.lastSeenAt).toBeTypeOf('string');
    expect(await rowsOf(u.userId)).toHaveLength(1);
  });

  it('keeps several devices per user', async () => {
    const u = await newUser();
    const [a, b, c] = [fcm(), fcm(), fcm()];
    expect((await register(u.token, { token: a, platform: 'ios' })).status).toBe(201);
    expect((await register(u.token, { token: b, platform: 'android' })).status).toBe(201);
    expect((await register(u.token, { token: c, platform: 'web' })).status).toBe(201);
    const res = await list(u.token);
    expect(res.status).toBe(200);
    expect(res.body.items.map((d: { token: string }) => d.token)).toEqual([c, b, a]);
    expect((await tokensForUsers(db(), [u.userId])).sort()).toEqual([a, b, c].sort());
  });

  it('re-registering refreshes the token: 200, one row, newer lastSeenAt', async () => {
    const u = await newUser();
    const token = fcm();
    const first = await register(u.token, { token, platform: 'android' });
    const again = await register(u.token, { token, platform: 'android' });
    expect(again.status).toBe(200);
    expect(new Date(again.body.lastSeenAt).getTime()).toBeGreaterThanOrEqual(
      new Date(first.body.lastSeenAt).getTime(),
    );
    expect(again.body.createdAt).toBe(first.body.createdAt);
    expect(await rowsOf(u.userId)).toHaveLength(1);
  });

  it('a token registered by another user moves to the new one (device changed hands)', async () => {
    const [alice, bob] = [await newUser(), await newUser()];
    const token = fcm();
    await register(alice.token, { token, platform: 'ios' });
    const res = await register(bob.token, { token, platform: 'ios' });
    expect(res.status).toBe(201);
    expect(await rowsOf(alice.userId)).toHaveLength(0);
    expect((await rowsOf(bob.userId)).map((r) => r.token)).toEqual([token]);
  });

  it(`keeps at most ${MAX_DEVICE_TOKENS_PER_USER} tokens, dropping the least recently seen`, async () => {
    const u = await newUser();
    const all = Array.from({ length: MAX_DEVICE_TOKENS_PER_USER + 2 }, fcm);
    for (const token of all) {
      expect((await register(u.token, { token, platform: 'android' })).status).toBe(201);
    }
    const kept = (await rowsOf(u.userId)).map((r) => r.token).sort();
    expect(kept).toEqual(all.slice(2).sort());
  });

  it('401 without a token; 400 for a bad body', async () => {
    expect((await register(null, { token: fcm(), platform: 'ios' })).status).toBe(401);
    const u = await newUser();
    for (const body of [
      {},
      { token: fcm() },
      { token: fcm(), platform: 'blackberry' },
      { token: 'short', platform: 'ios' },
      { token: 'has spaces in it, not a real token', platform: 'ios' },
      { token: fcm(), platform: 'ios', userId: u.userId },
    ]) {
      const res = await register(u.token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await rowsOf(u.userId)).toHaveLength(0);
  });
});

describe('DELETE /me/device-tokens/:token', () => {
  it('removes the caller’s token; 204, and again 204 when already gone', async () => {
    const u = await newUser();
    const [keep, drop] = [fcm(), fcm()];
    await register(u.token, { token: keep, platform: 'ios' });
    await register(u.token, { token: drop, platform: 'ios' });
    expect((await unregister(u.token, drop)).status).toBe(204);
    expect((await unregister(u.token, drop)).status).toBe(204);
    expect((await rowsOf(u.userId)).map((r) => r.token)).toEqual([keep]);
  });

  it('never removes another user’s token (still 204, so it can’t be probed)', async () => {
    const [alice, mallory] = [await newUser(), await newUser()];
    const token = fcm();
    await register(alice.token, { token, platform: 'ios' });
    expect((await unregister(mallory.token, token)).status).toBe(204);
    expect(await rowsOf(alice.userId)).toHaveLength(1);
  });

  it('401 without a token', async () => {
    expect((await unregister(null, fcm())).status).toBe(401);
  });
});

describe('dropping invalid tokens', () => {
  it('deletes only the listed tokens', async () => {
    const u = await newUser();
    const [good, bad] = [fcm(), fcm()];
    await register(u.token, { token: good, platform: 'ios' });
    await register(u.token, { token: bad, platform: 'ios' });
    expect(await dropDeviceTokens(db(), [bad, fcm()])).toBe(1);
    expect(await dropDeviceTokens(db(), [])).toBe(0);
    expect((await rowsOf(u.userId)).map((r) => r.token)).toEqual([good]);
  });

  it('tokens go with their user (ON DELETE CASCADE)', async () => {
    const u = await newUser();
    await register(u.token, { token: fcm(), platform: 'web' });
    await db().delete(users).where(eq(users.id, u.userId));
    expect(await rowsOf(u.userId)).toHaveLength(0);
  });
});
