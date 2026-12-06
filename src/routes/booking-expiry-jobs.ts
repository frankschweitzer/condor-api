import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { EXPIRE_BOOKING_PATH, expireBooking } from '../jobs/booking-expiry.js';
import { authenticateJobCaller, type JobAuthOptions } from '../middleware/job-auth.js';
import { validate } from '../middleware/validate.js';
import type { Notifier } from '../notifications/notifier.js';

export interface BookingExpiryJobsDeps {
  db: Db;
  notifier?: Notifier;
}

export const expireBookingBody = z.object({
  bookingId: z.uuid(),
  expiresAt: z.coerce.date().optional(),
});

/** The task's path relative to the /internal/jobs mount. */
const PATH = EXPIRE_BOOKING_PATH.replace(/^\/internal\/jobs/, '');

/**
 * POST /internal/jobs/expire-booking (BE-19), called by the expiry Cloud Task
 * enqueued when a request is created. Mounted at /internal/jobs before
 * jobsRouter (whose catch-all 404s unknown job paths); it authenticates only
 * its own path, so other job paths pass through to jobsRouter.
 *
 * 200 `{ bookingId, outcome, status }` for every final outcome, including a
 * booking that was accepted, declined or cancelled meanwhile (left untouched)
 * and a stale task, so Cloud Tasks doesn't retry. 409 `booking_not_expired`
 * only if the task fired before its own expires_at: Cloud Tasks retries it.
 */
export function bookingExpiryJobsRouter(
  auth: JobAuthOptions,
  { db, notifier }: BookingExpiryJobsDeps,
) {
  const router = Router();
  router.post(
    PATH,
    authenticateJobCaller(auth),
    validate({ body: expireBookingBody }),
    async (req, res) => {
      const { bookingId, expiresAt } = req.body as z.infer<typeof expireBookingBody>;
      const result = await expireBooking(db, bookingId, {
        log: req.log,
        notifier,
        scheduledFor: expiresAt,
      });
      req.log.info(
        { job: 'expire-booking', ...result, task: req.get('x-cloudtasks-taskname') },
        'job expire-booking',
      );
      res.json(result);
    },
  );
  return router;
}
