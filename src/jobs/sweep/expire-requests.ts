import { and, asc, eq, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { bookings } from '../../db/schema/index.js';
import type { Logger } from '../../logger.js';
import type { Notifier } from '../../notifications/notifier.js';
import { expireBooking, type ExpireOutcome } from '../booking-expiry.js';

export interface ExpireRequestsDeps {
  db: Db;
  log: Logger;
  notifier?: Notifier;
  now?: Date;
  /** Most bookings handled per run; the next sweep picks up the rest. */
  limit?: number;
}

export interface ExpireRequestsResult {
  found: number;
  outcomes: Partial<Record<ExpireOutcome, number>>;
  failed: number;
}

/**
 * Sweep step (BE-19 safety net): decline every `requested` booking whose
 * expires_at has passed, i.e. whose Cloud Task never ran (enqueue failed,
 * memory enqueuer, task dropped). Same expireBooking() as the task handler,
 * so it is just as idempotent; one booking failing doesn't stop the rest.
 */
export async function expireRequests({
  db,
  log,
  notifier,
  now = new Date(),
  limit = 200,
}: ExpireRequestsDeps): Promise<ExpireRequestsResult> {
  const due = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.status, 'requested'), lte(bookings.expiresAt, now)))
    .orderBy(asc(bookings.expiresAt))
    .limit(limit);

  const result: ExpireRequestsResult = { found: due.length, outcomes: {}, failed: 0 };
  for (const { id } of due) {
    try {
      const { outcome } = await expireBooking(db, id, { log, notifier, now });
      result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + 1;
    } catch (err) {
      result.failed++;
      log.error({ err, bookingId: id }, 'sweep: expiring booking failed');
    }
  }
  if (due.length) log.info({ step: 'expire-requests', ...result }, 'sweep: expired requests');
  return result;
}
