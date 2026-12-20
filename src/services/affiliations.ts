import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { caddieAffiliations, caddies, clubs } from '../db/schema/index.js';
import { caddieAffiliationUpdateSchema, type CaddieAffiliation } from '../db/zod.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import { fetchLimit, pageQuery, toPage, type Page } from '../http/pagination.js';
import { caddieAge } from './caddies.js';

/**
 * Caddie ↔ club roster (BE-13).
 *
 * Lifecycle:
 *
 *   caddie applies ──▶ pending ──(club approves)──▶ approved
 *                         │                           │
 *                         └──(club removes)──▶ removed ◀──(club removes)
 *                                                │
 *                     caddie re-applies ◀────────┘  (back to pending)
 *
 * The club has the final say: only the club moves a row to approved or
 * removed, and only the caddie moves a removed row back to pending (by
 * applying again). A club cannot re-approve a removed caddie directly, so a
 * caddie never lands back on a roster they did not ask to rejoin.
 */

export const affiliationStatuses = caddieAffiliations.status.enumValues;
export type AffiliationStatus = (typeof affiliationStatuses)[number];

/**
 * Upper bound for a suggested rate: $1,000 a loop. Postgres only checks >= 0;
 * this catches dollars typed into a cents field.
 */
export const MAX_SUGGESTED_RATE_CENTS = 100_000;

const suggestedRateCents = z
  .number()
  .int()
  .min(0)
  .max(MAX_SUGGESTED_RATE_CENTS)
  .nullable()
  .describe('Suggested rate per loop in cents, shown to golfers; null = not set');

/** Body of POST /clubs/{id}/affiliations. The rate is optional and can be set later. */
export const applyInput = z.object({ suggestedRateCents: suggestedRateCents.optional() }).strict();

/** Body of PUT /caddies/me/clubs/{id}/rate. */
export const setRateInput = z.object({ suggestedRateCents }).strict();

/**
 * Body of PATCH /clubs/me/affiliations/{id}: approve or remove, and/or set the
 * club-defined level (null clears it). `pending` is not a club action.
 */
export const updateAffiliationInput = z
  .object({
    status: z.enum(['approved', 'removed']).optional(),
    level: caddieAffiliationUpdateSchema.shape.level,
  })
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'Provide at least one field to update',
  });

/** ?status=&limit=&offset= for both roster lists. */
export const listAffiliationsQuery = pageQuery.extend({
  status: z.enum(affiliationStatuses).optional(),
});

export type ApplyInput = z.output<typeof applyInput>;
export type SetRateInput = z.output<typeof setRateInput>;
export type UpdateAffiliationInput = z.output<typeof updateAffiliationInput>;
export type ListAffiliationsQuery = z.output<typeof listAffiliationsQuery>;

type AffiliationFields = Pick<
  CaddieAffiliation,
  | 'id'
  | 'caddieId'
  | 'clubId'
  | 'status'
  | 'level'
  | 'suggestedRateCents'
  | 'loopsCompleted'
  | 'createdAt'
  | 'updatedAt'
>;

/** What a caddie sees: the affiliation plus the club it is with. */
export interface CaddieAffiliationView extends AffiliationFields {
  club: { id: string; name: string; logoUrl: string | null; timezone: string };
}

/** What a club sees: the affiliation plus the caddie's public profile and account status. */
export interface ClubAffiliationView extends AffiliationFields {
  caddie: {
    id: string;
    name: string;
    photoUrl: string | null;
    bio: string | null;
    yearsExperience: number;
    ratingAvg: number;
    ratingCount: number;
    status: 'active' | 'inactive' | 'suspended';
    /**
     * Club admins see the birth date of caddies who applied to or are on the
     * club's roster (BE-27); null once the club removed them.
     */
    birthDate: string | null;
    age: number | null;
    handicap: number | null;
    trainedAt: string | null;
  };
}

const affiliationColumns = {
  id: caddieAffiliations.id,
  caddieId: caddieAffiliations.caddieId,
  clubId: caddieAffiliations.clubId,
  status: caddieAffiliations.status,
  level: caddieAffiliations.level,
  suggestedRateCents: caddieAffiliations.suggestedRateCents,
  loopsCompleted: caddieAffiliations.loopsCompleted,
  createdAt: caddieAffiliations.createdAt,
  updatedAt: caddieAffiliations.updatedAt,
};

const caddieViewColumns = {
  ...affiliationColumns,
  club: { id: clubs.id, name: clubs.name, logoUrl: clubs.logoUrl, timezone: clubs.timezone },
};

const clubViewColumns = {
  ...affiliationColumns,
  caddie: {
    id: caddies.id,
    name: caddies.name,
    photoUrl: caddies.photoUrl,
    bio: caddies.bio,
    yearsExperience: caddies.yearsExperience,
    ratingAvg: caddies.ratingAvg,
    ratingCount: caddies.ratingCount,
    status: caddies.status,
    birthDate: caddies.birthDate,
    handicap: caddies.handicap,
    trainedAt: caddies.trainedAt,
  },
};

type ClubViewRow = Awaited<ReturnType<typeof clubViewQuery>>[number];

function toClubView(row: ClubViewRow): ClubAffiliationView {
  const { birthDate, ...caddie } = row.caddie;
  return {
    ...row,
    caddie: {
      ...caddie,
      birthDate: row.status === 'removed' ? null : birthDate,
      age: caddieAge(birthDate),
    },
  };
}

const notFound = () =>
  new NotFoundError('Affiliation not found', { code: 'affiliation_not_found' });

function caddieViewQuery(db: Db, where: SQL | undefined) {
  return db
    .select(caddieViewColumns)
    .from(caddieAffiliations)
    .innerJoin(clubs, eq(clubs.id, caddieAffiliations.clubId))
    .where(where);
}

function clubViewQuery(db: Db, where: SQL | undefined) {
  return db
    .select(clubViewColumns)
    .from(caddieAffiliations)
    .innerJoin(caddies, eq(caddies.id, caddieAffiliations.caddieId))
    .where(where);
}

async function caddieView(db: Db, affiliationId: string): Promise<CaddieAffiliationView> {
  const [row] = await caddieViewQuery(db, eq(caddieAffiliations.id, affiliationId));
  if (!row) throw notFound();
  return row;
}

async function clubView(db: Db, affiliationId: string): Promise<ClubAffiliationView> {
  const [row] = await clubViewQuery(db, eq(caddieAffiliations.id, affiliationId));
  if (!row) throw notFound();
  return toClubView(row);
}

// ---- Caddie side ----

/**
 * Apply to a club. Creates a `pending` affiliation, or turns a `removed` one
 * back into `pending` (keeping its level and loop count; the rate is replaced
 * only if one is sent). One atomic upsert, so concurrent applies can't create
 * two rows.
 *
 * 404 `club_not_found`; 409 `affiliation_pending` if already applied,
 * 409 `affiliation_approved` if already on the roster.
 */
export async function applyToClub(
  db: Db,
  caddieId: string,
  clubId: string,
  input: ApplyInput,
): Promise<CaddieAffiliationView> {
  const club = await db.query.clubs.findFirst({
    where: eq(clubs.id, clubId),
    columns: { id: true },
  });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });

  const rate = input.suggestedRateCents;
  const [row] = await db
    .insert(caddieAffiliations)
    .values({ caddieId, clubId, status: 'pending', suggestedRateCents: rate ?? null })
    .onConflictDoUpdate({
      target: [caddieAffiliations.caddieId, caddieAffiliations.clubId],
      set: {
        status: 'pending',
        updatedAt: new Date(),
        ...(rate !== undefined && { suggestedRateCents: rate }),
      },
      setWhere: eq(caddieAffiliations.status, 'removed'),
    })
    .returning({ id: caddieAffiliations.id });

  if (!row) {
    // The row exists and is pending or approved: the upsert's WHERE skipped it.
    const existing = await db.query.caddieAffiliations.findFirst({
      where: and(eq(caddieAffiliations.caddieId, caddieId), eq(caddieAffiliations.clubId, clubId)),
      columns: { id: true, status: true },
    });
    const details = existing ? { affiliationId: existing.id } : undefined;
    if (existing?.status === 'approved') {
      throw new ConflictError('You are already on this club’s roster', {
        code: 'affiliation_approved',
        details,
      });
    }
    throw new ConflictError('You have already applied to this club', {
      code: 'affiliation_pending',
      details,
    });
  }
  return caddieView(db, row.id);
}

/** The caller's affiliations (any status, or one), oldest first. */
export async function listCaddieAffiliations(
  db: Db,
  caddieId: string,
  q: ListAffiliationsQuery,
): Promise<Page<CaddieAffiliationView>> {
  const rows = await caddieViewQuery(
    db,
    and(
      eq(caddieAffiliations.caddieId, caddieId),
      q.status ? eq(caddieAffiliations.status, q.status) : undefined,
    ),
  )
    .orderBy(asc(caddieAffiliations.createdAt), asc(caddieAffiliations.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(rows, q);
}

/**
 * Set (or clear, with null) the caller's suggested rate at a club. Allowed
 * while pending or approved. 404 `affiliation_not_found` if the caddie never
 * applied there; 409 `affiliation_removed` if the club removed them.
 */
export async function setSuggestedRate(
  db: Db,
  caddieId: string,
  clubId: string,
  input: SetRateInput,
): Promise<CaddieAffiliationView> {
  const mine = and(
    eq(caddieAffiliations.caddieId, caddieId),
    eq(caddieAffiliations.clubId, clubId),
  );
  const [row] = await db
    .update(caddieAffiliations)
    .set({ suggestedRateCents: input.suggestedRateCents })
    .where(and(mine, inArray(caddieAffiliations.status, ['pending', 'approved'])))
    .returning({ id: caddieAffiliations.id });
  if (row) return caddieView(db, row.id);

  const existing = await db.query.caddieAffiliations.findFirst({
    where: mine,
    columns: { id: true },
  });
  if (!existing) {
    throw new NotFoundError('You have not applied to this club', {
      code: 'affiliation_not_found',
    });
  }
  throw new ConflictError('This club removed you from its roster; apply again first', {
    code: 'affiliation_removed',
    details: { affiliationId: existing.id },
  });
}

// ---- Club side ----

/** The club's applications and roster (any status, or one), oldest first. */
export async function listClubAffiliations(
  db: Db,
  clubId: string,
  q: ListAffiliationsQuery,
): Promise<Page<ClubAffiliationView>> {
  const rows = await clubViewQuery(
    db,
    and(
      eq(caddieAffiliations.clubId, clubId),
      q.status ? eq(caddieAffiliations.status, q.status) : undefined,
    ),
  )
    .orderBy(asc(caddieAffiliations.createdAt), asc(caddieAffiliations.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(rows.map(toClubView), q);
}

/** Statuses a club may move a row *from* to reach each target status. */
const allowedFrom: Record<'approved' | 'removed', AffiliationStatus[]> = {
  // Same-status is a no-op, so PATCH stays idempotent. removed → approved is
  // refused: the caddie re-applies first.
  approved: ['pending', 'approved'],
  removed: ['pending', 'approved', 'removed'],
};

/**
 * Approve, remove and/or set the level of one of the club's affiliations.
 * Another club's affiliation is a 404, the same as a missing one, so clubs
 * can't probe each other's rosters. 409 `affiliation_removed` when approving a
 * removed caddie (they must apply again).
 */
export async function updateClubAffiliation(
  db: Db,
  clubId: string,
  affiliationId: string,
  input: UpdateAffiliationInput,
): Promise<ClubAffiliationView> {
  const ours = and(eq(caddieAffiliations.id, affiliationId), eq(caddieAffiliations.clubId, clubId));
  const { status, level } = input;
  const [row] = await db
    .update(caddieAffiliations)
    .set({
      ...(status !== undefined && { status }),
      ...(level !== undefined && { level }),
    })
    .where(status ? and(ours, inArray(caddieAffiliations.status, allowedFrom[status])) : ours)
    .returning({ id: caddieAffiliations.id });
  if (row) return clubView(db, row.id);

  const existing = await db.query.caddieAffiliations.findFirst({
    where: ours,
    columns: { status: true },
  });
  if (!existing) throw notFound();
  throw new ConflictError(
    'This caddie was removed from your roster; they must apply again before you can approve them',
    { code: 'affiliation_removed', details: { status: existing.status } },
  );
}

// ---- Checks for other features ----

/**
 * The caddie's affiliation status at a club, or null if they never applied.
 * "Approved" is what lets a caddie publish availability (BE-15) and appear in
 * search (BE-16, which also needs caddies.status = 'active').
 */
export async function affiliationStatusAt(
  db: Db,
  caddieId: string,
  clubId: string,
): Promise<AffiliationStatus | null> {
  const row = await db.query.caddieAffiliations.findFirst({
    where: and(eq(caddieAffiliations.caddieId, caddieId), eq(caddieAffiliations.clubId, clubId)),
    columns: { status: true },
  });
  return row?.status ?? null;
}

/**
 * 409 `affiliation_not_approved` unless the caddie is on the club's roster
 * (approved). details.status is their current status there, or null if they
 * never applied. Use before a caddie acts at a club:
 *
 *   await assertApprovedAffiliation(db, profileOf(req, 'caddie').id, clubId);
 */
export async function assertApprovedAffiliation(
  db: Db,
  caddieId: string,
  clubId: string,
): Promise<void> {
  const status = await affiliationStatusAt(db, caddieId, clubId);
  if (status === 'approved') return;
  throw new ConflictError('You must be on this club’s approved roster first', {
    code: 'affiliation_not_approved',
    details: { clubId, status },
  });
}
