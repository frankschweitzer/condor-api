import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  afterBookingTransition,
  actorsOf,
  lifecycleActions,
  transitionBooking,
  type BookingAction,
} from '../services/booking-transitions.js';
import { bookingIdParams, viewerOf, type BookingsDeps } from './bookings.js';

/** URL segment of each day-of-round action. */
export const lifecyclePaths: Record<(typeof lifecycleActions)[number], string> = {
  check_in: 'check-in',
  complete: 'complete',
  no_show: 'no-show',
};

/**
 * Day-of-round booking actions (BE-21), mounted at the root:
 *   POST /bookings/{id}/check-in  (the booking's caddie)
 *   POST /bookings/{id}/complete  (its caddie or golfer; credits one loop)
 *   POST /bookings/{id}/no-show   (its golfer or club)
 * 200 with the booking. Same rules as BE-18's actions (transitionBooking()):
 * the role check comes first (403 without a profile of an acting kind), then
 * 404 unless the caller is on the booking, 403 `booking_action_forbidden` if
 * they are on it only as a side that can't act, 409 for a status or time the
 * table doesn't allow. Repeating an action that already took effect is 200.
 */
export function bookingLifecycleRouter({ db, verifier, notifier }: BookingsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  for (const action of lifecycleActions satisfies readonly BookingAction[]) {
    router.post(
      `/bookings/:id/${lifecyclePaths[action]}`,
      auth,
      requireRole(...actorsOf(action)),
      validate({ params: bookingIdParams }),
      async (req, res) => {
        const result = await transitionBooking(db, viewerOf(req), req.params.id, action);
        if (result.changed) await afterBookingTransition(result, action, req.log, notifier);
        res.json(result.booking);
      },
    );
  }

  return router;
}
