import { and, eq, gt, inArray, isNotNull, isNull, lte, or, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bookings } from '../db/schema/index.js';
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
// passed). Later tickets add check-in / complete / no_show rows.

type BookingStatus = Booking['status'];

export type BookingAction = 'accept' | 'decline' | 'cancel';
/** Actions the API takes on its own (never exposed as a route). */
export type SystemAction = 'timeout';
export type AnyBookingAction = BookingAction | SystemAction;
export type BookingSide = 'golfer' | 'caddie';

/** The actor for system actions: sees every booking, may only take system actions. */
export const SYSTEM_ACTOR = Symbol('system');
export type SystemActor = typeof SYSTEM_ACTOR;

export interface BookingTransition {
  /** The only side of the booking allowed to take this action. */
  actor: BookingSide | 'system';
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
 * declined and cancelled leave caddieHoldingStatuses, so the caddie's time is
 * free again for the search and the bookings_no_caddie_overlap constraint.
 */
export const bookingTransitions = {
  accept: { actor: 'caddie', from: ['requested'], to: 'confirmed' },
  decline: { actor: 'caddie', from: ['requested'], to: 'declined' },
  cancel: { actor: 'golfer', from: ['requested', 'confirmed'], to: 'cancelled' },
} as const satisfies Record<BookingAction, BookingTransition>;

export const bookingActions = Object.keys(bookingTransitions) as BookingAction[];

/**
 * timeout (BE-19): the caddie didn't answer within the club's response
 *   window. Only from `requested`, and only once expires_at has passed
 *   (409 `booking_not_expired` before). Run by the Cloud Task enqueued at
 *   creation and by the sweep (src/jobs/booking-expiry.ts). Ends in
 *   `declined`, like a caddie's decline; the golfer gets the `expired` push.
 */
export const systemTransitions = {
  timeout: { actor: 'system', from: ['requested'], to: 'declined' },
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
    case 'decline':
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
  timeout: 'timed out',
};

type Actor = BookingViewer | SystemActor;

function sideOf(viewer: Actor, booking: Booking): Set<BookingTransition['actor']> {
  const sides = new Set<BookingTransition['actor']>();
  if (viewer === SYSTEM_ACTOR) return sides.add('system');
  if (viewer.golferId && viewer.golferId === booking.golferId) sides.add('golfer');
  if (viewer.caddieId && viewer.caddieId === booking.caddieId) sides.add('caddie');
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
 * POST /bookings/{id}/accept · /decline · /cancel. Checks, in order:
 *   404 `booking_not_found` unless the viewer is on the booking (any side);
 *   403 `booking_action_forbidden` unless the viewer is the action's actor;
 *   409 `invalid_transition` from a status the table doesn't allow;
 *   409 `booking_expired` / `tee_time_passed` (time guards, see the table).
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

  if (!sideOf(viewer, before).has(rule.actor)) {
    throw new ForbiddenError(`Only the booking’s ${rule.actor} can do that`, {
      code: 'booking_action_forbidden',
      details: { action, actor: rule.actor },
    });
  }
  if (before.status === rule.to) return { booking: before, from: before.status, changed: false };
  if (!rule.from.includes(before.status)) throw invalidTransition(action, before.status);
  const refused = guardRefusal(action, before, now);
  if (refused) throw refused;

  const [updated] = await db
    .update(bookings)
    .set({ status: rule.to })
    .where(
      and(
        eq(bookings.id, bookingId),
        inArray(bookings.status, [...rule.from]),
        guardSql(action, now),
      ),
    )
    .returning({ id: bookings.id });

  if (!updated) {
    // Lost a race: someone else moved the booking (or time ran out) between
    // the read and the write. Report what it is now.
    const current = await loadFor(db, viewer, bookingId);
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

/**
 * Side effects after a transition is committed. Must not throw into the
 * request (the change is already stored).
 *   BE-23: push to the other side: accept / decline → the golfer;
 *          cancel → the caddie; timeout → the golfer (`expired`). Best
 *          effort; see Notifier.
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
  await notifier.bookingEvent(transitionEvent[action], booking.id, log);
}

/** The notification each action sends (who gets it: bookingEventRecipient). */
const transitionEvent: Record<AnyBookingAction, BookingEvent> = {
  accept: 'accepted',
  decline: 'declined',
  cancel: 'cancelled',
  timeout: 'expired',
};
