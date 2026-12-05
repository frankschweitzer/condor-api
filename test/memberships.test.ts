import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { clubs, users } from '../src/db/schema/index.js';
import { AppError } from '../src/http/errors.js';
import { assertActiveMember, isActiveMember } from '../src/services/memberships.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

// Bearer token -> claims the fake verifier returns.
const tokens: Record<string, VerifiedToken> = {};
let n = 0;

function identity(claims: Partial<VerifiedToken> = {}): string {
  const token = `token-${++n}`;
  tokens[token] = { uid: `uid-${n}`, email: `user${n}@example.com`, ...claims };
  return token;
}

const bearer = { type: 'bearer' } as const;
const get = (path: string, token?: string) => {
  const r = request(app).get(path);
  return token ? r.auth(token, bearer) : r;
};
const post = (path: string, token: string | undefined, body: object = {}) => {
  const r = request(app).post(path);
  return (token ? r.auth(token, bearer) : r).send(body);
};
const patch = (path: string, token: string | undefined, body: object) => {
  const r = request(app).patch(path);
  return (token ? r.auth(token, bearer) : r).send(body);
};

async function newGolfer(name = 'Gil Golfer') {
  const token = identity();
  const res = await post('/golfers/me', token, { name, zipcode: '94110' });
  expect(res.status).toBe(201);
  return { token, id: res.body.id as string };
}

async function newClub(name = 'Pine Valley') {
  const token = identity();
  const [user] = await testDb.db
    .insert(users)
    .values({ firebaseUid: tokens[token]!.uid, email: tokens[token]!.email! })
    .returning();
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
  return { token, id: club!.id };
}

const join = (clubId: string, token: string | undefined, body: object = {}) =>
  post(`/clubs/${clubId}/memberships`, token, body);
const setMembership = (id: string, token: string, body: object) =>
  patch(`/clubs/me/memberships/${id}`, token, body);

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /clubs/:id/memberships', () => {
  it('401 without a token, 403 without a golfer profile', async () => {
    const club = await newClub();
    expect((await join(club.id, undefined)).status).toBe(401);
    const res = await join(club.id, club.token);
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ requiredRoles: ['golfer'] });
  });

  it('creates a pending membership', async () => {
    const club = await newClub();
    const golfer = await newGolfer();
    const res = await join(club.id, golfer.token, { role: 'guest', memberNumber: ' A-17 ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      golferId: golfer.id,
      clubId: club.id,
      role: 'guest',
      memberNumber: 'A-17',
      status: 'pending',
    });
  });

  it('defaults role to member', async () => {
    const club = await newClub();
    const res = await join(club.id, (await newGolfer()).token);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ role: 'member', memberNumber: null, status: 'pending' });
  });

  it('400 on unknown or server-owned keys (status can never be self-set)', async () => {
    const club = await newClub();
    const golfer = await newGolfer();
    const res = await join(club.id, golfer.token, { status: 'active', golferId: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it('400 on a bad club id, 404 club_not_found on an unknown club', async () => {
    const golfer = await newGolfer();
    expect((await join('not-a-uuid', golfer.token)).status).toBe(400);
    const res = await join(randomUUID(), golfer.token);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('club_not_found');
  });

  it('409 membership_exists when asking again, whatever the status', async () => {
    const club = await newClub();
    const golfer = await newGolfer();
    const first = await join(club.id, golfer.token);
    const res = await join(club.id, golfer.token);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'membership_exists',
      details: { membershipId: first.body.id, status: 'pending' },
    });
  });

  it('a golfer can belong to several clubs', async () => {
    const golfer = await newGolfer();
    for (const name of ['A', 'B']) {
      expect((await join((await newClub(name)).id, golfer.token)).status).toBe(201);
    }
  });
});

describe('GET /golfers/me/memberships', () => {
  it('403 for a non-golfer', async () => {
    const club = await newClub();
    expect((await get('/golfers/me/memberships', club.token)).status).toBe(403);
  });

  it("lists only the caller's memberships, newest first, with a club summary", async () => {
    const golfer = await newGolfer();
    const other = await newGolfer();
    const a = await newClub('Augusta');
    const b = await newClub('Baltusrol');
    await join(a.id, golfer.token);
    await join(b.id, golfer.token);
    await join(a.id, other.token);

    const res = await get('/golfers/me/memberships', golfer.token);
    expect(res.status).toBe(200);
    expect(res.body.items.map((m: { club: { name: string } }) => m.club.name)).toEqual([
      'Baltusrol',
      'Augusta',
    ]);
    expect(res.body.items[0]).toMatchObject({
      golferId: golfer.id,
      status: 'pending',
      club: { id: b.id, name: 'Baltusrol', logoUrl: null },
    });
    expect(res.body.page).toEqual({ limit: 20, offset: 0, nextOffset: null });
  });

  it('filters by status and paginates', async () => {
    const golfer = await newGolfer();
    const a = await newClub();
    const b = await newClub();
    const m = await join(a.id, golfer.token);
    await join(b.id, golfer.token);
    await setMembership(m.body.id, a.token, { status: 'active' });

    const active = await get('/golfers/me/memberships?status=active', golfer.token);
    expect(active.body.items.map((x: { id: string }) => x.id)).toEqual([m.body.id]);

    const page = await get('/golfers/me/memberships?limit=1', golfer.token);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.page.nextOffset).toBe(1);

    expect((await get('/golfers/me/memberships?status=bogus', golfer.token)).status).toBe(400);
  });
});

describe('GET /clubs/me/memberships', () => {
  it('401 without a token, 403 for a golfer', async () => {
    expect((await get('/clubs/me/memberships')).status).toBe(401);
    const res = await get('/clubs/me/memberships', (await newGolfer()).token);
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ requiredRoles: ['club'] });
  });

  it("lists only the caller club's memberships with a golfer summary, filterable by status", async () => {
    const club = await newClub();
    const otherClub = await newClub();
    const g1 = await newGolfer('First');
    const g2 = await newGolfer('Second');
    const m1 = await join(club.id, g1.token);
    await join(club.id, g2.token);
    await join(otherClub.id, g1.token);
    await setMembership(m1.body.id, club.token, { status: 'active' });

    const all = await get('/clubs/me/memberships', club.token);
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(2);
    expect(all.body.items.every((m: { clubId: string }) => m.clubId === club.id)).toBe(true);
    expect(all.body.items[1]).toMatchObject({
      id: m1.body.id,
      golfer: { id: g1.id, name: 'First', handicap: null, photoUrl: null },
    });

    const pending = await get('/clubs/me/memberships?status=pending', club.token);
    expect(pending.body.items.map((m: { golfer: { name: string } }) => m.golfer.name)).toEqual([
      'Second',
    ]);
  });
});

describe('PATCH /clubs/me/memberships/:id', () => {
  async function pending() {
    const club = await newClub();
    const golfer = await newGolfer();
    const res = await join(club.id, golfer.token);
    return { club, golfer, id: res.body.id as string };
  }

  it('approves pending → active, then revokes active → revoked', async () => {
    const { club, id } = await pending();
    const approved = await setMembership(id, club.token, { status: 'active' });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('active');
    expect(new Date(approved.body.updatedAt) >= new Date(approved.body.createdAt)).toBe(true);

    const revoked = await setMembership(id, club.token, { status: 'revoked' });
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe('revoked');
  });

  it('can decline a pending request and reinstate a revoked member', async () => {
    const { club, id } = await pending();
    expect((await setMembership(id, club.token, { status: 'revoked' })).body.status).toBe(
      'revoked',
    );
    expect((await setMembership(id, club.token, { status: 'active' })).body.status).toBe('active');
  });

  it('setting the current status is a no-op', async () => {
    const { club, id } = await pending();
    await setMembership(id, club.token, { status: 'active' });
    const res = await setMembership(id, club.token, { status: 'active' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
  });

  it('edits role and member number (null clears it)', async () => {
    const { club, id } = await pending();
    const res = await setMembership(id, club.token, { role: 'guest', memberNumber: 'G-1' });
    expect(res.body).toMatchObject({ role: 'guest', memberNumber: 'G-1', status: 'pending' });
    const cleared = await setMembership(id, club.token, { memberNumber: null });
    expect(cleared.body.memberNumber).toBeNull();
  });

  it('400 on an empty body, unknown keys, or status pending', async () => {
    const { club, id } = await pending();
    for (const body of [{}, { clubId: randomUUID() }, { status: 'pending' }]) {
      const res = await setMembership(id, club.token, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_failed');
    }
  });

  it('only the owning club can approve or revoke: other clubs get 404, golfers 403', async () => {
    const { golfer, id } = await pending();
    const otherClub = await newClub();
    const res = await setMembership(id, otherClub.token, { status: 'active' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('membership_not_found');

    expect((await setMembership(id, golfer.token, { status: 'active' })).status).toBe(403);
    expect(
      (await patch(`/clubs/me/memberships/${id}`, undefined, { status: 'active' })).status,
    ).toBe(401);

    const list = await get('/golfers/me/memberships', golfer.token);
    expect(list.body.items[0].status).toBe('pending');
  });

  it('404 for an unknown id, 400 for a malformed one', async () => {
    const club = await newClub();
    expect((await setMembership(randomUUID(), club.token, { status: 'active' })).status).toBe(404);
    expect((await setMembership('nope', club.token, { status: 'active' })).status).toBe(400);
  });
});

describe('isActiveMember / assertActiveMember', () => {
  it('only an active membership counts', async () => {
    const club = await newClub();
    const golfer = await newGolfer();
    const db = testDb.db;
    const expectDenied = async (status: string | null) => {
      expect(await isActiveMember(db, golfer.id, club.id)).toBe(false);
      const err = await assertActiveMember(db, golfer.id, club.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        status: 403,
        code: 'membership_required',
        details: { clubId: club.id, status },
      });
    };

    await expectDenied(null);
    const { id } = (await join(club.id, golfer.token)).body;
    await expectDenied('pending');

    await setMembership(id, club.token, { status: 'active' });
    expect(await isActiveMember(db, golfer.id, club.id)).toBe(true);
    await expect(assertActiveMember(db, golfer.id, club.id)).resolves.toBeUndefined();

    // Active at one club says nothing about another.
    expect(await isActiveMember(db, golfer.id, (await newClub()).id)).toBe(false);

    await setMembership(id, club.token, { status: 'revoked' });
    await expectDenied('revoked');
  });
});
