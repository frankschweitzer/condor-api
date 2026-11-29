import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  golfers,
  users,
} from '../src/db/schema/index.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let testDb: TestDatabase;
let n = 0;

beforeAll(async () => {
  testDb = await createTestDatabase();
});

afterAll(async () => {
  await testDb?.destroy();
});

/** Postgres error from a rejected Drizzle query (wrapped in .cause). */
async function pgError(p: Promise<unknown>): Promise<{ code: string; constraint?: string }> {
  try {
    await p;
  } catch (err) {
    return (err as { cause: { code: string; constraint?: string } }).cause;
  }
  throw new Error('expected query to fail');
}

async function newUser() {
  const [user] = await testDb.db
    .insert(users)
    .values({ firebaseUid: `uid-${++n}` })
    .returning();
  return user!;
}

async function newClub() {
  const user = await newUser();
  const [club] = await testDb.db
    .insert(clubs)
    .values({ userId: user.id, name: `Club ${n}`, address: 'x', zipcode: '08021', timezone: 'UTC' })
    .returning();
  return club!;
}

async function newGolfer() {
  const user = await newUser();
  const [golfer] = await testDb.db
    .insert(golfers)
    .values({ userId: user.id, name: 'G', zipcode: '94110' })
    .returning();
  return golfer!;
}

async function newCaddie() {
  const user = await newUser();
  const [caddie] = await testDb.db
    .insert(caddies)
    .values({ userId: user.id, name: 'C' })
    .returning();
  return caddie!;
}

describe('club_memberships', () => {
  it('defaults to a pending member with no member number', async () => {
    const [golfer, club] = [await newGolfer(), await newClub()];
    const [m] = await testDb.db
      .insert(clubMemberships)
      .values({ golferId: golfer.id, clubId: club.id })
      .returning();
    expect(m).toMatchObject({ role: 'member', status: 'pending', memberNumber: null });
    expect(m!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(m!.createdAt).toBeInstanceOf(Date);
  });

  it('allows one membership per golfer and club', async () => {
    const [golfer, club, other] = [await newGolfer(), await newClub(), await newClub()];
    await testDb.db.insert(clubMemberships).values({ golferId: golfer.id, clubId: club.id });
    // Same golfer at another club is fine.
    await testDb.db.insert(clubMemberships).values({ golferId: golfer.id, clubId: other.id });
    const err = await pgError(
      testDb.db
        .insert(clubMemberships)
        .values({ golferId: golfer.id, clubId: club.id, role: 'guest' }),
    );
    expect(err).toMatchObject({ code: '23505', constraint: 'club_memberships_golfer_club_unique' });
  });

  it('rejects unknown role and status values', async () => {
    const [golfer, club] = [await newGolfer(), await newClub()];
    const role = await pgError(
      testDb.db.execute(
        sql`insert into club_memberships (golfer_id, club_id, role) values (${golfer.id}, ${club.id}, 'owner')`,
      ),
    );
    expect(role.code).toBe('22P02');
    const status = await pgError(
      testDb.db.execute(
        sql`insert into club_memberships (golfer_id, club_id, status) values (${golfer.id}, ${club.id}, 'approved')`,
      ),
    );
    expect(status.code).toBe('22P02');
  });

  it('refuses to delete a golfer or club that has a membership', async () => {
    const [golfer, club] = [await newGolfer(), await newClub()];
    await testDb.db.insert(clubMemberships).values({ golferId: golfer.id, clubId: club.id });
    const g = await pgError(testDb.db.delete(golfers).where(eq(golfers.id, golfer.id)));
    expect(g).toMatchObject({
      code: '23503',
      constraint: 'club_memberships_golfer_id_golfers_id_fk',
    });
    const c = await pgError(testDb.db.delete(clubs).where(eq(clubs.id, club.id)));
    expect(c).toMatchObject({ code: '23503', constraint: 'club_memberships_club_id_clubs_id_fk' });
    // Deleting the golfer's user would cascade to the golfer, so it's refused too.
    const u = await pgError(testDb.db.delete(users).where(eq(users.id, golfer.userId)));
    expect(u.code).toBe('23503');
  });

  it('loads memberships through relations', async () => {
    const [golfer, club] = [await newGolfer(), await newClub()];
    await testDb.db
      .insert(clubMemberships)
      .values({ golferId: golfer.id, clubId: club.id, memberNumber: 'M-42', status: 'active' });
    const found = await testDb.db.query.golfers.findFirst({
      where: eq(golfers.id, golfer.id),
      with: { memberships: { with: { club: true } } },
    });
    expect(found?.memberships).toHaveLength(1);
    expect(found?.memberships[0]).toMatchObject({ memberNumber: 'M-42', status: 'active' });
    expect(found?.memberships[0]?.club.id).toBe(club.id);
  });
});

describe('caddie_affiliations', () => {
  it('defaults to pending with zero loops and no level', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const [a] = await testDb.db
      .insert(caddieAffiliations)
      .values({ caddieId: caddie.id, clubId: club.id, suggestedRateCents: 10000 })
      .returning();
    expect(a).toMatchObject({
      status: 'pending',
      loopsCompleted: 0,
      level: null,
      suggestedRateCents: 10000,
    });
  });

  it('allows one affiliation per caddie and club', async () => {
    const [caddie, club, other] = [await newCaddie(), await newClub(), await newClub()];
    const row = { caddieId: caddie.id, clubId: club.id, suggestedRateCents: 9000 };
    await testDb.db.insert(caddieAffiliations).values(row);
    await testDb.db.insert(caddieAffiliations).values({ ...row, clubId: other.id });
    const err = await pgError(testDb.db.insert(caddieAffiliations).values(row));
    expect(err).toMatchObject({
      code: '23505',
      constraint: 'caddie_affiliations_caddie_club_unique',
    });
  });

  it('lets a caddie apply before setting a rate', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const [a] = await testDb.db
      .insert(caddieAffiliations)
      .values({ caddieId: caddie.id, clubId: club.id })
      .returning();
    expect(a!.suggestedRateCents).toBeNull();
    const [updated] = await testDb.db
      .update(caddieAffiliations)
      .set({ suggestedRateCents: 11000 })
      .where(eq(caddieAffiliations.id, a!.id))
      .returning();
    expect(updated!.suggestedRateCents).toBe(11000);
  });

  it('rejects negative rates and loop counts', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const rate = await pgError(
      testDb.db
        .insert(caddieAffiliations)
        .values({ caddieId: caddie.id, clubId: club.id, suggestedRateCents: -1 }),
    );
    expect(rate).toMatchObject({
      code: '23514',
      constraint: 'caddie_affiliations_rate_nonnegative',
    });
    const loops = await pgError(
      testDb.db.insert(caddieAffiliations).values({
        caddieId: caddie.id,
        clubId: club.id,
        suggestedRateCents: 0,
        loopsCompleted: -1,
      }),
    );
    expect(loops).toMatchObject({
      code: '23514',
      constraint: 'caddie_affiliations_loops_nonnegative',
    });
  });

  it('rejects an unknown status', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    const err = await pgError(
      testDb.db.execute(
        sql`insert into caddie_affiliations (caddie_id, club_id, suggested_rate_cents, status) values (${caddie.id}, ${club.id}, 0, 'active')`,
      ),
    );
    expect(err.code).toBe('22P02');
  });

  it('refuses to delete a caddie or club that has an affiliation', async () => {
    const [caddie, club] = [await newCaddie(), await newClub()];
    await testDb.db
      .insert(caddieAffiliations)
      .values({ caddieId: caddie.id, clubId: club.id, suggestedRateCents: 0 });
    const c = await pgError(testDb.db.delete(caddies).where(eq(caddies.id, caddie.id)));
    expect(c).toMatchObject({
      code: '23503',
      constraint: 'caddie_affiliations_caddie_id_caddies_id_fk',
    });
    const cl = await pgError(testDb.db.delete(clubs).where(eq(clubs.id, club.id)));
    expect(cl).toMatchObject({
      code: '23503',
      constraint: 'caddie_affiliations_club_id_clubs_id_fk',
    });
  });

  it("lists a club's bookable caddies: approved affiliation and active caddie", async () => {
    const club = await newClub();
    const [ok, pending, suspended] = [await newCaddie(), await newCaddie(), await newCaddie()];
    await testDb.db
      .update(caddies)
      .set({ status: 'suspended' })
      .where(eq(caddies.id, suspended.id));
    await testDb.db.insert(caddieAffiliations).values([
      { caddieId: ok.id, clubId: club.id, suggestedRateCents: 0, status: 'approved', level: 'A' },
      { caddieId: pending.id, clubId: club.id, suggestedRateCents: 0 },
      { caddieId: suspended.id, clubId: club.id, suggestedRateCents: 0, status: 'approved' },
    ]);
    const roster = await testDb.db.query.clubs.findFirst({
      where: eq(clubs.id, club.id),
      with: { caddieAffiliations: { with: { caddie: true } } },
    });
    const bookable = roster!.caddieAffiliations
      .filter((a) => a.status === 'approved' && a.caddie.status === 'active')
      .map((a) => a.caddie.id);
    expect(roster!.caddieAffiliations).toHaveLength(3);
    expect(bookable).toEqual([ok.id]);
  });
});
