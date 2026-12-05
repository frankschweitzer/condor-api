import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { caddieAffiliations, caddies, clubs, users } from '../src/db/schema/index.js';
import { MAX_SUGGESTED_RATE_CENTS } from '../src/services/affiliations.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

const tokens: Record<string, VerifiedToken> = {
  golfer: { uid: 'golfer-1', email: 'golfer@example.com' },
};

async function newUser(prefix: string) {
  const token = `${prefix}-${randomUUID()}`;
  tokens[token] = { uid: token, email: `${token}@example.com` };
  const [user] = await testDb.db
    .insert(users)
    .values({ firebaseUid: token, email: `${token}@example.com` })
    .returning();
  return { token, userId: user!.id };
}

async function seedClub(name = 'Pine Valley') {
  const { token, userId } = await newUser('club');
  const [club] = await testDb.db
    .insert(clubs)
    .values({ userId, name, address: '1 Main St', zipcode: '08021', timezone: 'America/New_York' })
    .returning();
  return { token, id: club!.id };
}

async function seedCaddie(name = 'Bagger Vance') {
  const { token, userId } = await newUser('caddie');
  const [caddie] = await testDb.db
    .insert(caddies)
    .values({ userId, name, yearsExperience: 7 })
    .returning();
  return { token, id: caddie!.id };
}

const as = (token: string | null, r: request.Test) =>
  token ? r.auth(token, { type: 'bearer' }) : r;
const apply = (token: string | null, clubId: string, body: object = {}) =>
  as(token, request(app).post(`/clubs/${clubId}/affiliations`)).send(body);
const myAffiliations = (token: string, query = '') =>
  as(token, request(app).get(`/caddies/me/affiliations${query}`));
const setRate = (token: string, clubId: string, body: object) =>
  as(token, request(app).put(`/caddies/me/clubs/${clubId}/rate`)).send(body);
const roster = (token: string | null, query = '') =>
  as(token, request(app).get(`/clubs/me/affiliations${query}`));
const patch = (token: string, id: string, body: object) =>
  as(token, request(app).patch(`/clubs/me/affiliations/${id}`)).send(body);

const fields = (res: request.Response) =>
  (res.body.error.details as { field: string }[]).map((d) => d.field).sort();

beforeAll(async () => {
  testDb = await createTestDatabase();
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /clubs/{id}/affiliations (caddie applies)', () => {
  it('401 without a token; 403 without a caddie profile (golfer, club)', async () => {
    const club = await seedClub();
    expect((await apply(null, club.id)).status).toBe(401);
    for (const token of ['golfer', club.token]) {
      const res = await apply(token, club.id);
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ requiredRoles: ['caddie'] });
    }
  });

  it('creates a pending affiliation with the suggested rate and club summary', async () => {
    const club = await seedClub('Merion');
    const caddie = await seedCaddie();
    const res = await apply(caddie.token, club.id, { suggestedRateCents: 12_500 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      caddieId: caddie.id,
      clubId: club.id,
      status: 'pending',
      level: null,
      suggestedRateCents: 12_500,
      loopsCompleted: 0,
      club: { id: club.id, name: 'Merion', logoUrl: null, timezone: 'America/New_York' },
    });
  });

  it('the rate is optional (null until set)', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const res = await apply(caddie.token, club.id);
    expect(res.status).toBe(201);
    expect(res.body.suggestedRateCents).toBeNull();
  });

  it('400 for a bad body (unknown keys, server-owned fields, bad rate) or a non-UUID id', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const res = await apply(caddie.token, club.id, {
      status: 'approved',
      level: 'A',
      suggestedRateCents: -1,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(fields(res)).toEqual(['', 'suggestedRateCents']);
    for (const rate of [12.5, MAX_SUGGESTED_RATE_CENTS + 1, '100']) {
      expect((await apply(caddie.token, club.id, { suggestedRateCents: rate })).status).toBe(400);
    }
    expect((await apply(caddie.token, 'not-a-uuid')).status).toBe(400);
  });

  it('404 club_not_found for an unknown club', async () => {
    const caddie = await seedCaddie();
    const res = await apply(caddie.token, randomUUID());
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('club_not_found');
  });

  it('409 affiliation_pending / affiliation_approved on a repeat application', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const first = await apply(caddie.token, club.id);
    const again = await apply(caddie.token, club.id, { suggestedRateCents: 1 });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({
      code: 'affiliation_pending',
      details: { affiliationId: first.body.id },
    });

    await patch(club.token, first.body.id, { status: 'approved' });
    const approved = await apply(caddie.token, club.id);
    expect(approved.status).toBe(409);
    expect(approved.body.error.code).toBe('affiliation_approved');
    // Nothing changed by the refused applications.
    const row = await testDb.db.query.caddieAffiliations.findFirst({
      where: eq(caddieAffiliations.id, first.body.id),
    });
    expect(row).toMatchObject({ status: 'approved', suggestedRateCents: null });
  });

  it('concurrent applications create one row', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const results = await Promise.all([1, 2, 3].map(() => apply(caddie.token, club.id)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const rows = await testDb.db.query.caddieAffiliations.findMany({
      where: eq(caddieAffiliations.caddieId, caddie.id),
    });
    expect(rows).toHaveLength(1);
  });

  it('a removed caddie can re-apply: back to pending, keeping level and loop count', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const { body } = await apply(caddie.token, club.id, { suggestedRateCents: 10_000 });
    await patch(club.token, body.id, { status: 'approved', level: 'A' });
    await testDb.db
      .update(caddieAffiliations)
      .set({ loopsCompleted: 12 })
      .where(eq(caddieAffiliations.id, body.id));
    await patch(club.token, body.id, { status: 'removed' });

    const res = await apply(caddie.token, club.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: body.id,
      status: 'pending',
      level: 'A',
      loopsCompleted: 12,
      suggestedRateCents: 10_000, // kept: no rate sent
    });

    await patch(club.token, body.id, { status: 'removed' });
    const withRate = await apply(caddie.token, club.id, { suggestedRateCents: 15_000 });
    expect(withRate.body).toMatchObject({ status: 'pending', suggestedRateCents: 15_000 });
  });
});

describe('GET /caddies/me/affiliations', () => {
  it('403 for a non-caddie', async () => {
    expect((await myAffiliations('golfer')).status).toBe(403);
  });

  it("lists only the caller's own affiliations, filterable by status, paginated", async () => {
    const caddie = await seedCaddie();
    const other = await seedCaddie('Someone Else');
    const [a, b, c] = [await seedClub('A'), await seedClub('B'), await seedClub('C')];
    const appA = await apply(caddie.token, a.id);
    await apply(caddie.token, b.id);
    await apply(caddie.token, c.id);
    await apply(other.token, a.id);
    await patch(a.token, appA.body.id, { status: 'approved' });

    const all = await myAffiliations(caddie.token);
    expect(all.status).toBe(200);
    expect(all.body.items.map((x: { club: { name: string } }) => x.club.name)).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(all.body.items.every((x: { caddieId: string }) => x.caddieId === caddie.id)).toBe(true);
    expect(all.body.page).toEqual({ limit: 20, offset: 0, nextOffset: null });

    const approved = await myAffiliations(caddie.token, '?status=approved');
    expect(approved.body.items).toHaveLength(1);
    expect(approved.body.items[0]).toMatchObject({ clubId: a.id, status: 'approved' });

    const page = await myAffiliations(caddie.token, '?limit=2');
    expect(page.body.items).toHaveLength(2);
    expect(page.body.page.nextOffset).toBe(2);

    const bad = await myAffiliations(caddie.token, '?status=active');
    expect(bad.status).toBe(400);
    expect(fields(bad)).toEqual(['status']);
  });
});

describe('PUT /caddies/me/clubs/{id}/rate', () => {
  it('403 for a non-caddie; 404 if the caddie never applied there', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    expect((await setRate(club.token, club.id, { suggestedRateCents: 1 })).status).toBe(403);
    const res = await setRate(caddie.token, club.id, { suggestedRateCents: 1 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('affiliation_not_found');
  });

  it('sets and clears the rate while pending or approved', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const { body } = await apply(caddie.token, club.id);

    const pending = await setRate(caddie.token, club.id, { suggestedRateCents: 9_000 });
    expect(pending.status).toBe(200);
    expect(pending.body).toMatchObject({
      id: body.id,
      status: 'pending',
      suggestedRateCents: 9_000,
    });

    await patch(club.token, body.id, { status: 'approved' });
    const approved = await setRate(caddie.token, club.id, { suggestedRateCents: 11_000 });
    expect(approved.body).toMatchObject({ status: 'approved', suggestedRateCents: 11_000 });

    const cleared = await setRate(caddie.token, club.id, { suggestedRateCents: null });
    expect(cleared.body.suggestedRateCents).toBeNull();

    // The club sees the caddie's rate on its roster.
    await setRate(caddie.token, club.id, { suggestedRateCents: 12_000 });
    const list = await roster(club.token);
    expect(list.body.items[0].suggestedRateCents).toBe(12_000);
  });

  it('400 for a missing/invalid rate or extra keys', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    await apply(caddie.token, club.id);
    for (const body of [{}, { suggestedRateCents: -5 }, { suggestedRateCents: 5, level: 'A' }]) {
      const res = await setRate(caddie.token, club.id, body);
      expect(res.status).toBe(400);
    }
  });

  it('409 affiliation_removed after the club removed the caddie', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const { body } = await apply(caddie.token, club.id, { suggestedRateCents: 5_000 });
    await patch(club.token, body.id, { status: 'removed' });
    const res = await setRate(caddie.token, club.id, { suggestedRateCents: 6_000 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('affiliation_removed');
    const row = await testDb.db.query.caddieAffiliations.findFirst({
      where: eq(caddieAffiliations.id, body.id),
    });
    expect(row?.suggestedRateCents).toBe(5_000);
  });
});

describe('GET /clubs/me/affiliations', () => {
  it('401 without a token; 403 for a non-club user (caddie, golfer)', async () => {
    const caddie = await seedCaddie();
    expect((await roster(null)).status).toBe(401);
    for (const token of [caddie.token, 'golfer']) {
      const res = await roster(token);
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ requiredRoles: ['club'] });
    }
  });

  it("lists only the club's own affiliations with caddie profiles, filterable by status", async () => {
    const club = await seedClub();
    const otherClub = await seedClub('Elsewhere');
    const c1 = await seedCaddie('First');
    const c2 = await seedCaddie('Second');
    const c3 = await seedCaddie('Third');
    const a1 = await apply(c1.token, club.id, { suggestedRateCents: 10_000 });
    const a2 = await apply(c2.token, club.id);
    await apply(c3.token, club.id);
    await apply(c1.token, otherClub.id);
    await patch(club.token, a1.body.id, { status: 'approved', level: 'A' });
    await patch(club.token, a2.body.id, { status: 'removed' });

    const all = await roster(club.token);
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(3);
    expect(all.body.items.every((x: { clubId: string }) => x.clubId === club.id)).toBe(true);
    expect(all.body.items[0]).toMatchObject({
      id: a1.body.id,
      status: 'approved',
      level: 'A',
      suggestedRateCents: 10_000,
      caddie: {
        id: c1.id,
        name: 'First',
        yearsExperience: 7,
        ratingAvg: 0,
        ratingCount: 0,
        status: 'active',
      },
    });
    expect(all.body.items[0].caddie).not.toHaveProperty('userId');

    const pending = await roster(club.token, '?status=pending');
    expect(pending.body.items.map((x: { caddie: { name: string } }) => x.caddie.name)).toEqual([
      'Third',
    ]);
    const removed = await roster(club.token, '?status=removed');
    expect(removed.body.items.map((x: { id: string }) => x.id)).toEqual([a2.body.id]);

    const page = await roster(club.token, '?limit=1&offset=1');
    expect(page.body.items).toHaveLength(1);
    expect(page.body.page).toEqual({ limit: 1, offset: 1, nextOffset: 2 });
  });
});

describe('PATCH /clubs/me/affiliations/{id}', () => {
  async function pendingApplication() {
    const club = await seedClub();
    const caddie = await seedCaddie();
    const { body } = await apply(caddie.token, club.id);
    return { club, caddie, id: body.id as string };
  }

  it('401 without a token; 403 for a caddie (even the one it belongs to)', async () => {
    const { caddie, id } = await pendingApplication();
    expect(
      (await request(app).patch(`/clubs/me/affiliations/${id}`).send({ status: 'approved' }))
        .status,
    ).toBe(401);
    expect((await patch(caddie.token, id, { status: 'approved' })).status).toBe(403);
  });

  it('approves with a level, then changes the level, then removes', async () => {
    const { club, caddie, id } = await pendingApplication();

    const approved = await patch(club.token, id, { status: 'approved', level: ' honor ' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      id,
      status: 'approved',
      level: 'honor',
      caddie: { id: caddie.id },
    });

    const relevel = await patch(club.token, id, { level: 'B' });
    expect(relevel.body).toMatchObject({ status: 'approved', level: 'B' });

    const cleared = await patch(club.token, id, { level: null });
    expect(cleared.body.level).toBeNull();

    const removed = await patch(club.token, id, { status: 'removed' });
    expect(removed.body.status).toBe('removed');

    // The caddie sees the change on their side.
    const mine = await myAffiliations(caddie.token);
    expect(mine.body.items[0]).toMatchObject({ id, status: 'removed' });
  });

  it('a club can reject (remove) a pending application', async () => {
    const { club, id } = await pendingApplication();
    const res = await patch(club.token, id, { status: 'removed' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('removed');
  });

  it('same-status updates are idempotent', async () => {
    const { club, id } = await pendingApplication();
    await patch(club.token, id, { status: 'approved' });
    expect((await patch(club.token, id, { status: 'approved' })).status).toBe(200);
    await patch(club.token, id, { status: 'removed' });
    expect((await patch(club.token, id, { status: 'removed' })).status).toBe(200);
  });

  it('409 affiliation_removed when approving a removed caddie (they must re-apply)', async () => {
    const { club, caddie, id } = await pendingApplication();
    await patch(club.token, id, { status: 'removed' });
    const res = await patch(club.token, id, { status: 'approved', level: 'A' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('affiliation_removed');
    const row = await testDb.db.query.caddieAffiliations.findFirst({
      where: eq(caddieAffiliations.id, id),
    });
    expect(row).toMatchObject({ status: 'removed', level: null }); // nothing applied

    // After re-applying, the club can approve again.
    await apply(caddie.token, club.id);
    expect((await patch(club.token, id, { status: 'approved' })).body.status).toBe('approved');
  });

  it("404 for another club's affiliation, and nothing changes", async () => {
    const { id } = await pendingApplication();
    const intruder = await seedClub('Intruder');
    const res = await patch(intruder.token, id, { status: 'approved' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('affiliation_not_found');
    const row = await testDb.db.query.caddieAffiliations.findFirst({
      where: eq(caddieAffiliations.id, id),
    });
    expect(row?.status).toBe('pending');
    expect((await patch(intruder.token, randomUUID(), { level: 'A' })).status).toBe(404);
  });

  it('400 for an empty body, pending status, unknown keys, bad level or id', async () => {
    const { club, id } = await pendingApplication();
    const cases: [object, string[]][] = [
      [{}, ['']],
      [{ status: 'pending' }, ['status']],
      [{ status: 'approved', suggestedRateCents: 1 }, ['']],
      [{ loopsCompleted: 3 }, ['', '']], // unknown key + nothing to update
      [{ level: '' }, ['level']],
      [{ level: 'x'.repeat(51) }, ['level']],
    ];
    for (const [body, expected] of cases) {
      const res = await patch(club.token, id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(fields(res), JSON.stringify(body)).toEqual(expected);
    }
    expect((await patch(club.token, 'nope', { level: 'A' })).status).toBe(400);
  });
});

describe('routing', () => {
  it('leaves the existing /clubs and /caddies routes and the 404 handler intact', async () => {
    const club = await seedClub('Routing GC');
    const caddie = await seedCaddie();
    expect((await as(club.token, request(app).get('/clubs/me'))).body.name).toBe('Routing GC');
    expect((await as(club.token, request(app).get(`/caddies/${caddie.id}`))).status).toBe(200);
    expect((await request(app).get('/nope')).status).toBe(404);
  });
});
