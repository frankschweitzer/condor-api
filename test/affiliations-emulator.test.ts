import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createFirebaseAdmin } from '../src/auth/admin.js';
import { createFirebaseVerifier } from '../src/auth/verifier.js';
import { clubs } from '../src/db/schema/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// Caddie applies, club approves, caddie sets a rate, all with real ID tokens
// from the Firebase Auth emulator. Skipped unless FIREBASE_AUTH_EMULATOR_HOST is set:
//   docker compose up -d --wait firebase
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx vitest run test/affiliations-emulator.test.ts
const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const projectId = process.env.FIREBASE_PROJECT_ID ?? 'demo-condor';

async function signUp(email: string): Promise<string> {
  const res = await fetch(
    `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secret123', returnSecureToken: true }),
    },
  );
  const body = (await res.json()) as { idToken: string };
  if (!res.ok) throw new Error(`emulator signUp failed: ${JSON.stringify(body)}`);
  return body.idToken;
}

describe.skipIf(!emulatorHost)('affiliations against the Firebase Auth emulator', () => {
  let testDb: TestDatabase;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const firebase = { projectId, emulatorHost };
    app = createApp({
      api: {
        db: testDb.db,
        verifier: createFirebaseVerifier(firebase),
        admin: createFirebaseAdmin(firebase),
      },
    });
  });

  afterAll(async () => {
    await testDb?.destroy();
  });

  it('apply → roster → approve → set rate, each side seeing only its own rows', async () => {
    // A club login: first request creates the users row; attach a club to it.
    const clubToken = await signUp(`club-${randomUUID()}@example.com`);
    const me = await request(app).get('/me').auth(clubToken, { type: 'bearer' });
    const [club] = await testDb.db
      .insert(clubs)
      .values({
        userId: me.body.user.id,
        name: 'Emulator GC',
        address: '1 Main St',
        zipcode: '08021',
        timezone: 'America/New_York',
      })
      .returning();

    const caddieToken = await signUp(`caddie-${randomUUID()}@example.com`);
    const caddie = await request(app)
      .post('/caddies/me')
      .auth(caddieToken, { type: 'bearer' })
      .send({ name: 'Emu Caddie' });
    expect(caddie.status).toBe(201);

    const applied = await request(app)
      .post(`/clubs/${club!.id}/affiliations`)
      .auth(caddieToken, { type: 'bearer' })
      .send({ suggestedRateCents: 10_000 });
    expect(applied.status).toBe(201);
    expect(applied.body.status).toBe('pending');

    // The caddie can't use the club endpoints, and vice versa.
    const caddieOnRoster = await request(app)
      .get('/clubs/me/affiliations')
      .auth(caddieToken, { type: 'bearer' });
    expect(caddieOnRoster.status).toBe(403);
    const clubApplies = await request(app)
      .post(`/clubs/${club!.id}/affiliations`)
      .auth(clubToken, { type: 'bearer' })
      .send({});
    expect(clubApplies.status).toBe(403);

    const roster = await request(app)
      .get('/clubs/me/affiliations?status=pending')
      .auth(clubToken, { type: 'bearer' });
    expect(roster.body.items).toHaveLength(1);
    expect(roster.body.items[0].caddie.name).toBe('Emu Caddie');

    const approved = await request(app)
      .patch(`/clubs/me/affiliations/${applied.body.id}`)
      .auth(clubToken, { type: 'bearer' })
      .send({ status: 'approved', level: 'A' });
    expect(approved.body).toMatchObject({ status: 'approved', level: 'A' });

    const rate = await request(app)
      .put(`/caddies/me/clubs/${club!.id}/rate`)
      .auth(caddieToken, { type: 'bearer' })
      .send({ suggestedRateCents: 12_000 });
    expect(rate.body).toMatchObject({ status: 'approved', suggestedRateCents: 12_000 });

    const mine = await request(app)
      .get('/caddies/me/affiliations')
      .auth(caddieToken, { type: 'bearer' });
    expect(mine.body.items).toEqual([
      expect.objectContaining({ clubId: club!.id, status: 'approved', level: 'A' }),
    ]);
  });
});
