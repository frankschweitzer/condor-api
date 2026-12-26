import { aliasedTable, and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { enqueueBookingExpiry } from '../jobs/booking-expiry.js';
import type { TaskEnqueuer } from '../jobs/task-enqueuer.js';
import type { Logger } from '../logger.js';
import { noopNotifier, type Notifier } from '../notifications/notifier.js';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { isCaddieDoubleBooked } from '../db/errors.js';
import {
  bookings,
  caddieAffiliations,
  caddieHoldingStatuses,
  caddies,
  clubs,
  golfers,
} from '../db/schema/index.js';
import { bookingInsertSchema, type Booking } from '../db/zod.js';
import { AppError, NotFoundError, UnprocessableError } from '../http/errors.js';
import { withAgeOnly } from './caddies.js';
import { fetchLimit, pageQuery, toPage, type Page } from '../http/pagination.js';
import { assertActiveMember } from './memberships.js';
import { isOfferedTeeTime } from './tee-times.js';
import { checkCaddieAvailability, holdEndsAt, type UnavailableReason } from './search.js';

// Booking requests (BE-17). A golfer who is an active member of a club asks a
// caddie for a tee time there. The booking starts `requested`; only the caddie
// moves it on (accept → confirmed, decline → declined: BE-18), and an
// unanswered request lapses at expires_at (BE-19).
//
// Refusals mirror the search exactly (BE-16 checkCaddieAvailability), and the
// exclusion constraint bookings_no_caddie_overlap stays the final, race-safe
// guard: of two golfers racing for one caddie, one gets 201 and the other 409
// `caddie_unavailable`, whichever of the pre-check or Postgres catches it.

const MINUTE_MS = 60_000;

// ---- Request schemas ----

/**
 * Body of POST /bookings. The golfer is always the caller (no golferId), and
 * status, ends_at, rate and expires_at are server-owned. teeTime needs an
 * explicit offset or Z, as in the search's ?tee_time=.
 */
export const createBookingInput = bookingInsertSchema
  .pick({ clubId: true, caddieId: true, players: true, notes: true })
  .extend({
    clubId: z.uuid(),
    caddieId: z.uuid(),
    teeTime: z.iso
      .datetime({ offset: true })
      .transform((s) => new Date(s))
      .describe('Tee time, ISO 8601 with Z or a UTC offset, e.g. 2027-03-06T08:10:00-05:00'),
  })
  .strict();
export type CreateBookingInput = z.output<typeof createBookingInput>;

/** Query of GET /golfers/me/bookings and GET /caddies/me/bookings. */
export const listBookingsQuery = pageQuery.extend({
  status: z.enum(bookings.status.enumValues).optional(),
});
export type ListBookingsQuery = z.output<typeof listBookingsQuery>;

// ---- Views ----

/** A booking with who and where: what every reader of a booking sees. */
export type BookingView = Booking & {
  club: { id: string; name: string; timezone: string; logoUrl: string | null };
  /** Public caddie fields: age, never the birth date (BE-27). */
  caddie: {
    id: string;
    name: string;
    photoUrl: string | null;
    age: number | null;
    handicap: number | null;
    trainedAt: string | null;
  };
  golfer: { id: string; name: string; photoUrl: string | null };
};

const bookingCaddie = aliasedTable(caddies, 'booking_caddie');
const bookingGolfer = aliasedTable(golfers, 'booking_golfer');

export async function selectViews(
  db: Db,
  where: SQL | undefined,
  page?: ListBookingsQuery,
): Promise<BookingView[]> {
  const query = db
    .select({
      booking: bookings,
      club: { id: clubs.id, name: clubs.name, timezone: clubs.timezone, logoUrl: clubs.logoUrl },
      caddie: {
        id: bookingCaddie.id,
        name: bookingCaddie.name,
        photoUrl: bookingCaddie.photoUrl,
        birthDate: bookingCaddie.birthDate,
        handicap: bookingCaddie.handicap,
        trainedAt: bookingCaddie.trainedAt,
      },
      golfer: {
        id: bookingGolfer.id,
        name: bookingGolfer.name,
        photoUrl: bookingGolfer.photoUrl,
      },
    })
    .from(bookings)
    .innerJoin(clubs, eq(clubs.id, bookings.clubId))
    .innerJoin(bookingCaddie, eq(bookingCaddie.id, bookings.caddieId))
    .innerJoin(bookingGolfer, eq(bookingGolfer.id, bookings.golferId))
    .where(where)
    .orderBy(desc(bookings.teeTime), desc(bookings.id))
    .$dynamic();
  const rows = page ? await query.limit(fetchLimit(page)).offset(page.offset) : await query;
  return rows.map((r) => ({
    ...r.booking,
    club: r.club,
    caddie: withAgeOnly(r.caddie),
    golfer: r.golfer,
  }));
}

export const bookingNotFound = () =>
  new NotFoundError('Booking not found', { code: 'booking_not_found' });

// ---- Refusals ----

/** One error per availability rule (details.reason is the rule that failed). */
const refusals: Record<UnavailableReason, { status: 409 | 422; code: string; message: string }> = {
  not_on_roster: {
    status: 422,
    code: 'caddie_not_on_roster',
    message: 'That caddie is not on this club’s roster',
  },
  caddie_inactive: {
    status: 409,
    code: 'caddie_inactive',
    message: 'That caddie is not currently taking loops',
  },
  not_available: {
    status: 409,
    code: 'caddie_not_available',
    message: 'That caddie has not made themselves available for that round',
  },
  // Same code as a 23P01 from bookings_no_caddie_overlap (middleware/errors.ts),
  // so the client sees one code whichever guard caught the overlap.
  already_booked: {
    status: 409,
    code: 'caddie_unavailable',
    message: 'Caddie is not available for that time',
  },
  daily_loop_cap: {
    status: 409,
    code: 'caddie_daily_loop_cap',
    message: 'That caddie has reached this club’s daily loop limit',
  },
};

/** The 409 / 422 for a failed availability rule (shared with BE-20's reassign). */
export function refusal(reason: UnavailableReason): AppError {
  const { status, code, message } = refusals[reason];
  return new AppError(status, code, message, { details: { reason } });
}

// ---- Create ----

export interface CreateBookingResult {
  booking: Booking;
  /** False when this was a retry of the golfer's own identical, still-held request. */
  created: boolean;
}

/**
 * The golfer's own holding booking with the same caddie, club and tee time:
 * a retried POST /bookings (lost response, double tap) returns it instead of
 * a 409 for the golfer's own request.
 */
async function findOwnDuplicate(
  db: Db,
  golferId: string,
  input: CreateBookingInput,
): Promise<Booking | undefined> {
  const [row] = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.golferId, golferId),
        eq(bookings.caddieId, input.caddieId),
        eq(bookings.clubId, input.clubId),
        eq(bookings.teeTime, input.teeTime),
        inArray(bookings.status, [...caddieHoldingStatuses]),
      ),
    )
    .limit(1);
  return row;
}

/**
 * POST /bookings. Checks, in order:
 *   404 `club_not_found`; 403 `membership_required` (BE-14, active members
 *   only); 422 `tee_time_in_past`; 422 `tee_time_not_offered` (not one of
 *   the club's tee times, BE-28); 422 `cannot_book_self` (the search hides a
 *   golfer's own caddie profile); then BE-16's availability rules, each with
 *   its own code (see `refusals`).
 * Then inserts a `requested` booking with ends_at = holdEndsAt() (round +
 * travel buffer), the caddie's current suggested rate as a snapshot, and
 * expires_at = now + the club's response window.
 *
 * Retry-safe without an idempotency key: an identical request from the same
 * golfer while the first is still held returns that booking (`created: false`).
 */
export async function createBookingRequest(
  db: Db,
  golferId: string,
  input: CreateBookingInput,
  now = new Date(),
): Promise<CreateBookingResult> {
  const club = await db.query.clubs.findFirst({
    where: eq(clubs.id, input.clubId),
    columns: {
      id: true,
      timezone: true,
      defaultRoundMinutes: true,
      caddieResponseWindowMinutes: true,
      firstTeeMinutes: true,
      lastTeeMinutes: true,
      teeIntervalMinutes: true,
    },
  });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  await assertActiveMember(db, golferId, club.id);
  if (input.teeTime <= now) {
    throw new UnprocessableError('teeTime must be in the future', { code: 'tee_time_in_past' });
  }
  if (!isOfferedTeeTime(input.teeTime, club)) {
    // The club may have changed its tee times since: a retry still gets its booking.
    const own = await findOwnDuplicate(db, golferId, input);
    if (own) return { booking: own, created: false };
    const { timezone, firstTeeMinutes, lastTeeMinutes, teeIntervalMinutes } = club;
    throw new UnprocessableError('The club does not offer that tee time', {
      code: 'tee_time_not_offered',
      details: { timezone, firstTeeMinutes, lastTeeMinutes, teeIntervalMinutes },
    });
  }
  await assertNotOwnCaddieProfile(db, golferId, input.caddieId);

  const check = await checkCaddieAvailability(db, input.caddieId, club.id, input.teeTime);
  if (!check.available) {
    if (check.reason === 'already_booked') {
      const own = await findOwnDuplicate(db, golferId, input);
      if (own) return { booking: own, created: false };
    }
    throw refusal(check.reason);
  }

  try {
    const [booking] = await db
      .insert(bookings)
      .values({
        clubId: club.id,
        golferId,
        caddieId: input.caddieId,
        teeTime: input.teeTime,
        endsAt: holdEndsAt(input.teeTime, club.defaultRoundMinutes),
        players: input.players,
        notes: input.notes,
        status: 'requested',
        // Snapshot taken in the INSERT itself, so it is the rate at write time.
        suggestedRateCents: sql`(${db
          .select({ rate: caddieAffiliations.suggestedRateCents })
          .from(caddieAffiliations)
          .where(
            and(
              eq(caddieAffiliations.caddieId, input.caddieId),
              eq(caddieAffiliations.clubId, club.id),
            ),
          )})`,
        expiresAt: new Date(now.getTime() + club.caddieResponseWindowMinutes * MINUTE_MS),
      })
      .returning();
    return { booking: booking!, created: true };
  } catch (err) {
    // Lost the race between the check and the insert. A concurrent identical
    // request from this golfer is a retry; anyone else's is a 409
    // `caddie_unavailable` (errorHandler maps the 23P01).
    if (isCaddieDoubleBooked(err)) {
      const own = await findOwnDuplicate(db, golferId, input);
      if (own) return { booking: own, created: false };
    }
    throw err;
  }
}

/** 422 `cannot_book_self` when the caddie profile belongs to the golfer's own user. */
export async function assertNotOwnCaddieProfile(db: Db, golferId: string, caddieId: string) {
  const [self] = await db
    .select({ one: sql`1` })
    .from(golfers)
    .innerJoin(caddies, eq(caddies.userId, golfers.userId))
    .where(and(eq(golfers.id, golferId), eq(caddies.id, caddieId)));
  if (self) {
    throw new UnprocessableError('You cannot book yourself as a caddie', {
      code: 'cannot_book_self',
    });
  }
}

/**
 * Side effects after a new request is stored. Must not throw into the request
 * (the booking is already committed).
 *   BE-23: push the new request to the caddie (best effort; see Notifier).
 *   BE-19: enqueue a Cloud Task at booking.expiresAt that declines the request
 *          if it is still `requested` (a failed enqueue is logged; the sweep
 *          covers it).
 */
export async function afterBookingRequested(
  booking: Booking,
  log: Logger,
  notifier: Notifier = noopNotifier,
  enqueuer?: TaskEnqueuer,
): Promise<void> {
  log.info(
    {
      bookingId: booking.id,
      clubId: booking.clubId,
      caddieId: booking.caddieId,
      golferId: booking.golferId,
      expiresAt: booking.expiresAt,
    },
    'booking requested',
  );
  await Promise.all([
    notifier.bookingEvent('requested', booking.id, log),
    enqueuer && enqueueBookingExpiry(enqueuer, booking, log),
  ]);
}

// ---- Read ----

/** Who is reading: the caller's profiles (any may be null). */
export interface BookingViewer {
  golferId: string | null;
  caddieId: string | null;
  clubId: string | null;
}

/**
 * Bookings the viewer is on: as the golfer, the caddie, or the club. Shared
 * with BE-18, which loads a booking through the side allowed to act on it.
 */
export function visibleTo(viewer: BookingViewer): SQL {
  const sides = [
    viewer.golferId ? eq(bookings.golferId, viewer.golferId) : undefined,
    viewer.caddieId ? eq(bookings.caddieId, viewer.caddieId) : undefined,
    viewer.clubId ? eq(bookings.clubId, viewer.clubId) : undefined,
  ].filter((s): s is SQL => s !== undefined);
  return sides.length ? or(...sides)! : sql`false`;
}

/**
 * GET /bookings/{id}: the booking if the viewer is its golfer, caddie or club;
 * otherwise 404 `booking_not_found` (same as missing, so ids can't be probed).
 */
export async function getBookingFor(
  db: Db,
  viewer: BookingViewer,
  bookingId: string,
): Promise<BookingView> {
  const [view] = await selectViews(db, and(eq(bookings.id, bookingId), visibleTo(viewer)));
  if (!view) throw bookingNotFound();
  return view;
}

/** Bookings on one side (the golfer's or the caddie's), latest tee time first. */
async function listBookingsOn(db: Db, side: SQL, q: ListBookingsQuery): Promise<Page<BookingView>> {
  const rows = await selectViews(
    db,
    and(side, q.status ? eq(bookings.status, q.status) : undefined),
    q,
  );
  return toPage(rows, q);
}

/** GET /golfers/me/bookings: the golfer's bookings, latest tee time first. */
export function listGolferBookings(
  db: Db,
  golferId: string,
  q: ListBookingsQuery,
): Promise<Page<BookingView>> {
  return listBookingsOn(db, eq(bookings.golferId, golferId), q);
}

/** GET /caddies/me/bookings (BE-18): the caddie's bookings at every club, same order and filter. */
export function listCaddieBookings(
  db: Db,
  caddieId: string,
  q: ListBookingsQuery,
): Promise<Page<BookingView>> {
  return listBookingsOn(db, eq(bookings.caddieId, caddieId), q);
}
