import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { clubs, users } from '../src/db/schema/index.js';
import { clubRuleBounds } from '../src/db/zod.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
let clubId: string;
let otherClubId: string;

// Bearer token -> claims the fake verifier returns.
const tokens: Record<string, VerifiedToken> = {
  club: { uid: 'club_aaaa', email: 'club@example.com' },
  otherClub: { uid: 'club_bbbb', email: 'other@example.com' },
  golfer: { uid: 'golfer-1', email: 'golfer@example.com' },
  operator: { uid: 'operator-1', email: 'ops@condor.test', role: 'operator' },
};

async function seedClub(uid: string, email: string, name: string) {
  const [user] = await testDb.db.insert(users).values({ firebaseUid: uid, email }).returning();
  const [club] = await testDb.db
    .insert(clubs)
    .values({
      userId: user!.id,
      name,
      address: '1 East Atlantic Ave',
      zipcode: '08021',
      timezone: 'America/New_York',
    })
    .returning();
  return club!;
}

const patchMe = (body: unknown, token = 'club') =>
  request(app)
    .patch('/clubs/me')
    .auth(token, { type: 'bearer' })
    .send(body as object);

const fields = (res: request.Response) =>
  (res.body.error.details as { field: string }[]).map((d) => d.field).sort();

beforeAll(async () => {
  testDb = await createTestDatabase();
  clubId = (await seedClub('club_aaaa', 'club@example.com', 'Pine Valley')).id;
  otherClubId = (await seedClub('club_bbbb', 'other@example.com', 'Merion')).id;
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('GET /clubs/me', () => {
  it('401 without a token', async () => {
    const res = await request(app).get('/clubs/me');
    expect(res.status).toBe(401);
  });

  it('403 for a signed-in user without a club login (golfer, operator)', async () => {
    for (const token of ['golfer', 'operator']) {
      const res = await request(app).get('/clubs/me').auth(token, { type: 'bearer' });
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ requiredRoles: ['club'] });
    }
  });

  it("returns the caller's own club with its booking rules", async () => {
    const res = await request(app).get('/clubs/me').auth('club', { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: clubId,
      name: 'Pine Valley',
      caddieResponseWindowMinutes: 120,
      defaultRoundMinutes: 270,
      maxLoopsPerCaddiePerDay: null,
      firstTeeMinutes: 480,
      lastTeeMinutes: 960,
      teeIntervalMinutes: 10,
    });
  });
});

describe('PATCH /clubs/me', () => {
  it('401 without a token, 403 for a non-club user', async () => {
    expect((await request(app).patch('/clubs/me').send({ name: 'X' })).status).toBe(401);
    expect((await patchMe({ name: 'X' }, 'golfer')).status).toBe(403);
  });

  it('updates booking rules and profile fields, and persists them', async () => {
    const res = await patchMe({
      caddieResponseWindowMinutes: 30,
      defaultRoundMinutes: 240,
      maxLoopsPerCaddiePerDay: 2,
      name: '  Pine Valley GC ',
      logoUrl: 'https://example.com/logo.png',
      timezone: 'America/Chicago',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: clubId,
      name: 'Pine Valley GC',
      caddieResponseWindowMinutes: 30,
      defaultRoundMinutes: 240,
      maxLoopsPerCaddiePerDay: 2,
      logoUrl: 'https://example.com/logo.png',
      timezone: 'America/Chicago',
    });
    expect(new Date(res.body.updatedAt) > new Date(res.body.createdAt)).toBe(true);

    const row = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    expect(row).toMatchObject({ caddieResponseWindowMinutes: 30, maxLoopsPerCaddiePerDay: 2 });
    const me = await request(app).get('/clubs/me').auth('club', { type: 'bearer' });
    expect(me.body.defaultRoundMinutes).toBe(240);
  });

  it('is partial: untouched fields keep their values', async () => {
    const res = await patchMe({ defaultRoundMinutes: 255 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ defaultRoundMinutes: 255, caddieResponseWindowMinutes: 30 });
  });

  it('accepts null to clear the daily loop limit and the logo', async () => {
    const res = await patchMe({ maxLoopsPerCaddiePerDay: null, logoUrl: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ maxLoopsPerCaddiePerDay: null, logoUrl: null });
  });

  it('accepts the bounds themselves', async () => {
    const lo = await patchMe({
      caddieResponseWindowMinutes: clubRuleBounds.caddieResponseWindowMinutes.min,
      defaultRoundMinutes: clubRuleBounds.defaultRoundMinutes.min,
      maxLoopsPerCaddiePerDay: clubRuleBounds.maxLoopsPerCaddiePerDay.min,
    });
    expect(lo.status).toBe(200);
    const hi = await patchMe({
      caddieResponseWindowMinutes: clubRuleBounds.caddieResponseWindowMinutes.max,
      defaultRoundMinutes: clubRuleBounds.defaultRoundMinutes.max,
      maxLoopsPerCaddiePerDay: clubRuleBounds.maxLoopsPerCaddiePerDay.max,
    });
    expect(hi.status).toBe(200);
  });

  it.each([
    ['caddieResponseWindowMinutes', 0],
    ['caddieResponseWindowMinutes', clubRuleBounds.caddieResponseWindowMinutes.min - 1],
    ['caddieResponseWindowMinutes', clubRuleBounds.caddieResponseWindowMinutes.max + 1],
    ['caddieResponseWindowMinutes', 30.5],
    ['caddieResponseWindowMinutes', '30'],
    ['caddieResponseWindowMinutes', null],
    ['defaultRoundMinutes', -270],
    ['defaultRoundMinutes', clubRuleBounds.defaultRoundMinutes.min - 1],
    ['defaultRoundMinutes', clubRuleBounds.defaultRoundMinutes.max + 1],
    ['defaultRoundMinutes', null],
    ['maxLoopsPerCaddiePerDay', 0],
    ['maxLoopsPerCaddiePerDay', clubRuleBounds.maxLoopsPerCaddiePerDay.max + 1],
    ['maxLoopsPerCaddiePerDay', 1.5],
    ['firstTeeMinutes', -1],
    ['firstTeeMinutes', null],
    ['lastTeeMinutes', 1440],
    ['lastTeeMinutes', 600.5],
    ['teeIntervalMinutes', 0],
    ['teeIntervalMinutes', 61],
    ['name', '   '],
    ['name', null],
    ['zipcode', 'nope'],
    ['timezone', 'Mars/Olympus'],
    ['logoUrl', 'ftp://example.com/logo.png'],
  ])('400 for %s = %j, and changes nothing', async (field, value) => {
    const before = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    const res = await patchMe({ [field]: value, address: '2 New Address' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(fields(res)).toEqual([field]);
    const after = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    expect(after).toEqual(before);
  });

  it('updates the tee times, alone or together; first = last is allowed', async () => {
    const all = await patchMe({
      firstTeeMinutes: 420,
      lastTeeMinutes: 1000,
      teeIntervalMinutes: 8,
    });
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({
      firstTeeMinutes: 420,
      lastTeeMinutes: 1000,
      teeIntervalMinutes: 8,
    });
    const one = await patchMe({ lastTeeMinutes: 420 });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ firstTeeMinutes: 420, lastTeeMinutes: 420 });
  });

  it('422 last_tee_before_first_tee against the merged values, and changes nothing', async () => {
    await patchMe({ firstTeeMinutes: 480, lastTeeMinutes: 960, teeIntervalMinutes: 10 });
    const before = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    for (const body of [
      { firstTeeMinutes: 961 },
      { lastTeeMinutes: 479, name: 'Not saved' },
      { firstTeeMinutes: 700, lastTeeMinutes: 699 },
    ]) {
      const res = await patchMe(body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('last_tee_before_first_tee');
    }
    const after = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    expect(after).toEqual(before);
    // Past the stored last tee, but fine once both move.
    const both = await patchMe({ firstTeeMinutes: 1000, lastTeeMinutes: 1100 });
    expect(both.status).toBe(200);
  });

  it('400 for unknown or server-owned fields (userId, id), naming them', async () => {
    const res = await patchMe({ userId: randomUUID(), id: randomUUID(), name: 'Sneaky' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ code: 'unrecognized_keys' });
    expect(res.body.error.details[0].message).toMatch(/userId/);
    const row = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    expect(row?.name).not.toBe('Sneaky');
  });

  it('400 for an empty body', async () => {
    const res = await patchMe({});
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].message).toMatch(/at least one field/);
  });

  it("only ever changes the caller's own club", async () => {
    const res = await patchMe({ name: 'Merion East' }, 'otherClub');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(otherClubId);
    const mine = await testDb.db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
    expect(mine?.name).not.toBe('Merion East');
  });
});

describe('GET /clubs/:id', () => {
  it('401 without a token', async () => {
    expect((await request(app).get(`/clubs/${clubId}`)).status).toBe(401);
  });

  it('returns public club info to any signed-in user, without the login or internal limits', async () => {
    await patchMe({ maxLoopsPerCaddiePerDay: 3 });
    for (const token of ['golfer', 'otherClub']) {
      const res = await request(app).get(`/clubs/${clubId}`).auth(token, { type: 'bearer' });
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(
        [
          'id',
          'name',
          'address',
          'zipcode',
          'timezone',
          'logoUrl',
          'caddieResponseWindowMinutes',
          'defaultRoundMinutes',
          'firstTeeMinutes',
          'lastTeeMinutes',
          'teeIntervalMinutes',
        ].sort(),
      );
      expect(res.body.id).toBe(clubId);
    }
  });

  it('404 club_not_found for an unknown id', async () => {
    const res = await request(app).get(`/clubs/${randomUUID()}`).auth('golfer', { type: 'bearer' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('club_not_found');
  });

  it('400 for an id that is not a UUID', async () => {
    const res = await request(app).get('/clubs/not-a-uuid').auth('golfer', { type: 'bearer' });
    expect(res.status).toBe(400);
    expect(fields(res)).toEqual(['id']);
  });
});
