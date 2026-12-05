import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createFirebaseAdmin } from '../src/auth/admin.js';
import { createFirebaseVerifier } from '../src/auth/verifier.js';
import { clubs } from '../src/db/schema/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

// Golfer searches a club's available caddies end to end, through the real
// membership, affiliation and availability endpoints, with ID tokens from the
// Firebase Auth emulator. Skipped unless FIREBASE_AUTH_EMULATOR_HOST is set:
//   docker compose up -d --wait firebase
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx vitest run test/search-emulator.test.ts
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

describe.skipIf(!emulatorHost)('caddie search against the Firebase Auth emulator', () => {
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

  it('pending member → 403; active member sees the caddie, then books them', async () => {
    const as = (token: string) => (r: request.Test) => r.auth(token, { type: 'bearer' });

    const asClub = as(await signUp(`club-${randomUUID()}@example.com`));
    const me = await asClub(request(app).get('/me'));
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

    // Caddie: profile, apply with a rate, get approved, publish Saturday mornings.
    const asCaddie = as(await signUp(`caddie-${randomUUID()}@example.com`));
    await asCaddie(request(app).post('/caddies/me')).send({ name: 'Emu', yearsExperience: 3 });
    const applied = await asCaddie(request(app).post(`/clubs/${club!.id}/affiliations`)).send({
      suggestedRateCents: 9_000,
    });
    await asClub(request(app).patch(`/clubs/me/affiliations/${applied.body.id}`)).send({
      status: 'approved',
    });
    const window = await asCaddie(request(app).post('/caddies/me/availability')).send({
      clubId: club!.id,
      startAt: '2027-03-06T07:00:00-05:00',
      endAt: '2027-03-06T13:00:00-05:00',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
    expect(window.status).toBe(201);

    // Golfer: profile, ask to join.
    const asGolfer = as(await signUp(`golfer-${randomUUID()}@example.com`));
    await asGolfer(request(app).post('/golfers/me')).send({ name: 'Gil', zipcode: '94110' });
    const joined = await asGolfer(request(app).post(`/clubs/${club!.id}/memberships`)).send({});
    const search = () =>
      asGolfer(
        request(app).get(`/clubs/${club!.id}/caddies/available?tee_time=2027-03-13T08:00:00-05:00`),
      );

    const pending = await search();
    expect(pending.status).toBe(403);
    expect(pending.body.error.code).toBe('membership_required');

    await asClub(request(app).patch(`/clubs/me/memberships/${joined.body.id}`)).send({
      status: 'active',
    });
    const found = await search();
    expect(found.status).toBe(200);
    expect(found.body.items).toEqual([
      expect.objectContaining({ name: 'Emu', yearsExperience: 3, suggestedRateCents: 9_000 }),
    ]);

    // BE-17: request the caddie found by the search; all three sides can read it.
    const requested = await asGolfer(request(app).post('/bookings')).send({
      clubId: club!.id,
      caddieId: found.body.items[0].id,
      teeTime: '2027-03-13T08:00:00-05:00',
    });
    expect(requested.status).toBe(201);
    expect(requested.body).toMatchObject({ status: 'requested', suggestedRateCents: 9_000 });
    for (const asSide of [asGolfer, asCaddie, asClub]) {
      const read = await asSide(request(app).get(`/bookings/${requested.body.id}`));
      expect(read.status).toBe(200);
    }
    // The caddie is now held: the search no longer lists them.
    expect((await search()).body.items).toEqual([]);

    // The club login and the caddie can't search: golfers only.
    const clubTries = await asClub(
      request(app).get(`/clubs/${club!.id}/caddies/available?tee_time=2027-03-13T08:00:00-05:00`),
    );
    expect(clubTries.status).toBe(403);
  });
});
