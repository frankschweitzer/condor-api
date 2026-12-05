import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createFirebaseAdmin } from '../src/auth/admin.js';
import { createFirebaseVerifier } from '../src/auth/verifier.js';
import { clubs } from '../src/db/schema/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// Caddie is approved by a club, then publishes and expands a recurring window,
// with real ID tokens from the Firebase Auth emulator. Skipped unless
// FIREBASE_AUTH_EMULATOR_HOST is set:
//   docker compose up -d --wait firebase
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx vitest run test/availability-emulator.test.ts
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

describe.skipIf(!emulatorHost)('availability against the Firebase Auth emulator', () => {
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

  it('not approved → 409; approved → publish, expand across DST, delete', async () => {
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
    const asCaddie = (r: request.Test) => r.auth(caddieToken, { type: 'bearer' });
    expect((await asCaddie(request(app).post('/caddies/me')).send({ name: 'Emu' })).status).toBe(
      201,
    );

    const window = {
      clubId: club!.id,
      startAt: '2027-03-06T07:00:00-05:00',
      endAt: '2027-03-06T13:00:00-05:00',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;COUNT=4',
    };
    const publish = () => asCaddie(request(app).post('/caddies/me/availability')).send(window);

    const applied = await asCaddie(request(app).post(`/clubs/${club!.id}/affiliations`)).send({});
    const early = await publish();
    expect(early.status).toBe(409);
    expect(early.body.error.details).toEqual({ clubId: club!.id, status: 'pending' });

    await request(app)
      .patch(`/clubs/me/affiliations/${applied.body.id}`)
      .auth(clubToken, { type: 'bearer' })
      .send({ status: 'approved' });
    const created = await publish();
    expect(created.status).toBe(201);

    // The club login can't use the caddie endpoints.
    const clubTries = await request(app)
      .get('/caddies/me/availability')
      .auth(clubToken, { type: 'bearer' });
    expect(clubTries.status).toBe(403);

    const occ = await asCaddie(
      request(app).get(
        '/caddies/me/availability/occurrences?from=2027-03-01T00:00:00Z&to=2027-04-30T00:00:00Z',
      ),
    );
    expect(occ.body.items.map((o: { startAt: string }) => o.startAt)).toEqual([
      '2027-03-06T12:00:00.000Z',
      '2027-03-13T12:00:00.000Z',
      '2027-03-20T11:00:00.000Z',
      '2027-03-27T11:00:00.000Z',
    ]);

    const deleted = await asCaddie(
      request(app).delete(`/caddies/me/availability/${created.body.id}`),
    );
    expect(deleted.status).toBe(204);
    const left = await asCaddie(request(app).get('/caddies/me/availability'));
    expect(left.body.items).toEqual([]);
  });
});
