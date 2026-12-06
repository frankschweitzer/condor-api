import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bookings, caddieAffiliations } from '../db/schema/index.js';
import type { Booking } from '../db/zod.js';
import { AppError, ForbiddenError } from '../http/errors.js';
import type { Logger } from '../logger.js';
import { noopNotifier, type BookingEvent, type Notifier } from '../notifications/notifier.js';
import {
  bookingNotFound,
  getBookingFor,
  selectViews,
  type BookingView,
  type BookingViewer,
} from './bookings.js';

// Caddie accept / decline and golfer cancel (BE-18).
//
// Every status change a person makes goes through transitionBooking(), driven
// by the `bookingTransitions` table below. The change itself is one
// conditional UPDATE ... WHERE id = $1 AND status IN (from) [AND guard], so
// two racing actions (say the caddie accepting while the golfer cancels) can
// never both succeed: Postgres serialises the two UPDATEs on the row, and the
// second one no longer matches its WHERE. The loser gets 409
// `invalid_transition` naming the status the winner left behind.
//
// System actions (no person behind them) live in `systemTransitions` and run
// as SYSTEM_ACTOR: BE-19's timeout (requested → declined once expires_at has
// passed). BE-21 added check_in / complete / no_show (routes in
// routes/booking-lifecycle.ts); none of them starts from `requested`, so they
// never compete with the timeout.
//
// Loop counts (BE-21): moving a booking to `completed` adds one to the
// caddie's caddie_affiliations.loops_completed at that club, in the same
// transaction as the UPDATE and only when that UPDATE actually changed the
// row. The status change is the guard: a second completion (a retry, or the
// sweep racing a user) finds the row no longer `checked_in`, updates nothing,
// and so credits nothing. See creditCompletedLoops().

type BookingStatus = Booking['status'];

export type BookingAction = 'accept' | 'decline' | 'cancel' | 'check_in' | 'complete' | 'no_show';
/** Actions the API takes on its own (never exposed as a route). */
export type SystemAction = 'timeout';
export type AnyBookingAction = BookingAction | SystemAction;
/** A party on a booking: its golfer, its caddie, or the club it is at. */
export type BookingSide = 'golfer' | 'caddie' | 'club';
/** Who may take a transition: a side of the booking, or the system. */
export type TransitionActor = BookingSide | 'system';

/** The actor for system actions: sees every booking, may only take system actions. */
export const SYSTEM_ACTOR = Symbol('system');
export type SystemActor = typeof SYSTEM_ACTOR;

export interface BookingTransition {
  /** Who may take this action (any one of them). */
  actors: readonly [TransitionActor, ...TransitionActor[]];
  /** Statuses the action may start from. Anything else is 409 `invalid_transition`. */
  from: readonly BookingStatus[];
  to: BookingStatus;
}

/**
 * The allowed-transitions table. Any (action, status) pair not listed is
 * refused with 409, and any side other than `actor` with 403.
 *
 * accept / decline: the assigned caddie, only while the booking is
 *   `requested`. Accepting is also refused once the request is past
 *   expires_at (409 `booking_expired`) even before BE-19 has declined it.
 *   Declining an expired request is allowed: it ends where the timeout would.
 * cancel: the golfer, from `requested` (withdraw the request) or `confirmed`
 *   up to the tee time (409 `tee_time_passed` after). See the PR for this
 *   decision: the design doc's diagram only draws requested → cancelled.
 *
 * check_in (BE-21): the caddie, from `confirmed`, once check-in opens
 *   (CHECK_IN_OPENS_MINUTES before the tee time; 409 `check_in_not_open`
 *   before that).
 * complete: the caddie or the golfer, from `checked_in`. Also done by the
 *   sweep (autoCompleteBookings) once ends_at has passed. Credits one loop.
 * no_show: the golfer or the club, from `confirmed` (the caddie never checked
 *   in), only once the tee time has come (409 `tee_time_not_reached`).
 *
 * declined, cancelled, completed and no_show leave caddieHoldingStatuses, so
 * the caddie's time is free again for the search and the
 * bookings_no_caddie_overlap constraint.
 */
export const bookingTransitions = {
  accept: { actors: ['caddie'], from: ['requested'], to: 'confirmed' },
  decline: { actors: ['caddie'], from: ['requested'], to: 'declined' },
  cancel: { actors: ['golfer'], from: ['requested', 'confirmed'], to: 'cancelled' },
  check_in: { actors: ['caddie'], from: ['confirmed'], to: 'checked_in' },
  complete: { actors: ['caddie', 'golfer'], from: ['checked_in'], to: 'completed' },
  no_show: { actors: ['golfer', 'club'], from: ['confirmed'], to: 'no_show' },
} as const satisfies Record<BookingAction, BookingTransition>;

export const bookingActions = Object.keys(bookingTransitions) as BookingAction[];
/** Who may take `action` (non-empty, so it can feed requireRole()). */
export const actorsOf = (action: BookingAction): readonly [BookingSide, ...BookingSide[]] =>
  bookingTransitions[action].actors;
/** The caddie's answer and the golfer's cancel (BE-18; routes/bookings.ts). */
export const responseActions = ['accept', 'decline', 'cancel'] as const satisfies BookingAction[];
/** Day-of-round actions (BE-21; routes/booking-lifecycle.ts). */
export const lifecycleActions = [
  'check_in',
  'complete',
  'no_show',
] as const satisfies BookingAction[];

/** How long before the tee time the caddie may check in. */
export const CHECK_IN_OPENS_MINUTES = 60;
const MINUTE_MS = 60_000;
const checkInOpensAt = (teeTime: Date) =>
  new Date(teeTime.getTime() - CHECK_IN_OPENS_MINUTES * MINUTE_MS);

/**
 * timeout (BE-19): the caddie didn't answer within the club's response
 *   window. Only from `requested`, and only once expires_at has passed
 *   (409 `booking_not_expired` before). Run by the Cloud Task enqueued at
 *   creation and by the sweep (src/jobs/booking-expiry.ts). Ends in
 *   `declined`, like a caddie's decline; the golfer gets the `expired` push.
 */
export const systemTransitions = {
  timeout: { actors: ['system'], from: ['requested'], to: 'declined' },
} as const satisfies Record<SystemAction, BookingTransition>;

const allTransitions: Record<AnyBookingAction, BookingTransition> = {
  ...bookingTransitions,
  ...systemTransitions,
};

/**
 * The club's reassign (BE-20, POST /bookings/{id}/reassign): move the booking
 * to another caddie, who must accept it (so it goes back to `requested`).
 * Kept beside the table rather than in it because it takes a body (the new
 * caddie) and also rewrites caddie_id / ends_at / rate / expires_at, so
 * transitionBooking() doesn't run it; reassignBooking() in club-bookings.ts
 * applies these same from / to rules. Refused at or after the tee time.
 */
export const reassignTransition = {
  actor: 'club',
  from: ['requested', 'confirmed'],
  to: 'requested',
} as const satisfies { actor: 'club'; from: readonly BookingStatus[]; to: BookingStatus };

/**
 * Extra time-based condition on top of `from`, as SQL so it is checked in the
 * same UPDATE as the status (a request can't expire between check and write).
 * Undefined: no extra condition.
 */
function guardSql(action: AnyBookingAction, now: Date): SQL | undefined {
  switch (action) {
    case 'timeout':
      return and(isNotNull(bookings.expiresAt), lte(bookings.expiresAt, now));
    case 'accept':
      return or(isNull(bookings.expiresAt), gt(bookings.expiresAt, now));
    case 'cancel':
      return or(
        eq(bookings.status, 'requested'),
        and(eq(bookings.status, 'confirmed'), gt(bookings.teeTime, now)),
      );
    case 'check_in':
      // tee_time - window <= now, i.e. tee_time <= now + window.
      return lte(bookings.teeTime, new Date(now.getTime() + CHECK_IN_OPENS_MINUTES * MINUTE_MS));
    case 'no_show':
      return lte(bookings.teeTime, now);
    case 'decline':
    case 'complete':
      return undefined;
  }
}

/** The same guard on a loaded booking, for a precise error before writing. */
function guardRefusal(action: AnyBookingAction, booking: Booking, now: Date): AppError | undefined {
  if (action === 'timeout' && (!booking.expiresAt || booking.expiresAt > now)) {
    return new AppError(409, 'booking_not_expired', 'This request hasn’t expired yet', {
      details: { action, expiresAt: booking.expiresAt },
    });
  }
  if (action === 'accept' && booking.expiresAt && booking.expiresAt <= now) {
    return new AppError(409, 'booking_expired', 'This request has expired and can’t be accepted', {
      details: { action, expiresAt: booking.expiresAt },
    });
  }
  if (action === 'cancel' && booking.status === 'confirmed' && booking.teeTime <= now) {
    return new AppError(
      409,
      'tee_time_passed',
      'A confirmed booking can’t be cancelled after the tee time',
      {
        details: { action, teeTime: booking.teeTime },
      },
    );
  }
  if (action === 'check_in' && checkInOpensAt(booking.teeTime) > now) {
    return new AppError(409, 'check_in_not_open', 'Check-in hasn’t opened for this booking yet', {
      details: { action, opensAt: checkInOpensAt(booking.teeTime), teeTime: booking.teeTime },
    });
  }
  if (action === 'no_show' && booking.teeTime > now) {
    return new AppError(
      409,
      'tee_time_not_reached',
      'A booking can’t be marked a no-show before its tee time',
      { details: { action, teeTime: booking.teeTime } },
    );
  }
  return undefined;
}

function invalidTransition(action: AnyBookingAction, status: BookingStatus): AppError {
  return new AppError(
    409,
    'invalid_transition',
    `A ${status} booking can’t be ${pastTense[action]}`,
    {
      details: { action, status },
    },
  );
}

const pastTense: Record<AnyBookingAction, string> = {
  accept: 'accepted',
  decline: 'declined',
  cancel: 'cancelled',
  check_in: 'checked in',
  complete: 'completed',
  no_show: 'marked a no-show',
  timeout: 'timed out',
};

type Actor = BookingViewer | SystemActor;

function sideOf(viewer: Actor, booking: Booking): Set<TransitionActor> {
  const sides = new Set<TransitionActor>();
  if (viewer === SYSTEM_ACTOR) return sides.add('system');
  if (viewer.golferId && viewer.golferId === booking.golferId) sides.add('golfer');
  if (viewer.caddieId && viewer.caddieId === booking.caddieId) sides.add('caddie');
  if (viewer.clubId && viewer.clubId === booking.clubId) sides.add('club');
  return sides;
}

export interface TransitionResult {
  booking: BookingView;
  /** Status before the action. */
  from: BookingStatus;
  /**
   * False when the booking was already in the action's target status (a
   * retried request after a lost response): 200 with the booking, no hooks.
   */
  changed: boolean;
}

/**
 * POST /bookings/{id}/accept · /decline · /cancel (BE-18) and /check-in ·
 * /complete · /no-show (BE-21). Checks, in order:
 *   404 `booking_not_found` unless the viewer is on the booking (any side);
 *   403 `booking_action_forbidden` unless the viewer is the action's actor;
 *   409 `invalid_transition` from a status the table doesn't allow;
 *   409 `booking_expired` / `tee_time_passed` / `check_in_not_open` /
 *       `tee_time_not_reached` (time guards, see the table).
 * Then the conditional UPDATE; if a concurrent action got there first, 409
 * `invalid_transition` with the status it left.
 *
 * Repeating an action that already took effect (status is already `to`) is
 * a no-op 200 with `changed: false`, so clients can retry safely.
 */
/** A booking as the actor sees it: through visibleTo() for people, any booking for the system. */
async function loadFor(db: Db, viewer: Actor, bookingId: string): Promise<BookingView> {
  if (viewer !== SYSTEM_ACTOR) return getBookingFor(db, viewer, bookingId);
  const [view] = await selectViews(db, eq(bookings.id, bookingId));
  if (!view) throw bookingNotFound();
  return view;
}

/**
 * System actions (timeout) pass SYSTEM_ACTOR as the viewer; a person can't
 * take them (403) and the system can't take a person's action.
 */
export async function transitionBooking(
  db: Db,
  viewer: Actor,
  bookingId: string,
  action: AnyBookingAction,
  now = new Date(),
): Promise<TransitionResult> {
  const rule = allTransitions[action];
  const before = await loadFor(db, viewer, bookingId);

  const sides = sideOf(viewer, before);
  if (!rule.actors.some((a) => sides.has(a))) {
    throw new ForbiddenError(`Only the booking’s ${rule.actors.join(' or ')} can do that`, {
      code: 'booking_action_forbidden',
      details: { action, actors: rule.actors },
    });
  }
  if (before.status === rule.to) return { booking: before, from: before.status, changed: false };
  if (!rule.from.includes(before.status)) throw invalidTransition(action, before.status);
  const refused = guardRefusal(action, before, now);
  if (refused) throw refused;

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(bookings)
      .set({ status: rule.to })
      .where(
        and(
          eq(bookings.id, bookingId),
          inArray(bookings.status, [...rule.from]),
          guardSql(action, now),
        ),
      )
      .returning({ id: bookings.id, caddieId: bookings.caddieId, clubId: bookings.clubId });
    // Only a row this UPDATE moved is credited (see the header comment).
    if (row && rule.to === 'completed') await creditCompletedLoops(tx, [row]);
    return row;
  });

  if (!updated) {
    // Lost a race: someone else moved the booking (or time ran out) between
    // the read and the write. Report what it is now.
    const current = await loadFor(db, viewer, bookingId);
    // Someone else made the same change (say the sweep completed it while the
    // caddie tapped "complete"): same outcome as a retry, 200 and no hooks.
    if (current.status === rule.to)
      return { booking: current, from: before.status, changed: false };
    throw (
      (rule.from.includes(current.status) && guardRefusal(action, current, now)) ||
      invalidTransition(action, current.status)
    );
  }
  return {
    booking: await loadFor(db, viewer, bookingId),
    from: before.status,
    changed: true,
  };
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Add one to caddie_affiliations.loops_completed for each booking just moved
 * to `completed`. Call only inside the transaction of the UPDATE that moved
 * them, with exactly the rows it RETURNED: that UPDATE's
 * `WHERE status = 'checked_in'` is what makes the count exactly-once.
 */
export async function creditCompletedLoops(
  tx: Tx,
  completed: readonly { caddieId: string; clubId: string }[],
): Promise<void> {
  const counts = new Map<string, { caddieId: string; clubId: string; n: number }>();
  for (const { caddieId, clubId } of completed) {
    const key = `${caddieId}:${clubId}`;
    const c = counts.get(key) ?? { caddieId, clubId, n: 0 };
    c.n += 1;
    counts.set(key, c);
  }
  for (const { caddieId, clubId, n } of counts.values()) {
    await tx
      .update(caddieAffiliations)
      .set({ loopsCompleted: sql`${caddieAffiliations.loopsCompleted} + ${n}` })
      .where(and(eq(caddieAffiliations.caddieId, caddieId), eq(caddieAffiliations.clubId, clubId)));
  }
}

/**
 * Side effects after a transition is committed. Must not throw into the
 * request (the change is already stored).
 *   BE-23: push to the other side: accept / decline → the golfer;
 *          cancel → the caddie; timeout → the golfer (`expired`). Best
 *          effort; see Notifier. check_in / complete / no_show send none.
 *   BE-19: the pending expiry Cloud Task is left in the queue (the runtime
 *          SA may only create tasks): when it fires, the timeout handler
 *          finds the booking no longer `requested` and returns 2xx.
 */
export async function afterBookingTransition(
  result: TransitionResult,
  action: AnyBookingAction,
  log: Logger,
  notifier: Notifier = noopNotifier,
): Promise<void> {
  const { booking, from } = result;
  log.info(
    {
      bookingId: booking.id,
      action,
      from,
      to: booking.status,
      clubId: booking.clubId,
      caddieId: booking.caddieId,
      golferId: booking.golferId,
      ...(action === 'timeout' ? { reason: 'timeout', expiresAt: booking.expiresAt } : {}),
    },
    'booking transition',
  );
  const event = transitionEvent[action];
  if (event) await notifier.bookingEvent(event, booking.id, log);
}

/**
 * The notification each action sends (who gets it: bookingEventRecipient).
 * The day-of-round actions (BE-21) send none: both sides are at the course.
 */
const transitionEvent: Partial<Record<AnyBookingAction, BookingEvent>> = {
  accept: 'accepted',
  decline: 'declined',
  cancel: 'cancelled',
  timeout: 'expired',
};
