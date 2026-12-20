import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  availabilities,
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  golfers,
  users,
} from '../src/db/schema/index.js';
import { ageOn } from '../src/db/zod.js';
import { caddieAge } from '../src/services/caddies.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// BE-27: caddies' birth date, handicap and trained-at, and who sees the birth date.

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
const tokens: Record<string, VerifiedToken> = {};
const db = () => testDb.db;

const OPERATOR = 'operator-token';
tokens[OPERATOR] = { uid: 'operator-uid', email: 'ops@condor.test', role: 'operator' };

/** YYYY-MM-DD `years` years before today (UTC), plus `days`. */
function yearsAgo(years: number, days = 0): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function newUser() {
  const token = `t-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await db()
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com` })
    .returning();
  return { token, userId: user!.id };
}

async function newCaddie(opts: Partial<typeof caddies.$inferInsert> = {}) {
  const { token, userId } = await newUser();
  const [caddie] = await db()
    .insert(caddies)
    .values({
      name: 'Bagger Vance',
      birthDate: '1990-05-17',
      handicap: 6.4,
      trainedAt: 'Pinehurst',
      ...opts,
      userId,
    })
    .returning();
  return { ...caddie!, token };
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
  return { ...club!, token };
}

async function newGolfer() {
  const { token, userId } = await newUser();
  const [golfer] = await db()
    .insert(golfers)
    .values({ userId, name: 'Gil Golfer', zipcode: '94110' })
    .returning();
  return { ...golfer!, token };
}

const as = (token: string | null, r: request.Test) =>
  token ? r.auth(token, { type: 'bearer' }) : r;
const postMe = (token: string, body: object) =>
  as(token, request(app).post('/caddies/me')).send(body);
const patchMe = (token: string, body: object) =>
  as(token, request(app).patch('/caddies/me')).send(body);
const get = (token: string, path: string) => as(token, request(app).get(path));
const operatorPatch = (token: string | null, id: string, body: object) =>
  as(token, request(app).patch(`/internal/caddies/${id}`)).send(body);

const fields = (res: request.Response) =>
  (res.body.error?.details ?? []).map((d: { field: string }) => d.field);

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('age', () => {
  it('counts whole years, turning over on the birthday', () => {
    const today = new Date('2026-06-15T12:00:00Z');
    expect(ageOn('2000-06-15', today)).toBe(26);
    expect(ageOn('2000-06-16', today)).toBe(25);
    expect(ageOn('2000-07-01', today)).toBe(25);
    expect(ageOn('2000-05-31', today)).toBe(26);
    expect(caddieAge(null, today)).toBeNull();
  });
});

describe('POST/PATCH /caddies/me: birthDate and handicap', () => {
  it('creates with both, and returns birthDate, age and handicap to the caddie', async () => {
    const { token } = await newUser();
    const res = await postMe(token, { name: 'Lena', birthDate: '1995-11-30', handicap: -1.3 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      birthDate: '1995-11-30',
      age: ageOn('1995-11-30'),
      handicap: -1.3,
      trainedAt: null,
    });
  });

  it('both are optional', async () => {
    const { token } = await newUser();
    const res = await postMe(token, { name: 'Lena' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ birthDate: null, age: null, handicap: null });
  });

  it.each([
    ['tomorrow', yearsAgo(0, 1)],
    ['today', yearsAgo(0)],
    ['13 years ago', yearsAgo(13)],
    ['14 years ago', yearsAgo(14)],
    ['a day short of 15', yearsAgo(15, 1)],
    ['before 1900', '1899-12-31'],
    ['not a date', '30/11/1995'],
    ['an impossible date', '1995-02-30'],
  ])('400 for a birth date %s', async (_label, birthDate) => {
    const { token } = await newUser();
    const res = await postMe(token, { name: 'Kid', birthDate });
    expect(res.status).toBe(400);
    expect(fields(res)).toContain('birthDate');
  });

  it('accepts a 15th birthday today and 1900-01-01', async () => {
    for (const birthDate of [yearsAgo(15), '1900-01-01']) {
      const { token } = await newUser();
      const res = await postMe(token, { name: 'Edge', birthDate });
      expect(res.status, birthDate).toBe(201);
    }
  });

  it.each([54.1, -10.1, 1.25, '5'])('400 for handicap %s', async (handicap) => {
    const { token } = await newUser();
    const res = await postMe(token, { name: 'X', handicap });
    expect(res.status).toBe(400);
    expect(fields(res)).toContain('handicap');
  });

  it('accepts handicaps at the bounds', async () => {
    for (const handicap of [-10, 0, 54]) {
      const { token } = await newUser();
      expect((await postMe(token, { name: 'X', handicap })).status).toBe(201);
    }
  });

  it('PATCH sets, then null clears, both fields', async () => {
    const caddie = await newCaddie({ birthDate: null, handicap: null });
    const set = await patchMe(caddie.token, { birthDate: '1988-01-09', handicap: 12.5 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      birthDate: '1988-01-09',
      age: ageOn('1988-01-09'),
      handicap: 12.5,
    });

    const cleared = await patchMe(caddie.token, { birthDate: null, handicap: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ birthDate: null, age: null, handicap: null });
  });

  it('PATCH validates the same ranges', async () => {
    const caddie = await newCaddie();
    const res = await patchMe(caddie.token, { birthDate: yearsAgo(0, 1), handicap: 60 });
    expect(res.status).toBe(400);
    expect(fields(res).sort()).toEqual(['birthDate', 'handicap']);
  });

  it('400 when a caddie sends trainedAt, on create or update', async () => {
    const { token } = await newUser();
    const created = await postMe(token, { name: 'Sneaky', trainedAt: 'Augusta' });
    expect(created.status).toBe(400);
    expect(created.body.error.code).toBe('validation_failed');

    const caddie = await newCaddie({ trainedAt: null });
    for (const body of [
      { trainedAt: 'Augusta' },
      { trainedAt: null },
      { bio: 'x', trainedAt: 'A' },
    ]) {
      const res = await patchMe(caddie.token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const me = await get(caddie.token, '/me');
    expect(me.body.caddie.trainedAt).toBeNull();
  });

  it('GET /me shows the caddie their own birthDate, age, handicap and trainedAt', async () => {
    const caddie = await newCaddie();
    const res = await get(caddie.token, '/me');
    expect(res.status).toBe(200);
    expect(res.body.caddie).toMatchObject({
      birthDate: '1990-05-17',
      age: ageOn('1990-05-17'),
      handicap: 6.4,
      trainedAt: 'Pinehurst',
    });
  });
});

describe('PATCH /internal/caddies/:id (operators set trainedAt)', () => {
  it('an operator sets (trimmed) and clears it', async () => {
    const caddie = await newCaddie({ trainedAt: null });
    const set = await operatorPatch(OPERATOR, caddie.id, { trainedAt: '  Bandon Dunes  ' });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ id: caddie.id, trainedAt: 'Bandon Dunes' });

    const me = await get(caddie.token, '/me');
    expect(me.body.caddie.trainedAt).toBe('Bandon Dunes');

    const cleared = await operatorPatch(OPERATOR, caddie.id, { trainedAt: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.trainedAt).toBeNull();
  });

  it('400 for a missing, blank, too long or extra field', async () => {
    const caddie = await newCaddie();
    for (const body of [
      {},
      { trainedAt: '   ' },
      { trainedAt: 'x'.repeat(121) },
      { trainedAt: 'Ok', handicap: 3 },
    ]) {
      const res = await operatorPatch(OPERATOR, caddie.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await operatorPatch(OPERATOR, caddie.id, { trainedAt: 'x'.repeat(120) })).status).toBe(
      200,
    );
  });

  it('404 for an unknown caddie, 400 for a bad id', async () => {
    const res = await operatorPatch(OPERATOR, randomUUID(), { trainedAt: 'X' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('caddie_not_found');
    expect((await operatorPatch(OPERATOR, 'nope', { trainedAt: 'X' })).status).toBe(400);
  });

  it('403 for caddie, golfer and club tokens; 401 without one', async () => {
    const caddie = await newCaddie({ trainedAt: null });
    const golfer = await newGolfer();
    const club = await newClub();
    for (const token of [caddie.token, golfer.token, club.token]) {
      const res = await operatorPatch(token, caddie.id, { trainedAt: 'Self-taught' });
      expect(res.status).toBe(403);
    }
    expect((await operatorPatch(null, caddie.id, { trainedAt: 'X' })).status).toBe(401);
    const me = await get(caddie.token, '/me');
    expect(me.body.caddie.trainedAt).toBeNull();
  });
});

describe('who sees the birth date', () => {
  const TEE = '2027-03-13T08:00:00-05:00';

  /** A club, an active-member golfer, and a bookable caddie with all three fields. */
  async function scenario() {
    const club = await newClub();
    const golfer = await newGolfer();
    await db()
      .insert(clubMemberships)
      .values({ golferId: golfer.id, clubId: club.id, status: 'active' });
    const caddie = await newCaddie();
    const [aff] = await db()
      .insert(caddieAffiliations)
      .values({ caddieId: caddie.id, clubId: club.id, status: 'approved' })
      .returning();
    // Saturdays 7am–1pm New York.
    await db()
      .insert(availabilities)
      .values({
        caddieId: caddie.id,
        clubId: club.id,
        startAt: new Date('2027-03-06T07:00:00-05:00'),
        endAt: new Date('2027-03-06T13:00:00-05:00'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
      });
    return { club, golfer, caddie, affiliationId: aff!.id };
  }

  const publicFields = {
    age: ageOn('1990-05-17'),
    handicap: 6.4,
    trainedAt: 'Pinehurst',
  };

  it('golfers: GET /caddies/:id has age, handicap, trainedAt and no birthDate', async () => {
    const { golfer, caddie } = await scenario();
    const res = await get(golfer.token, `/caddies/${caddie.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject(publicFields);
    expect(res.body).not.toHaveProperty('birthDate');
  });

  it('golfers: available-caddies search has no birthDate', async () => {
    const { club, golfer, caddie } = await scenario();
    const res = await get(
      golfer.token,
      `/clubs/${club.id}/caddies/available?tee_time=${encodeURIComponent(TEE)}`,
    );
    expect(res.status).toBe(200);
    const card = res.body.items.find((c: { id: string }) => c.id === caddie.id);
    expect(card).toMatchObject(publicFields);
    expect(card).not.toHaveProperty('birthDate');
  });

  it('booking views embed the caddie without birthDate, for every reader', async () => {
    const { club, golfer, caddie } = await scenario();
    const created = await as(golfer.token, request(app).post('/bookings')).send({
      clubId: club.id,
      caddieId: caddie.id,
      teeTime: TEE,
    });
    expect(created.status).toBe(201);
    const id = created.body.id;

    const views = [
      (await get(golfer.token, `/bookings/${id}`)).body,
      (await get(golfer.token, '/golfers/me/bookings')).body.items[0],
      (await get(caddie.token, '/caddies/me/bookings')).body.items[0],
      (await get(club.token, `/bookings/${id}`)).body,
    ];
    for (const view of views) {
      expect(view.caddie).toMatchObject({ id: caddie.id, ...publicFields });
      expect(view.caddie).not.toHaveProperty('birthDate');
    }
  });

  it('club admins see birthDate for pending and approved caddies, not removed ones', async () => {
    const { club, caddie, affiliationId } = await scenario();
    const pending = await newCaddie({ birthDate: '2001-02-03' });
    await db()
      .insert(caddieAffiliations)
      .values({ caddieId: pending.id, clubId: club.id, status: 'pending' });

    const list = await get(club.token, '/clubs/me/affiliations');
    expect(list.status).toBe(200);
    const byCaddie = Object.fromEntries(
      list.body.items.map((a: { caddie: { id: string } }) => [a.caddie.id, a.caddie]),
    );
    expect(byCaddie[caddie.id]).toMatchObject({ birthDate: '1990-05-17', ...publicFields });
    expect(byCaddie[pending.id]).toMatchObject({
      birthDate: '2001-02-03',
      age: ageOn('2001-02-03'),
    });

    const removed = await as(
      club.token,
      request(app).patch(`/clubs/me/affiliations/${affiliationId}`),
    ).send({ status: 'removed' });
    expect(removed.status).toBe(200);
    expect(removed.body.caddie).toMatchObject({ birthDate: null, ...publicFields });
  });

  it('another club cannot see the caddie at all through its roster', async () => {
    const { caddie } = await scenario();
    const other = await newClub();
    const list = await get(other.token, '/clubs/me/affiliations');
    expect(list.body.items.map((a: { caddie: { id: string } }) => a.caddie.id)).not.toContain(
      caddie.id,
    );
  });
});

describe('caddies table checks', () => {
  it.each([
    ['a future birth date', { birthDate: yearsAgo(0, 1) }],
    ['a 14-year-old', { birthDate: yearsAgo(14) }],
    ['handicap above 54', { handicap: 54.5 }],
    ['handicap below -10', { handicap: -10.5 }],
    ['an empty trained_at', { trainedAt: '' }],
    ['a 121-char trained_at', { trainedAt: 'x'.repeat(121) }],
  ])('Postgres rejects %s', async (_label, opts) => {
    await expect(newCaddie(opts)).rejects.toThrow();
  });
});
