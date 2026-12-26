import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import { clubs, users } from '../src/db/schema/index.js';
import { CLUB_UID_PREFIX } from '../src/services/clubs.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let fake: ReturnType<typeof fakeAuthAdmin>;
let app: ReturnType<typeof createApp>;

// Bearer token -> claims the fake verifier returns.
const tokens: Record<string, VerifiedToken> = {
  operator: { uid: 'operator-1', email: 'ops@condor.test', role: 'operator' },
  golfer: { uid: 'golfer-1', email: 'golfer@example.com' },
};

const clubBody = (overrides: Record<string, unknown> = {}) => ({
  email: `club-${randomUUID()}@example.com`,
  name: 'Pine Valley',
  address: '1 East Atlantic Ave',
  zipcode: '08021',
  timezone: 'America/New_York',
  ...overrides,
});

const createClub = (body: object, token = 'operator') =>
  request(app).post('/internal/clubs').auth(token, { type: 'bearer' }).send(body);

async function rowsFor(email: string) {
  const user = await testDb.db.query.users.findFirst({
    where: eq(users.email, email),
    with: { club: true },
  });
  return { user, club: user?.club ?? null };
}

const accountFor = (email: string) => [...fake.accounts.values()].find((a) => a.email === email);

beforeAll(async () => {
  testDb = await createTestDatabase();
  // A constraint trigger that fails at COMMIT, to test the Firebase rollback
  // when the database refuses after Firebase already said yes.
  await testDb.pool.query(`
    CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.name = 'Fail At Commit' THEN RAISE EXCEPTION 'simulated commit failure'; END IF;
      RETURN NULL;
    END $$;
    CREATE CONSTRAINT TRIGGER clubs_fail_at_commit AFTER INSERT ON clubs
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit();
  `);
});

beforeEach(() => {
  fake = fakeAuthAdmin();
  const verifier = fakeVerifier(tokens);
  app = createApp({ api: { db: testDb.db, verifier, admin: fake.admin } });
});

afterAll(async () => {
  await testDb?.destroy();
});

describe('POST /internal/clubs: access', () => {
  it('401 without a token', async () => {
    const res = await request(app).post('/internal/clubs').send(clubBody());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_missing');
  });

  it('403 for a signed-in user without the operator claim', async () => {
    const body = clubBody();
    const res = await createClub(body, 'golfer');
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ requiredRoles: ['operator'] });
    expect(accountFor(body.email)).toBeUndefined();
  });

  it('403 for a club login (the operator check is separate from clubs)', async () => {
    const created = await createClub(clubBody());
    expect(created.status).toBe(201);
    tokens.clubLogin = { uid: created.body.login.firebaseUid, email: created.body.login.email };
    const res = await createClub(clubBody(), 'clubLogin');
    expect(res.status).toBe(403);
  });
});

describe('POST /internal/clubs: creating a club', () => {
  it('creates the Firebase account, users row and clubs row, and the club can sign in', async () => {
    const body = clubBody({ email: '  New.Club@Example.COM ', maxLoopsPerCaddiePerDay: 2 });
    const res = await createClub(body);

    expect(res.status).toBe(201);
    const email = 'new.club@example.com';
    expect(res.body.login).toMatchObject({ email });
    expect(res.body.login.firebaseUid).toMatch(new RegExp(`^${CLUB_UID_PREFIX}[0-9a-f]{32}$`));
    expect(res.body.club).toMatchObject({
      name: 'Pine Valley',
      timezone: 'America/New_York',
      userId: res.body.login.userId,
      caddieResponseWindowMinutes: 120,
      defaultRoundMinutes: 270,
      maxLoopsPerCaddiePerDay: 2,
    });
    expect(res.body.passwordSetupLink).toContain('example.test/reset');

    expect(accountFor(email)).toMatchObject({ uid: res.body.login.firebaseUid });
    const { user, club } = await rowsFor(email);
    expect(user).toMatchObject({
      id: res.body.login.userId,
      firebaseUid: res.body.login.firebaseUid,
    });
    expect(club?.id).toBe(res.body.club.id);

    // Acceptance: the new login calls GET /me and is a club.
    tokens.newClub = { uid: res.body.login.firebaseUid, email };
    const me = await request(app).get('/me').auth('newClub', { type: 'bearer' });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      user: { id: res.body.login.userId, email },
      roles: ['club'],
      golfer: null,
      caddie: null,
      club: { id: res.body.club.id, name: 'Pine Valley' },
    });
  });

  it('400 with field details for an invalid body, and creates nothing', async () => {
    const body = clubBody({ zipcode: 'nope', timezone: 'Mars/Olympus', email: 'not-an-email' });
    const res = await createClub(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual([
      'email',
      'timezone',
      'zipcode',
    ]);
    expect(fake.accounts.size).toBe(0);
  });

  it('422 when the last tee is before the first (against the defaults), and creates nothing', async () => {
    const body = clubBody({ firstTeeMinutes: 1000 }); // default last tee: 960
    const res = await createClub(body);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('last_tee_before_first_tee');
    expect(accountFor(body.email)).toBeUndefined();
  });

  it('ignores server-owned fields in the body', async () => {
    const id = randomUUID();
    const res = await createClub(clubBody({ userId: randomUUID(), id }));
    expect(res.status).toBe(201);
    expect(res.body.club.id).not.toBe(id);
    expect(res.body.club.userId).toBe(res.body.login.userId);
  });

  it('409 email_in_use for an email that belongs to a non-club account; nothing changes', async () => {
    const email = `golfer-${randomUUID()}@example.com`;
    fake.accounts.set('golfer-uid', { uid: 'golfer-uid', email, customClaims: {} });
    const res = await createClub(clubBody({ email }));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('email_in_use');
    expect(fake.accounts.size).toBe(1);
    expect((await rowsFor(email)).user).toBeUndefined();
  });

  it('409 club_exists when re-run for an email that already has a club', async () => {
    const body = clubBody();
    const first = await createClub(body);
    expect(first.status).toBe(201);
    const again = await createClub({ ...body, name: 'Other Name' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({
      code: 'club_exists',
      details: { clubId: first.body.club.id },
    });
    const all = await testDb.db
      .select()
      .from(clubs)
      .where(eq(clubs.userId, first.body.login.userId));
    expect(all).toHaveLength(1);
  });

  it('rolls back the database when Firebase refuses to create the account', async () => {
    const body = clubBody();
    fake.failNext.createUser = new Error('firebase is down');
    const res = await createClub(body);
    expect(res.status).toBe(500);
    expect(accountFor(body.email)).toBeUndefined();
    expect((await rowsFor(body.email)).user).toBeUndefined();

    // A re-run then succeeds.
    expect((await createClub(body)).status).toBe(201);
  });

  it('deletes the new Firebase account when the database fails at commit', async () => {
    const body = clubBody({ name: 'Fail At Commit' });
    const res = await createClub(body);
    expect(res.status).toBe(500);
    expect(accountFor(body.email)).toBeUndefined();
    expect((await rowsFor(body.email)).user).toBeUndefined();
  });

  it('adopts a club_ account left behind by an interrupted run', async () => {
    // Firebase account created, then the process died before the commit, and
    // deleting it failed too.
    const body = clubBody({ name: 'Fail At Commit' });
    fake.failNext.deleteUser = new Error('network gone');
    expect((await createClub(body)).status).toBe(500);
    const orphan = accountFor(body.email);
    expect(orphan?.uid.startsWith(CLUB_UID_PREFIX)).toBe(true);

    const res = await createClub({ ...body, name: 'Pine Valley' });
    expect(res.status).toBe(201);
    expect(res.body.login.firebaseUid).toBe(orphan!.uid);
    expect(fake.accounts.size).toBe(1);
    expect((await rowsFor(body.email)).club?.id).toBe(res.body.club.id);
  });

  it('adopts a leftover club_ account that already signed in (users row, no club)', async () => {
    const email = `club-${randomUUID()}@example.com`;
    const uid = `${CLUB_UID_PREFIX}${randomUUID().replaceAll('-', '')}`;
    fake.accounts.set(uid, { uid, email, customClaims: {} });
    tokens.leftover = { uid, email };
    const me = await request(app).get('/me').auth('leftover', { type: 'bearer' });
    expect(me.body.roles).toEqual([]);

    const res = await createClub(clubBody({ email }));
    expect(res.status).toBe(201);
    expect(res.body.login).toEqual({ userId: me.body.user.id, firebaseUid: uid, email });
    const after = await request(app).get('/me').auth('leftover', { type: 'bearer' });
    expect(after.body.roles).toEqual(['club']);
  });

  it('still returns 201 when the password setup link fails (the club exists)', async () => {
    fake.failNext.passwordSetupLink = new Error('quota');
    const body = clubBody();
    const res = await createClub(body);
    expect(res.status).toBe(201);
    expect(res.body.passwordSetupLink).toBeNull();
    expect((await rowsFor(body.email)).club).not.toBeNull();
  });

  it('lets only one of two concurrent runs for the same email win', async () => {
    const body = clubBody();
    const results = await Promise.all([createClub(body), createClub(body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(fake.accounts.size).toBe(1);
    const rows = await testDb.db.select().from(users).where(eq(users.email, body.email));
    expect(rows).toHaveLength(1);
  });
});
