import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createFirebaseAdmin } from '../src/auth/admin.js';
import { createFirebaseVerifier } from '../src/auth/verifier.js';
import { setOperator } from '../src/services/operators.js';
import { authTestApp } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// The whole onboarding flow against the Firebase Auth emulator (no real
// Firebase). Skipped unless FIREBASE_AUTH_EMULATOR_HOST is set:
//   docker compose up -d --wait firebase   # or npx firebase-tools@latest emulators:start --only auth --project demo-condor
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx vitest run test/club-onboarding-emulator.test.ts
const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const projectId = process.env.FIREBASE_PROJECT_ID ?? 'demo-condor';

async function identityToolkit<T>(method: string, body: object): Promise<T> {
  const res = await fetch(
    `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:${method}?key=fake`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );
  const json = (await res.json()) as T;
  if (!res.ok) throw new Error(`emulator ${method} failed: ${JSON.stringify(json)}`);
  return json;
}

const signIn = async (email: string, password: string) =>
  (
    await identityToolkit<{ idToken: string }>('signInWithPassword', {
      email,
      password,
      returnSecureToken: true,
    })
  ).idToken;

describe.skipIf(!emulatorHost)('club onboarding against the Firebase Auth emulator', () => {
  let testDb: TestDatabase;
  const firebase = { projectId, emulatorHost };

  beforeAll(async () => {
    testDb = await createTestDatabase();
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('operator creates a club; the club sets a password, signs in and is a club on GET /me', async () => {
    const verifier = createFirebaseVerifier(firebase);
    const admin = createFirebaseAdmin(firebase);
    const app = createApp({ api: { db: testDb.db, verifier, admin } });
    const meApp = authTestApp(verifier, testDb.db);

    // An operator: ordinary account + `npm run grant-operator` (same service).
    const opsEmail = `ops-${randomUUID()}@condor.test`;
    await identityToolkit('signUp', { email: opsEmail, password: 'secret123' });
    const before = await signIn(opsEmail, 'secret123');
    const clubEmail = `club-${randomUUID()}@example.com`;
    const body = {
      email: clubEmail,
      name: 'Pine Valley',
      address: '1 East Atlantic Ave',
      zipcode: '08021',
      timezone: 'America/New_York',
    };
    const denied = await request(app)
      .post('/internal/clubs')
      .auth(before, { type: 'bearer' })
      .send(body);
    expect(denied.status).toBe(403);

    await setOperator(admin, opsEmail, true);
    const opsToken = await signIn(opsEmail, 'secret123');
    const res = await request(app)
      .post('/internal/clubs')
      .auth(opsToken, { type: 'bearer' })
      .send(body);
    expect(res.status).toBe(201);
    expect(res.body.passwordSetupLink).toMatch(/oobCode=/);

    // Re-running is refused cleanly.
    const again = await request(app)
      .post('/internal/clubs')
      .auth(opsToken, { type: 'bearer' })
      .send(body);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('club_exists');

    // The club follows its link to set a password, then signs in.
    const oobCode = new URL(res.body.passwordSetupLink).searchParams.get('oobCode');
    await identityToolkit('resetPassword', { oobCode, newPassword: 'club-pass-1' });
    const clubToken = await signIn(clubEmail, 'club-pass-1');

    const me = await request(meApp).get('/me').auth(clubToken, { type: 'bearer' });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      uid: res.body.login.firebaseUid,
      email: clubEmail,
      roles: ['club'],
      clubId: res.body.club.id,
    });

    // A club login can't use operator endpoints.
    const asClub = await request(app)
      .post('/internal/clubs')
      .auth(clubToken, { type: 'bearer' })
      .send({ ...body, email: `x-${randomUUID()}@example.com` });
    expect(asClub.status).toBe(403);
  });

  it('maps an email taken in Firebase to 409 email_in_use', async () => {
    const admin = createFirebaseAdmin(firebase);
    const email = `taken-${randomUUID()}@example.com`;
    await identityToolkit('signUp', { email, password: 'secret123' });
    await expect(
      admin.createUser({ uid: `club_${randomUUID().replaceAll('-', '')}`, email }),
    ).rejects.toMatchObject({ status: 409, code: 'email_in_use' });
    expect(await admin.getUserByEmail(`missing-${randomUUID()}@example.com`)).toBeNull();
  });
});
