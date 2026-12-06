import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { bookings } from '../../db/schema/index.js';
import type { Logger } from '../../logger.js';
import { creditCompletedLoops } from '../../services/booking-transitions.js';

/**
 * Sweep step (BE-21): complete every `checked_in` booking whose round is over,
 * and credit the caddie's loop for each.
 *
 * "Over" is ends_at <= now. ends_at is already the round end plus the travel
 * buffer (holdEndsAt(): tee_time + clubs.default_round_minutes +
 * TRAVEL_BUFFER_MINUTES in services/search.ts), so no extra constant is needed:
 * a caddie who forgets to tap "complete" is done for the day once the hold
 * their booking reserved has run out.
 *
 * Exactly-once: one transaction runs UPDATE ... WHERE status = 'checked_in'
 * RETURNING, then credits only the returned rows. A user completing the same
 * booking at the same moment locks the row first or second; whichever UPDATE
 * runs second re-checks `status = 'checked_in'` after the first commits, no
 * longer matches, and credits nothing. Safe to re-run (Cloud Scheduler
 * retries): a second pass finds nothing left to complete.
 */
export async function autoCompleteBookings(
  db: Db,
  log: Logger,
  now = new Date(),
): Promise<{ completed: string[] }> {
  const rows = await db.transaction(async (tx) => {
    const done = await tx
      .update(bookings)
      .set({ status: 'completed' })
      .where(and(eq(bookings.status, 'checked_in'), lte(bookings.endsAt, now)))
      .returning({ id: bookings.id, caddieId: bookings.caddieId, clubId: bookings.clubId });
    await creditCompletedLoops(tx, done);
    return done;
  });
  if (rows.length) {
    log.info(
      {
        job: 'sweep',
        step: 'auto-complete',
        count: rows.length,
        bookingIds: rows.map((r) => r.id),
      },
      'auto-completed bookings',
    );
  }
  return { completed: rows.map((r) => r.id) };
}
