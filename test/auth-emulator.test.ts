import { randomUUID } from 'node:crypto';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFirebaseVerifier } from '../src/auth/verifier.js';
import { authTestApp } from './helpers/auth.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// End to end against the Firebase Auth emulator, with real firebase-admin
// verification. Skipped unless FIREBASE_AUTH_EMULATOR_HOST is set:
//   docker compose up -d --wait firebase   # or npx firebase-tools@latest emulators:start --only auth --project demo-condor
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx vitest run test/auth-emulator.test.ts
const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const projectId = process.env.FIREBASE_PROJECT_ID ?? 'demo-condor';

/** Sign a new email/password user up on the emulator; returns uid + ID token. */
async function signUp(email: string): Promise<{ uid: string; idToken: string }> {
  const res = await fetch(
    `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secret123', returnSecureToken: true }),
    },
  );
  const body = (await res.json()) as { localId: string; idToken: string };
  if (!res.ok) throw new Error(`emulator signUp failed: ${JSON.stringify(body)}`);
  return { uid: body.localId, idToken: body.idToken };
}

async function signIn(email: string): Promise<string> {
  const res = await fetch(
    `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secret123', returnSecureToken: true }),
    },
  );
  const body = (await res.json()) as { idToken: string };
  if (!res.ok) throw new Error(`emulator signIn failed: ${JSON.stringify(body)}`);
  return body.idToken;
}

describe.skipIf(!emulatorHost)('auth against the Firebase Auth emulator', () => {
  let testDb: TestDatabase;
  let app: ReturnType<typeof authTestApp>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const verifier = createFirebaseVerifier({ projectId, emulatorHost });
    app = authTestApp(verifier, testDb.db);
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('accepts an emulator ID token and creates the users row', async () => {
    const email = `golfer-${randomUUID()}@example.com`;
    const { uid, idToken } = await signUp(email);
    const res = await request(app).get('/me').auth(idToken, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ uid, email, roles: [] });
  });

  it('rejects a token issued for another project', async () => {
    const { idToken } = await signUp(`other-${randomUUID()}@example.com`);
    const otherApp = authTestApp(
      createFirebaseVerifier({ projectId: 'demo-someone-else', emulatorHost }),
      testDb.db,
    );
    const res = await request(otherApp).get('/me').auth(idToken, { type: 'bearer' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_invalid');
  });

  it('rejects garbage', async () => {
    const res = await request(app).get('/me').auth('not.a.jwt', { type: 'bearer' });
    expect(res.status).toBe(401);
  });

  it('honors the role: operator custom claim', async () => {
    const email = `operator-${randomUUID()}@example.com`;
    const { uid, idToken } = await signUp(email);
    expect((await request(app).get('/operator').auth(idToken, { type: 'bearer' })).status).toBe(
      403,
    );

    const admin =
      getApps().find((a) => a.name === 'emulator-test-admin') ??
      initializeApp({ projectId }, 'emulator-test-admin');
    await getAuth(admin).setCustomUserClaims(uid, { role: 'operator' });

    // Claims reach the client on the next token.
    const fresh = await signIn(email);
    const res = await request(app).get('/operator').auth(fresh, { type: 'bearer' });
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['operator']);
  });
});
