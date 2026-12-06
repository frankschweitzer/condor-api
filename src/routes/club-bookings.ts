import { Router } from 'express';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireClub } from '../middleware/auth.js';
import { idParams } from '../http/params.js';
import { validate } from '../middleware/validate.js';
import type { TaskEnqueuer } from '../jobs/task-enqueuer.js';
import type { Notifier } from '../notifications/notifier.js';
import {
  afterBookingReassigned,
  clubBookingsQuery,
  listClubBookings,
  reassignBooking,
  reassignInput,
} from '../services/club-bookings.js';

export interface ClubBookingsDeps {
  db: Db;
  verifier: TokenVerifier;
  /** Booking pushes (BE-23); none when omitted. */
  notifier?: Notifier;
  /** Expiry Cloud Tasks (BE-19); none when omitted. */
  enqueuer?: TaskEnqueuer;
}

/**
 * The club's tee sheet and reassign (BE-20), mounted at the root before
 * /clubs. Authentication is per path so other paths fall through untouched.
 */
export function clubBookingsRouter({ db, verifier, notifier, enqueuer }: ClubBookingsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  /** Club: its bookings teed off on ?date= (club-local day), earliest first. */
  router.get(
    '/clubs/me/bookings',
    auth,
    requireClub,
    validate({ query: clubBookingsQuery }),
    async (req, res) => {
      res.json(await listClubBookings(db, profileOf(req, 'club').id, req.query));
    },
  );

  /**
   * Club: move one of its bookings to another caddie, who must accept it
   * (back to `requested`). 200 with the booking; see reassignBooking().
   */
  router.post(
    '/bookings/:id/reassign',
    auth,
    requireClub,
    validate({ params: idParams, body: reassignInput }),
    async (req, res) => {
      const result = await reassignBooking(db, profileOf(req, 'club').id, req.params.id, req.body);
      if (result.changed) await afterBookingReassigned(result, req.log, notifier, enqueuer);
      res.json(result.booking);
    },
  );

  return router;
}
