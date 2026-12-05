import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { isUniqueViolation, pgErrorOf } from '../db/errors.js';
import { clubMemberships, clubs, golfers } from '../db/schema/index.js';
import {
  clubMembershipInsertSchema,
  clubMembershipUpdateSchema,
  type ClubMembership,
} from '../db/zod.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../http/errors.js';
import { fetchLimit, pageQuery, toPage, type Page } from '../http/pagination.js';

// Golfer ↔ club memberships (BE-14). A golfer asks to join a club; the row
// starts `pending` and the club approves (`active`) or revokes (`revoked`) it.
// Only `active` members may search caddies or book at the club: callers check
// that with isActiveMember() / assertActiveMember().

export type MembershipStatus = ClubMembership['status'];

/**
 * Status changes a club may make. `revoked → active` lets a club reinstate a
 * golfer: the (golfer, club) pair is unique, so the golfer can't re-apply.
 * Setting the status a membership already has is a no-op, not an error.
 */
const allowedTransitions: Record<MembershipStatus, readonly MembershipStatus[]> = {
  pending: ['active', 'revoked'],
  active: ['revoked'],
  revoked: ['active'],
};

// ---- Request schemas ----

/** Body of POST /clubs/:id/memberships. Status is server-owned (always starts `pending`). */
export const createMembershipInput = clubMembershipInsertSchema
  .pick({ role: true, memberNumber: true })
  .strict();

/**
 * Body of PATCH /clubs/me/memberships/:id: approve (`status: 'active'`),
 * revoke (`status: 'revoked'`), and/or correct role / member number. At least
 * one field; `pending` can't be set by the club; `memberNumber: null` clears it.
 */
export const updateMembershipInput = clubMembershipUpdateSchema
  .pick({ role: true, memberNumber: true })
  .extend({ status: z.enum(['active', 'revoked']).optional() })
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'Provide at least one field to update',
  });

const statusFilter = z.object({
  status: z.enum(clubMemberships.status.enumValues).optional(),
});

/** Query of GET /clubs/me/memberships and GET /golfers/me/memberships. */
export const listMembershipsQuery = pageQuery.extend(statusFilter.shape);
export type ListMembershipsQuery = z.output<typeof listMembershipsQuery>;

// ---- Views ----

/** A membership as the club sees it: with who the golfer is. */
export type ClubMembershipView = ClubMembership & {
  golfer: { id: string; name: string; handicap: number | null; photoUrl: string | null };
};

/** A membership as the golfer sees it: with which club it is. */
export type GolferMembershipView = ClubMembership & {
  club: { id: string; name: string; logoUrl: string | null };
};

const golferSummary = {
  id: golfers.id,
  name: golfers.name,
  handicap: golfers.handicap,
  photoUrl: golfers.photoUrl,
};
const clubSummary = { id: clubs.id, name: clubs.name, logoUrl: clubs.logoUrl };

const notFound = () => new NotFoundError('Membership not found', { code: 'membership_not_found' });

// ---- Golfer side ----

/**
 * Ask to join a club; the new membership is `pending`. 404 `club_not_found`
 * for an unknown club; 409 `membership_exists` if the golfer already has a
 * membership there (in any status; details carry its id and status).
 */
export async function requestMembership(
  db: Db,
  golferId: string,
  clubId: string,
  input: z.output<typeof createMembershipInput>,
): Promise<ClubMembership> {
  try {
    const [membership] = await db
      .insert(clubMemberships)
      .values({ ...input, golferId, clubId, status: 'pending' })
      .returning();
    return membership!;
  } catch (err) {
    if (isUniqueViolation(err, 'club_memberships_golfer_club_unique')) {
      const existing = await findMembership(db, golferId, clubId);
      throw new ConflictError('You already have a membership at this club', {
        code: 'membership_exists',
        details: existing ? { membershipId: existing.id, status: existing.status } : undefined,
        cause: err,
      });
    }
    const pg = pgErrorOf(err);
    if (pg?.code === '23503' && pg.constraint === 'club_memberships_club_id_clubs_id_fk') {
      throw new NotFoundError('Club not found', { code: 'club_not_found', cause: err });
    }
    throw err;
  }
}

/** The golfer's memberships, newest first, each with a club summary. */
export async function listGolferMemberships(
  db: Db,
  golferId: string,
  q: ListMembershipsQuery,
): Promise<Page<GolferMembershipView>> {
  const rows = await db
    .select({ membership: clubMemberships, club: clubSummary })
    .from(clubMemberships)
    .innerJoin(clubs, eq(clubs.id, clubMemberships.clubId))
    .where(where(eq(clubMemberships.golferId, golferId), q.status))
    .orderBy(desc(clubMemberships.createdAt), desc(clubMemberships.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(
    rows.map((r) => ({ ...r.membership, club: r.club })),
    q,
  );
}

// ---- Club side ----

/** The club's memberships (optionally one status), newest first, each with a golfer summary. */
export async function listClubMemberships(
  db: Db,
  clubId: string,
  q: ListMembershipsQuery,
): Promise<Page<ClubMembershipView>> {
  const rows = await db
    .select({ membership: clubMemberships, golfer: golferSummary })
    .from(clubMemberships)
    .innerJoin(golfers, eq(golfers.id, clubMemberships.golferId))
    .where(where(eq(clubMemberships.clubId, clubId), q.status))
    .orderBy(desc(clubMemberships.createdAt), desc(clubMemberships.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(
    rows.map((r) => ({ ...r.membership, golfer: r.golfer })),
    q,
  );
}

/**
 * Approve, revoke or edit one of the club's own memberships. A membership of
 * another club is a 404 `membership_not_found` (same as one that doesn't
 * exist), so clubs can't probe each other's members. A status change outside
 * allowedTransitions is a 409 `invalid_membership_transition`.
 */
export async function updateClubMembership(
  db: Db,
  clubId: string,
  membershipId: string,
  changes: z.output<typeof updateMembershipInput>,
): Promise<ClubMembership> {
  return db.transaction(async (tx) => {
    const ownedByClub = and(
      eq(clubMemberships.id, membershipId),
      eq(clubMemberships.clubId, clubId),
    );
    // Lock the row so two concurrent PATCHes can't both pass the transition check.
    const [current] = await tx.select().from(clubMemberships).where(ownedByClub).for('update');
    if (!current) throw notFound();

    const { status } = changes;
    if (
      status &&
      status !== current.status &&
      !allowedTransitions[current.status].includes(status)
    ) {
      throw new ConflictError(`Cannot change a ${current.status} membership to ${status}`, {
        code: 'invalid_membership_transition',
        details: { from: current.status, to: status },
      });
    }

    const [updated] = await tx.update(clubMemberships).set(changes).where(ownedByClub).returning();
    return updated!;
  });
}

// ---- Shared checks (BE-16 search, BE-17 booking) ----

export async function findMembership(
  db: Db,
  golferId: string,
  clubId: string,
): Promise<ClubMembership | undefined> {
  return db.query.clubMemberships.findFirst({
    where: and(eq(clubMemberships.golferId, golferId), eq(clubMemberships.clubId, clubId)),
  });
}

/** True only if the golfer's membership at the club is `active` (not pending, not revoked). */
export async function isActiveMember(db: Db, golferId: string, clubId: string): Promise<boolean> {
  return (await findMembership(db, golferId, clubId))?.status === 'active';
}

/**
 * 403 `membership_required` unless the golfer is an active member of the club.
 * Use before searching caddies or booking at a club:
 *
 *   await assertActiveMember(db, profileOf(req, 'golfer').id, clubId);
 *
 * details.status is the golfer's current status there, or null if none.
 */
export async function assertActiveMember(db: Db, golferId: string, clubId: string): Promise<void> {
  const membership = await findMembership(db, golferId, clubId);
  if (membership?.status === 'active') return;
  throw new ForbiddenError('Only active members of this club can do this', {
    code: 'membership_required',
    details: { clubId, status: membership?.status ?? null },
  });
}

function where(base: SQL, status: MembershipStatus | undefined): SQL | undefined {
  return status ? and(base, eq(clubMemberships.status, status)) : base;
}
