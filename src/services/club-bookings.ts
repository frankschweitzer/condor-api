import { and, eq, gt, gte, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { bookings, caddieAffiliations, clubs } from '../db/schema/index.js';
import type { Booking } from '../db/zod.js';
import { AppError, NotFoundError } from '../http/errors.js';
import { enqueueBookingExpiry } from '../jobs/booking-expiry.js';
import type { TaskEnqueuer } from '../jobs/task-enqueuer.js';
import type { Logger } from '../logger.js';
import { noopNotifier, type Notifier } from '../notifications/notifier.js';
import { reassignTransition } from './booking-transitions.js';
import {
  assertNotOwnCaddieProfile,
  getBookingFor,
  refusal,
  selectViews,
  type BookingView,
} from './bookings.js';
import { fromLocalParts } from './recurrence.js';
import { checkCaddieAvailability, holdEndsAt, localDayBounds } from './search.js';

// The club's tee sheet and reassign (BE-20).
//
// GET /clubs/me/bookings?date= lists the club's bookings whose tee time falls
// on that calendar day in the club's timezone: the same day boundary as
// BE-16's daily loop cap (localDayBounds).
//
// POST /bookings/{id}/reassign is the club's override (e.g. the caddie is
// sick): the booking moves to another caddie and goes back to `requested`,
// so the new caddie must accept (only the caddie confirms, per the design
// doc and the ticket). The new caddie must pass BE-16's checkCaddieAvailability
// (ignoring this booking), and bookings_no_caddie_overlap stays the race-safe
// final guard: a 23P01 from the UPDATE is 409 `caddie_unavailable`.

const MINUTE_MS = 60_000;

// ---- Request schemas ----

const BOOKING_STATUSES = bookings.status.enumValues;

/** ?date=YYYY-MM-DD[&status=] for GET /clubs/me/bookings. */
export const clubBookingsQuery = z.object({
  date: z.iso.date().describe('Calendar day in the club’s timezone, e.g. 2027-03-13'),
  status: z.enum(BOOKING_STATUSES).optional(),
});
export type ClubBookingsQuery = z.output<typeof clubBookingsQuery>;

/** Body of POST /bookings/{id}/reassign. */
export const reassignInput = z.object({ caddieId: z.uuid() }).strict();
export type ReassignInput = z.output<typeof reassignInput>;

// ---- Tee sheet ----

export interface ClubDay {
  date: string;
  timezone: string;
  /** [start, end) of that local day, as instants (23h / 25h on DST days). */
  start: Date;
  end: Date;
  /** Earliest tee time first. */
  items: BookingView[];
}

/** The club-local calendar day `date` (YYYY-MM-DD) as [start, end) instants. */
export function clubDayBounds(date: string, timeZone: string): { start: Date; end: Date } {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  // Local noon is always inside the day, whatever DST does around midnight.
  const noon = fromLocalParts({ year, month, day, hour: 12, minute: 0, second: 0 }, timeZone);
  return localDayBounds(noon, timeZone);
}

/**
 * GET /clubs/me/bookings?date=: every booking at the club teed off on that
 * local day (any status unless ?status=), with golfer and caddie. Unpaginated:
 * one club's day is bounded by its tee sheet.
 */
export async function listClubBookings(
  db: Db,
  clubId: string,
  q: ClubBookingsQuery,
): Promise<ClubDay> {
  const club = await db.query.clubs.findFirst({
    where: eq(clubs.id, clubId),
    columns: { timezone: true },
  });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  const { start, end } = clubDayBounds(q.date, club.timezone);
  const rows = await selectViews(
    db,
    and(
      eq(bookings.clubId, clubId),
      gte(bookings.teeTime, start),
      lt(bookings.teeTime, end),
      q.status ? eq(bookings.status, q.status) : undefined,
    ),
  );
  // selectViews sorts latest first; a tee sheet reads earliest first.
  return { date: q.date, timezone: club.timezone, start, end, items: rows.reverse() };
}

// ---- Reassign ----

export interface ReassignResult {
  booking: BookingView;
  /** The booking before the reassign (status and caddie it left). */
  previous: Booking;
  /** False when the booking already awaits this caddie (a retried request): no hooks. */
  changed: boolean;
}

function invalidTransition(status: Booking['status']): AppError {
  return new AppError(409, 'invalid_transition', `A ${status} booking can’t be reassigned`, {
    details: { action: 'reassign', status },
  });
}

function teeTimePassed(teeTime: Date): AppError {
  return new AppError(409, 'tee_time_passed', 'A booking can’t be reassigned after the tee time', {
    details: { action: 'reassign', teeTime },
  });
}

/**
 * POST /bookings/{id}/reassign (club). Checks, in order:
 *   404 `booking_not_found` unless the booking is at the caller's club;
 *   409 `invalid_transition` unless it is requested or confirmed;
 *   409 `tee_time_passed` at or after the tee time;
 *   409 `caddie_already_assigned` when it is confirmed with this caddie
 *     (a requested booking already with this caddie is a no-op 200);
 *   422 `cannot_book_self` (the golfer's own caddie profile);
 *   BE-16's availability rules for the new caddie, ignoring this booking
 *     (422 `caddie_not_on_roster`, 409 `caddie_inactive` /
 *     `caddie_not_available` / `caddie_unavailable` / `caddie_daily_loop_cap`).
 * Then one conditional UPDATE (same id, club, status, caddie and tee time
 * still in the future, so a racing accept / cancel / reassign makes it miss):
 * new caddie, status `requested`, ends_at recomputed with holdEndsAt() and
 * the club's current round length (what the availability check used), the new
 * caddie's suggested rate as the snapshot, and a fresh expires_at.
 */
export async function reassignBooking(
  db: Db,
  clubId: string,
  bookingId: string,
  input: ReassignInput,
  now = new Date(),
): Promise<ReassignResult> {
  const viewer = { golferId: null, caddieId: null, clubId };
  const before = await getBookingFor(db, viewer, bookingId);
  const rule = reassignTransition;

  if (!(rule.from as readonly string[]).includes(before.status)) {
    throw invalidTransition(before.status);
  }
  if (before.teeTime <= now) throw teeTimePassed(before.teeTime);
  if (before.caddieId === input.caddieId) {
    if (before.status === rule.to) return { booking: before, previous: before, changed: false };
    throw new AppError(409, 'caddie_already_assigned', 'That caddie already has this booking', {
      details: { status: before.status },
    });
  }
  await assertNotOwnCaddieProfile(db, before.golferId, input.caddieId);

  const check = await checkCaddieAvailability(db, input.caddieId, clubId, before.teeTime, {
    excludeBookingId: bookingId,
  });
  if (!check.available) throw refusal(check.reason);

  const club = (await db.query.clubs.findFirst({
    where: eq(clubs.id, clubId),
    columns: { defaultRoundMinutes: true, caddieResponseWindowMinutes: true },
  }))!;

  // A 23P01 here (lost the race for the new caddie's time) propagates to the
  // errorHandler as 409 `caddie_unavailable`.
  const [updated] = await db
    .update(bookings)
    .set({
      caddieId: input.caddieId,
      status: rule.to,
      endsAt: holdEndsAt(before.teeTime, club.defaultRoundMinutes),
      // Snapshot of the new caddie's rate, taken in the UPDATE itself.
      suggestedRateCents: sql`(${db
        .select({ rate: caddieAffiliations.suggestedRateCents })
        .from(caddieAffiliations)
        .where(
          and(
            eq(caddieAffiliations.caddieId, input.caddieId),
            eq(caddieAffiliations.clubId, clubId),
          ),
        )})`,
      expiresAt: new Date(now.getTime() + club.caddieResponseWindowMinutes * MINUTE_MS),
    })
    .where(
      and(
        eq(bookings.id, bookingId),
        eq(bookings.clubId, clubId),
        eq(bookings.caddieId, before.caddieId),
        inArray(bookings.status, [...rule.from]),
        gt(bookings.teeTime, now),
      ),
    )
    .returning({ id: bookings.id });

  if (!updated) {
    // Someone moved the booking between the read and the write.
    const current = await getBookingFor(db, viewer, bookingId);
    if (current.caddieId === input.caddieId && current.status === rule.to) {
      return { booking: current, previous: before, changed: false };
    }
    if (!(rule.from as readonly string[]).includes(current.status)) {
      throw invalidTransition(current.status);
    }
    throw new AppError(409, 'booking_changed', 'The booking changed; reload and try again', {
      details: { status: current.status, caddieId: current.caddieId },
    });
  }
  return {
    booking: await getBookingFor(db, viewer, bookingId),
    previous: before,
    changed: true,
  };
}

/**
 * Side effects after a reassign is committed. Must not throw into the
 * request (the change is already stored).
 *   BE-23: push to the new caddie (a new request to accept), the golfer
 *          (their caddie changed) and the previous caddie (taken off the
 *          booking), best effort; see Notifier. A no-op retry (changed:
 *          false) never reaches this hook.
 *   BE-19: enqueue an expiry Cloud Task at the new booking.expiresAt. The
 *          old task stays queued; it no-ops as `stale` when it fires.
 */
export async function afterBookingReassigned(
  result: ReassignResult,
  log: Logger,
  notifier: Notifier = noopNotifier,
  enqueuer?: TaskEnqueuer,
): Promise<void> {
  const { booking, previous } = result;
  log.info(
    {
      bookingId: booking.id,
      action: 'reassign',
      from: previous.status,
      to: booking.status,
      clubId: booking.clubId,
      golferId: booking.golferId,
      previousCaddieId: previous.caddieId,
      caddieId: booking.caddieId,
      expiresAt: booking.expiresAt,
    },
    'booking reassigned',
  );
  await Promise.all([
    notifier.bookingEvents(['assigned', 'reassigned', 'unassigned'], booking.id, log, {
      previousCaddieId: previous.caddieId,
    }),
    enqueuer && enqueueBookingExpiry(enqueuer, booking, log),
  ]);
}
