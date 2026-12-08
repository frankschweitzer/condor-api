import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { clubs, users } from '../src/db/schema/index.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

const tokens: Record<string, VerifiedToken> = {
  golfer: { uid: 'golfer-1', email: 'golfer@example.com' },
  club: { uid: 'club_aaaa', email: 'club0@example.com' },
};

// [name, address]
const seed: [string, string][] = [
  ['Pine Valley Golf Club', '1 East Atlantic Ave, Pine Valley, NJ'],
  ['Merion Golf Club', '450 Ardmore Ave, Ardmore, PA'],
  ['Augusta Country Club', '655 Milledge Rd, Augusta, GA'],
  ['Bethpage Black', '99 Quaker Meeting House Rd, Farmingdale, NY'],
  ['Shinnecock Hills', '200 Tuckahoe Rd, Southampton, NY'],
  ['100% Links', '5 Main St, Percent, OH'],
];

const search = (query: Record<string, string | number>, token = 'golfer') =>
  request(app).get('/clubs').query(query).auth(token, { type: 'bearer' });

const names = (res: request.Response) => (res.body.items as { name: string }[]).map((c) => c.name);

beforeAll(async () => {
  testDb = await createTestDatabase();
  for (const [i, [name, address]] of seed.entries()) {
    const [user] = await testDb.db
      .insert(users)
      .values({ firebaseUid: i === 0 ? 'club_aaaa' : `club_${i}`, email: `club${i}@example.com` })
      .returning();
    await testDb.db.insert(clubs).values({
      userId: user!.id,
      name,
      address,
      zipcode: '08021',
      timezone: 'America/New_York',
      logoUrl: i === 0 ? 'https://example.com/pv.png' : null,
      maxLoopsPerCaddiePerDay: 2,
    });
  }
  app = createApp({
    api: { db: testDb.db, verifier: fakeVerifier(tokens), admin: fakeAuthAdmin().admin },
  });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('GET /clubs', () => {
  it('401 without a token', async () => {
    const res = await request(app).get('/clubs');
    expect(res.status).toBe(401);
  });

  it('is open to any signed-in user, club logins included', async () => {
    for (const token of ['golfer', 'club']) {
      const res = await search({}, token);
      expect(res.status).toBe(200);
    }
  });

  it('lists every club by name, case-insensitively, without a query', async () => {
    const res = await search({});
    expect(names(res)).toEqual([
      '100% Links',
      'Augusta Country Club',
      'Bethpage Black',
      'Merion Golf Club',
      'Pine Valley Golf Club',
      'Shinnecock Hills',
    ]);
    expect(res.body.page).toEqual({ limit: 20, nextCursor: null });
  });

  it('returns only public summary fields', async () => {
    const res = await search({ query: 'pine' });
    expect(res.body.items).toEqual([
      {
        id: expect.any(String),
        name: 'Pine Valley Golf Club',
        address: '1 East Atlantic Ave, Pine Valley, NJ',
        zipcode: '08021',
        logoUrl: 'https://example.com/pv.png',
      },
    ]);
  });

  it('matches name case-insensitively', async () => {
    expect(names(await search({ query: 'GOLF club' }))).toEqual([
      'Merion Golf Club',
      'Pine Valley Golf Club',
    ]);
  });

  it('matches city and state in the address', async () => {
    expect(names(await search({ query: 'ardmore' }))).toEqual(['Merion Golf Club']);
    expect(names(await search({ query: ', ny' }))).toEqual(['Bethpage Black', 'Shinnecock Hills']);
  });

  it('treats LIKE wildcards literally', async () => {
    expect(names(await search({ query: '%' }))).toEqual(['100% Links']);
    expect(names(await search({ query: '_' }))).toEqual([]);
  });

  it('trims the query; a blank query lists all', async () => {
    expect(names(await search({ query: '  merion ' }))).toEqual(['Merion Golf Club']);
    expect(names(await search({ query: '   ' }))).toHaveLength(seed.length);
  });

  it('returns an empty page when nothing matches', async () => {
    const res = await search({ query: 'nowhere' });
    expect(res.body).toEqual({ items: [], page: { limit: 20, nextCursor: null } });
  });

  it('pages with a cursor, without overlap or gaps', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await search(cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...names(res));
      cursor = res.body.page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(names(await search({})));
  });

  it('keeps the query across pages', async () => {
    const first = await search({ query: 'club', limit: 1 });
    expect(names(first)).toEqual(['Augusta Country Club']);
    const second = await search({ query: 'club', limit: 1, cursor: first.body.page.nextCursor });
    expect(names(second)).toEqual(['Merion Golf Club']);
  });

  it('400 for a bad limit or cursor', async () => {
    const bad: Record<string, string | number>[] = [
      { limit: 0 },
      { limit: 51 },
      { limit: 'x' },
      { cursor: 'not-a-cursor' },
    ];
    for (const q of bad) {
      const res = await search(q);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_failed');
    }
    const forged = Buffer.from(JSON.stringify({ n: 'a', i: 'nope' })).toString('base64url');
    expect((await search({ cursor: forged })).status).toBe(400);
  });

  it('does not shadow /clubs/me or /clubs/:id', async () => {
    const me = await request(app).get('/clubs/me').auth('club', { type: 'bearer' });
    expect(me.status).toBe(200);
    expect(me.body.maxLoopsPerCaddiePerDay).toBe(2);
    const id = (await search({ query: 'merion' })).body.items[0].id as string;
    const one = await request(app).get(`/clubs/${id}`).auth('golfer', { type: 'bearer' });
    expect(one.status).toBe(200);
    expect(one.body.name).toBe('Merion Golf Club');
  });
});
