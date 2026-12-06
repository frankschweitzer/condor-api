import type { Db } from '../db/client.js';
import { AppError } from '../http/errors.js';
import type { Logger } from '../logger.js';
import { noopNotifier, type Notifier } from '../notifications/notifier.js';
import {
  afterBookingTransition,
  SYSTEM_ACTOR,
  transitionBooking,
} from '../services/booking-transitions.js';
import type { TaskEnqueuer } from './task-enqueuer.js';

// Request timeout (BE-19). A `requested` booking the caddie hasn't answered by
// expires_at is declined by the system:
//   1. On create (and on a club reassign, which sets a fresh expires_at), a
//      Cloud Task is enqueued for expires_at: enqueueBookingExpiry().
//   2. The task calls POST /internal/jobs/expire-booking, which runs
//      expireBooking(): the `timeout` transition through transitionBooking().
//   3. The 15-minute sweep runs the same expireBooking() for every expired
//      `requested` booking a task missed (src/jobs/sweep/expire-requests.ts).

export const EXPIRE_BOOKING_PATH = '/internal/jobs/expire-booking';

/** Body of an expiry task. */
export interface ExpireBookingTask {
  bookingId: string;
  /** The expires_at the task was scheduled for (ISO); lets the handler spot stale tasks. */
  expiresAt: string;
}

/**
 * Deterministic task id: one task per (booking, expires_at). A retried enqueue
 * dedupes; a reassign (new expires_at) gets a new task.
 */
export function expiryTaskId(bookingId: string, expiresAt: Date): string {
  return `expire-booking-${bookingId}-${expiresAt.getTime()}`;
}

/**
 * Enqueue the expiry task for a booking that just became `requested`. Never
 * throws: the booking is already committed, and if the enqueue fails the sweep
 * declines it within 15 minutes of expires_at instead.
 */
export async function enqueueBookingExpiry(
  enqueuer: TaskEnqueuer,
  booking: { id: string; status: string; expiresAt: Date | null },
  log: Logger,
): Promise<void> {
  if (booking.status !== 'requested' || !booking.expiresAt) return;
  const body: ExpireBookingTask = {
    bookingId: booking.id,
    expiresAt: booking.expiresAt.toISOString(),
  };
  const taskId = expiryTaskId(booking.id, booking.expiresAt);
  try {
    await enqueuer.enqueue({
      id: taskId,
      path: EXPIRE_BOOKING_PATH,
      body,
      scheduleTime: booking.expiresAt,
    });
    log.info(
      { bookingId: booking.id, taskId, expiresAt: booking.expiresAt },
      'expiry task enqueued',
    );
  } catch (err) {
    log.error(
      { err, bookingId: booking.id, taskId, expiresAt: booking.expiresAt },
      'expiry task enqueue failed; the sweep will expire this booking',
    );
  }
}

/**
 * What expireBooking() did. Every outcome is final (the caller answers 2xx)
 * except a booking_not_expired error, which is thrown.
 *   declined:         the request timed out now (push sent to the golfer).
 *   already_declined: it was declined before (by the caddie or an earlier run).
 *   skipped:          it left `requested` (accepted, cancelled, ...): untouched.
 *   stale:            the task was for an older expires_at (the club reassigned).
 *   not_found:        no such booking.
 */
export type ExpireOutcome = 'declined' | 'already_declined' | 'skipped' | 'stale' | 'not_found';

export interface ExpireResult {
  bookingId: string;
  outcome: ExpireOutcome;
  /** The booking's status afterwards (absent for not_found). */
  status?: string;
}

export interface ExpireOptions {
  log: Logger;
  notifier?: Notifier;
  now?: Date;
  /** From the task: the expires_at it was scheduled for. */
  scheduledFor?: Date;
}

/**
 * Decline a still-`requested`, expired booking (`timeout` transition), then
 * run afterBookingTransition() so the change is logged and the golfer gets
 * the `expired` push. Idempotent: anything other than an expired `requested`
 * booking is left as it is.
 *
 * Throws AppError 409 `booking_not_expired` when the booking is `requested`,
 * not yet expired and the task was scheduled for its current expires_at (the
 * task fired a moment early): the handler's non-2xx makes Cloud Tasks retry.
 */
export async function expireBooking(
  db: Db,
  bookingId: string,
  { log, notifier = noopNotifier, now = new Date(), scheduledFor }: ExpireOptions,
): Promise<ExpireResult> {
  try {
    const result = await transitionBooking(db, SYSTEM_ACTOR, bookingId, 'timeout', now);
    if (!result.changed) {
      return { bookingId, outcome: 'already_declined', status: result.booking.status };
    }
    await afterBookingTransition(result, 'timeout', log, notifier);
    return { bookingId, outcome: 'declined', status: result.booking.status };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    const details = (err.details ?? {}) as { status?: string; expiresAt?: Date | null };
    switch (err.code) {
      case 'booking_not_found':
        return { bookingId, outcome: 'not_found' };
      case 'invalid_transition':
        return { bookingId, outcome: 'skipped', status: details.status };
      case 'booking_not_expired':
        if (scheduledFor && details.expiresAt?.getTime() !== scheduledFor.getTime()) {
          return { bookingId, outcome: 'stale', status: 'requested' };
        }
        throw err;
      default:
        throw err;
    }
  }
}
