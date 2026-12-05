import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, authOf, profileOf, requireGolfer } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  afterBookingRequested,
  createBookingInput,
  createBookingRequest,
  getBookingFor,
  listBookingsQuery,
  listGolferBookings,
} from '../services/bookings.js';

export interface BookingsDeps {
  db: Db;
  verifier: TokenVerifier;
}

/**
 * Booking requests (BE-17), mounted at the root. Authentication is per path
 * so other paths fall through untouched.
 */
export function bookingsRouter({ db, verifier }: BookingsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });
  router.use('/golfers/me/bookings', auth, requireGolfer);

  /**
   * Golfer: request a caddie for a tee time. 201 with the new `requested`
   * booking; 200 with the existing one when this repeats the golfer's own
   * still-held request (safe client retry).
   */
  router.post(
    '/bookings',
    auth,
    requireGolfer,
    validate({ body: createBookingInput }),
    async (req, res) => {
      const golferId = profileOf(req, 'golfer').id;
      const { booking, created } = await createBookingRequest(db, golferId, req.body);
      if (created) await afterBookingRequested(booking, req.log);
      res.status(created ? 201 : 200).json(booking);
    },
  );

  /** The golfer, caddie or club on the booking; 404 for anyone else. */
  router.get(
    '/bookings/:id',
    auth,
    validate({ params: z.object({ id: z.uuid() }) }),
    async (req, res) => {
      const { golfer, caddie, club } = authOf(req);
      const viewer = {
        golferId: golfer?.id ?? null,
        caddieId: caddie?.id ?? null,
        clubId: club?.id ?? null,
      };
      res.json(await getBookingFor(db, viewer, req.params.id));
    },
  );

  /** Golfer: their bookings at every club, latest tee time first, optionally by status. */
  router.get('/golfers/me/bookings', validate({ query: listBookingsQuery }), async (req, res) => {
    res.json(await listGolferBookings(db, profileOf(req, 'golfer').id, req.query));
  });

  return router;
}
