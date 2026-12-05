import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { VerifiedToken } from '../src/auth/verifier.js';
import {
  availabilities,
  caddieAffiliations,
  caddies,
  clubs,
  users,
} from '../src/db/schema/index.js';
import { caddiesWithWindowCovering, hasWindowCovering } from '../src/services/availability.js';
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

async function seedClub(timezone = 'America/New_York') {
  const { token, userId } = await newUser('club');
  const [club] = await testDb.db
    .insert(clubs)
    .values({ userId, name: 'Pine Valley', address: '1 Main St', zipcode: '08021', timezone })
    .returning();
  return { token, id: club!.id };
}

async function seedCaddie() {
  const { token, userId } = await newUser('caddie');
  const [caddie] = await testDb.db
    .insert(caddies)
    .values({ userId, name: 'Bagger Vance', yearsExperience: 7 })
    .returning();
  return { token, id: caddie!.id };
}

type Status = 'pending' | 'approved' | 'removed';
async function affiliate(caddieId: string, clubId: string, status: Status = 'approved') {
  await testDb.db
    .insert(caddieAffiliations)
    .values({ caddieId, clubId, status })
    .onConflictDoUpdate({
      target: [caddieAffiliations.caddieId, caddieAffiliations.clubId],
      set: { status },
    });
}

/** A caddie approved at a fresh New York club. */
async function rostered() {
  const club = await seedClub();
  const caddie = await seedCaddie();
  await affiliate(caddie.id, club.id);
  return { club, caddie };
}

const as = (token: string | null, r: request.Test) =>
  token ? r.auth(token, { type: 'bearer' }) : r;
const create = (token: string | null, body: object) =>
  as(token, request(app).post('/caddies/me/availability')).send(body);
const list = (token: string, query = '') =>
  as(token, request(app).get(`/caddies/me/availability${query}`));
const patch = (token: string, id: string, body: object) =>
  as(token, request(app).patch(`/caddies/me/availability/${id}`)).send(body);
const del = (token: string, id: string) =>
  as(token, request(app).delete(`/caddies/me/availability/${id}`));
const occurrences = (token: string, query: string) =>
  as(token, request(app).get(`/caddies/me/availability/occurrences?${query}`));

// Sat 6 Mar 2027, 7am–1pm New York (EST, UTC-5).
const saturdays = (clubId: string, extra: object = {}) => ({
  clubId,
  startAt: '2027-03-06T07:00:00-05:00',
  endAt: '2027-03-06T13:00:00-05:00',
  recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
  ...extra,
});
const oneOff = (clubId: string, extra: object = {}) => ({
  clubId,
  startAt: '2027-05-01T12:00:00Z',
  endAt: '2027-05-01T20:00:00Z',
  ...extra,
});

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

describe('POST /caddies/me/availability', () => {
  it('401 without a token; 403 without a caddie profile', async () => {
    const club = await seedClub();
    expect((await create(null, oneOff(club.id))).status).toBe(401);
    for (const token of ['golfer', club.token]) {
      const res = await create(token, oneOff(club.id));
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ requiredRoles: ['caddie'] });
    }
  });

  it('creates a one-off window, stored and returned in UTC, with the club timezone', async () => {
    const { club, caddie } = await rostered();
    const res = await create(
      caddie.token,
      oneOff(club.id, { startAt: '2027-05-01T08:00:00-04:00', endAt: '2027-05-01T16:00:00-04:00' }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      caddieId: caddie.id,
      clubId: club.id,
      startAt: '2027-05-01T12:00:00.000Z',
      endAt: '2027-05-01T20:00:00.000Z',
      recurrenceRule: null,
      club: { id: club.id, name: 'Pine Valley', timezone: 'America/New_York' },
    });
    const [row] = await testDb.db
      .select()
      .from(availabilities)
      .where(eq(availabilities.id, res.body.id));
    expect(row!.startAt.toISOString()).toBe('2027-05-01T12:00:00.000Z');
  });

  it('creates a recurring window', async () => {
    const { club, caddie } = await rostered();
    const res = await create(caddie.token, saturdays(club.id));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      startAt: '2027-03-06T12:00:00.000Z',
      endAt: '2027-03-06T18:00:00.000Z',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
  });

  it('allows overlapping windows at different clubs (and at the same club)', async () => {
    const { club, caddie } = await rostered();
    const other = await seedClub('America/Chicago');
    await affiliate(caddie.id, other.id);
    expect((await create(caddie.token, oneOff(club.id))).status).toBe(201);
    expect((await create(caddie.token, oneOff(other.id))).status).toBe(201);
    expect((await create(caddie.token, oneOff(club.id))).status).toBe(201);
  });

  it('409 affiliation_not_approved unless on the club’s approved roster', async () => {
    const club = await seedClub();
    const caddie = await seedCaddie();
    for (const status of [null, 'pending', 'removed'] as const) {
      if (status) await affiliate(caddie.id, club.id, status);
      const res = await create(caddie.token, oneOff(club.id));
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'affiliation_not_approved',
        details: { clubId: club.id, status },
      });
    }
  });

  it('404 club_not_found for an unknown club', async () => {
    const { caddie } = await rostered();
    const res = await create(caddie.token, oneOff(randomUUID()));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('club_not_found');
  });

  it('400 for unknown or server-owned keys, local times without an offset, or bad RRULEs', async () => {
    const { club, caddie } = await rostered();
    let res = await create(
      caddie.token,
      oneOff(club.id, { caddieId: caddie.id, id: randomUUID() }),
    );
    expect(res.status).toBe(400);
    expect(fields(res)).toEqual(['']);

    res = await create(caddie.token, oneOff(club.id, { startAt: '2027-05-01T08:00:00' }));
    expect(res.status).toBe(400);
    expect(fields(res)).toEqual(['startAt']);

    for (const recurrenceRule of [
      'FREQ=MONTHLY',
      'FREQ=WEEKLY;BYMONTH=3',
      'weekly',
      'RRULE:FREQ=WEEKLY',
    ]) {
      res = await create(caddie.token, saturdays(club.id, { recurrenceRule }));
      expect(res.status, recurrenceRule).toBe(400);
      expect(fields(res)).toEqual(['recurrenceRule']);
    }

    res = await create(caddie.token, { clubId: 'nope' });
    expect(res.status).toBe(400);
    expect(fields(res)).toEqual(['clubId', 'endAt', 'startAt']);
  });

  it('422 invalid_window for end ≤ start or longer than 24h', async () => {
    const { club, caddie } = await rostered();
    for (const endAt of ['2027-05-01T12:00:00Z', '2027-05-01T11:00:00Z', '2027-05-02T12:00:01Z']) {
      const res = await create(caddie.token, oneOff(club.id, { endAt }));
      expect(res.status, endAt).toBe(422);
      expect(res.body.error.code).toBe('invalid_window');
    }
  });

  it('422 window_in_past for a one-off window that has ended; recurring may start in the past', async () => {
    const { club, caddie } = await rostered();
    const past = { startAt: '2026-01-03T12:00:00Z', endAt: '2026-01-03T18:00:00Z' };
    const res = await create(caddie.token, oneOff(club.id, past));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('window_in_past');
    expect(
      (await create(caddie.token, { ...oneOff(club.id, past), recurrenceRule: 'FREQ=WEEKLY' }))
        .status,
    ).toBe(201);
  });

  it('422 invalid_recurrence when startAt’s weekday in the club timezone isn’t in BYDAY', async () => {
    const { club, caddie } = await rostered();
    // Sunday 02:00 UTC is still Saturday 9pm in New York.
    const res = await create(caddie.token, {
      clubId: club.id,
      startAt: '2027-03-07T02:00:00Z',
      endAt: '2027-03-07T04:00:00Z',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SU',
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'invalid_recurrence',
      details: { timezone: 'America/New_York', weekday: 'SA', byDay: ['SU'] },
    });

    const until = await create(
      caddie.token,
      saturdays(club.id, { recurrenceRule: 'FREQ=WEEKLY;UNTIL=20270101T000000Z' }),
    );
    expect(until.status).toBe(422);
    expect(until.body.error.code).toBe('invalid_recurrence');
  });
});

describe('GET /caddies/me/availability', () => {
  it('lists only the caller’s windows, by start, filterable by club, paginated', async () => {
    const { club, caddie } = await rostered();
    const other = await seedClub();
    await affiliate(caddie.id, other.id);
    const late = await create(
      caddie.token,
      oneOff(club.id, { startAt: '2027-06-01T12:00:00Z', endAt: '2027-06-01T13:00:00Z' }),
    );
    const early = await create(caddie.token, oneOff(club.id));
    const elsewhere = await create(caddie.token, oneOff(other.id));
    const stranger = await rostered();
    await create(stranger.caddie.token, oneOff(stranger.club.id));

    const all = await list(caddie.token);
    expect(all.status).toBe(200);
    expect(all.body.items.map((w: { id: string }) => w.id).sort()).toEqual(
      [late.body.id, early.body.id, elsewhere.body.id].sort(),
    );

    const atClub = await list(caddie.token, `?clubId=${club.id}&limit=1`);
    expect(atClub.body.items.map((w: { id: string }) => w.id)).toEqual([early.body.id]);
    expect(atClub.body.page).toEqual({ limit: 1, offset: 0, nextOffset: 1 });
    const next = await list(caddie.token, `?clubId=${club.id}&limit=1&offset=1`);
    expect(next.body.items.map((w: { id: string }) => w.id)).toEqual([late.body.id]);
    expect(next.body.page.nextOffset).toBeNull();

    expect((await list(caddie.token, '?clubId=nope')).status).toBe(400);
  });
});

describe('PATCH /caddies/me/availability/{id}', () => {
  it('changes times and recurrence; null makes a recurring window one-off', async () => {
    const { club, caddie } = await rostered();
    const { body: w } = await create(caddie.token, saturdays(club.id));
    let res = await patch(caddie.token, w.id, { endAt: '2027-03-06T15:00:00-05:00' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      endAt: '2027-03-06T20:00:00.000Z',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    });
    expect(new Date(res.body.updatedAt) >= new Date(w.updatedAt)).toBe(true);

    res = await patch(caddie.token, w.id, { recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA,SU;COUNT=8' });
    expect(res.body.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=SA,SU;COUNT=8');

    res = await patch(caddie.token, w.id, { recurrenceRule: null });
    expect(res.status).toBe(200);
    expect(res.body.recurrenceRule).toBeNull();
  });

  it('checks the merged window: 422 when the new end is before the stored start', async () => {
    const { club, caddie } = await rostered();
    const { body: w } = await create(caddie.token, oneOff(club.id));
    const res = await patch(caddie.token, w.id, { endAt: '2027-05-01T11:00:00Z' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('invalid_window');
  });

  it('400 for an empty or non-strict body (clubId can’t change); 404 for another caddie’s window', async () => {
    const { club, caddie } = await rostered();
    const { body: w } = await create(caddie.token, oneOff(club.id));
    expect((await patch(caddie.token, w.id, {})).status).toBe(400);
    expect((await patch(caddie.token, w.id, { clubId: club.id })).status).toBe(400);
    expect((await patch(caddie.token, 'nope', { endAt: '2027-05-01T21:00:00Z' })).status).toBe(400);

    const stranger = await seedCaddie();
    const res = await patch(stranger.token, w.id, { endAt: '2027-05-01T21:00:00Z' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('availability_not_found');
  });

  it('409 affiliation_not_approved once the club removed the caddie', async () => {
    const { club, caddie } = await rostered();
    const { body: w } = await create(caddie.token, oneOff(club.id));
    await affiliate(caddie.id, club.id, 'removed');
    const res = await patch(caddie.token, w.id, { endAt: '2027-05-01T21:00:00Z' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'affiliation_not_approved',
      details: { status: 'removed' },
    });
  });
});

describe('DELETE /caddies/me/availability/{id}', () => {
  it('204, then 404; another caddie’s window is a 404 and survives', async () => {
    const { club, caddie } = await rostered();
    const { body: mine } = await create(caddie.token, oneOff(club.id));
    const stranger = await rostered();
    const { body: theirs } = await create(stranger.caddie.token, oneOff(stranger.club.id));

    expect((await del(caddie.token, theirs.id)).status).toBe(404);
    expect((await del(caddie.token, mine.id)).status).toBe(204);
    const again = await del(caddie.token, mine.id);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('availability_not_found');
    const left = await testDb.db
      .select()
      .from(availabilities)
      .where(eq(availabilities.id, theirs.id));
    expect(left).toHaveLength(1);
  });

  it('works after the caddie was removed from the roster', async () => {
    const { club, caddie } = await rostered();
    const { body: w } = await create(caddie.token, oneOff(club.id));
    await affiliate(caddie.id, club.id, 'removed');
    expect((await del(caddie.token, w.id)).status).toBe(204);
  });
});

describe('GET /caddies/me/availability/occurrences', () => {
  it('expands recurring windows in the club timezone across DST, merged with one-offs', async () => {
    const { club, caddie } = await rostered();
    const { body: rec } = await create(caddie.token, saturdays(club.id));
    const { body: once } = await create(
      caddie.token,
      oneOff(club.id, { startAt: '2027-03-17T13:00:00Z', endAt: '2027-03-17T17:00:00Z' }),
    );
    const res = await occurrences(
      caddie.token,
      'from=2027-03-01T00:00:00Z&to=2027-04-01T00:00:00Z',
    );
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      {
        availabilityId: rec.id,
        clubId: club.id,
        timezone: 'America/New_York',
        startAt: '2027-03-06T12:00:00.000Z',
        endAt: '2027-03-06T18:00:00.000Z',
      },
      {
        availabilityId: rec.id,
        clubId: club.id,
        timezone: 'America/New_York',
        startAt: '2027-03-13T12:00:00.000Z',
        endAt: '2027-03-13T18:00:00.000Z',
      },
      {
        availabilityId: once.id,
        clubId: club.id,
        timezone: 'America/New_York',
        startAt: '2027-03-17T13:00:00.000Z',
        endAt: '2027-03-17T17:00:00.000Z',
      },
      {
        availabilityId: rec.id,
        clubId: club.id,
        timezone: 'America/New_York',
        startAt: '2027-03-20T11:00:00.000Z',
        endAt: '2027-03-20T17:00:00.000Z',
      },
      {
        availabilityId: rec.id,
        clubId: club.id,
        timezone: 'America/New_York',
        startAt: '2027-03-27T11:00:00.000Z',
        endAt: '2027-03-27T17:00:00.000Z',
      },
    ]);
  });

  it('400 when to ≤ from, the range is over 62 days, or a bound has no offset', async () => {
    const { caddie } = await rostered();
    for (const q of [
      'from=2027-03-01T00:00:00Z&to=2027-03-01T00:00:00Z',
      'from=2027-03-01T00:00:00Z&to=2027-05-03T00:00:00Z',
      'from=2027-03-01T00:00:00&to=2027-03-05T00:00:00Z',
      'to=2027-03-05T00:00:00Z',
    ]) {
      const res = await occurrences(caddie.token, q);
      expect(res.status, q).toBe(400);
    }
  });
});

describe('caddiesWithWindowCovering / hasWindowCovering (for BE-16 search)', () => {
  it('finds caddies whose windows at the club cover [T, T + round)', async () => {
    const club = await seedClub();
    const other = await seedClub();
    const [weekly, split, short, elsewhere, none] = await Promise.all(
      Array.from({ length: 5 }, () => seedCaddie()),
    );
    for (const c of [weekly!, split!, short!]) await affiliate(c.id, club.id);
    await affiliate(elsewhere!.id, other.id);
    await affiliate(none!.id, club.id);

    // 8:00am EDT on Sat 20 Mar 2027, 270-minute round: 12:00Z–16:30Z.
    const tee = new Date('2027-03-20T12:00:00Z');
    const end = new Date(tee.getTime() + 270 * 60_000);

    await create(weekly!.token, saturdays(club.id));
    // Two touching one-offs join up: 11:00Z–14:00Z and 14:00Z–17:00Z.
    await create(
      split!.token,
      oneOff(club.id, { startAt: '2027-03-20T11:00:00Z', endAt: '2027-03-20T14:00:00Z' }),
    );
    await create(
      split!.token,
      oneOff(club.id, { startAt: '2027-03-20T14:00:00Z', endAt: '2027-03-20T17:00:00Z' }),
    );
    // Ends before the round does.
    await create(
      short!.token,
      oneOff(club.id, { startAt: '2027-03-20T11:00:00Z', endAt: '2027-03-20T16:00:00Z' }),
    );
    // Covers the time, but at another club.
    await create(elsewhere!.token, saturdays(other.id));

    const found = await caddiesWithWindowCovering(testDb.db, club.id, tee, end);
    expect([...found].sort()).toEqual([weekly!.id, split!.id].sort());

    const limited = await caddiesWithWindowCovering(testDb.db, club.id, tee, end, [
      weekly!.id,
      short!.id,
    ]);
    expect([...limited]).toEqual([weekly!.id]);
    expect((await caddiesWithWindowCovering(testDb.db, club.id, tee, end, [])).size).toBe(0);

    expect(await hasWindowCovering(testDb.db, weekly!.id, club.id, tee, end)).toBe(true);
    expect(await hasWindowCovering(testDb.db, short!.id, club.id, tee, end)).toBe(false);
    expect(await hasWindowCovering(testDb.db, elsewhere!.id, club.id, tee, end)).toBe(false);

    // The following Saturday at the same local time (still EDT) is covered too; Sunday isn't.
    const nextSat = new Date('2027-03-27T12:00:00Z');
    expect(
      await hasWindowCovering(
        testDb.db,
        weekly!.id,
        club.id,
        nextSat,
        new Date(nextSat.getTime() + 270 * 60_000),
      ),
    ).toBe(true);
    const sunday = new Date('2027-03-21T12:00:00Z');
    expect(
      await hasWindowCovering(
        testDb.db,
        weekly!.id,
        club.id,
        sunday,
        new Date(sunday.getTime() + 60_000),
      ),
    ).toBe(false);

    // Sanity: the rows really are where we think.
    const rows = await testDb.db
      .select()
      .from(availabilities)
      .where(and(eq(availabilities.caddieId, split!.id), eq(availabilities.clubId, club.id)));
    expect(rows).toHaveLength(2);
  });
});
