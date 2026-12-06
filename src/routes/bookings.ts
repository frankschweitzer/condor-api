import { Router, type Request } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import {
  authenticate,
  authOf,
  profileOf,
  requireCaddie,
  requireGolfer,
} from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { TaskEnqueuer } from '../jobs/task-enqueuer.js';
import type { Notifier } from '../notifications/notifier.js';
import {
  afterBookingRequested,
  createBookingInput,
  createBookingRequest,
  getBookingFor,
  listBookingsQuery,
  listCaddieBookings,
  listGolferBookings,
  type BookingViewer,
} from '../services/bookings.js';
import {
  afterBookingTransition,
  bookingActions,
  bookingTransitions,
  transitionBooking,
} from '../services/booking-transitions.js';

export interface BookingsDeps {
  db: Db;
  verifier: TokenVerifier;
  /** Booking pushes (BE-23); none when omitted. */
  notifier?: Notifier;
  /** Expiry Cloud Tasks (BE-19); none when omitted (the sweep still expires). */
  enqueuer?: TaskEnqueuer;
}

function viewerOf(req: Request): BookingViewer {
  const { golfer, caddie, club } = authOf(req);
  return { golferId: golfer?.id ?? null, caddieId: caddie?.id ?? null, clubId: club?.id ?? null };
}

const bookingIdParams = z.object({ id: z.uuid() });

/**
 * Booking requests (BE-17) and their transitions (BE-18), mounted at the root
 * before /caddies (whose GET /:id would otherwise take /caddies/me/bookings).
 * Authentication is per path so other paths fall through untouched.
 */
export function bookingsRouter({ db, verifier, notifier, enqueuer }: BookingsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });
  router.use('/golfers/me/bookings', auth, requireGolfer);
  router.use('/caddies/me/bookings', auth, requireCaddie);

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
      if (created) await afterBookingRequested(booking, req.log, notifier, enqueuer);
      res.status(created ? 201 : 200).json(booking);
    },
  );

  /** The golfer, caddie or club on the booking; 404 for anyone else. */
  router.get('/bookings/:id', auth, validate({ params: bookingIdParams }), async (req, res) => {
    res.json(await getBookingFor(db, viewerOf(req), req.params.id));
  });

  /**
   * POST /bookings/{id}/accept · /decline (the booking's caddie) and /cancel
   * (its golfer). 200 with the booking; see transitionBooking() for refusals.
   * The role check comes first, so a caller with no profile of the acting
   * kind gets 403 without learning whether the booking exists.
   */
  for (const action of bookingActions) {
    const requireActor =
      bookingTransitions[action].actor === 'caddie' ? requireCaddie : requireGolfer;
    router.post(
      `/bookings/:id/${action}`,
      auth,
      requireActor,
      validate({ params: bookingIdParams }),
      async (req, res) => {
        const result = await transitionBooking(db, viewerOf(req), req.params.id, action);
        if (result.changed) await afterBookingTransition(result, action, req.log, notifier);
        res.json(result.booking);
      },
    );
  }

  /** Golfer: their bookings at every club, latest tee time first, optionally by status. */
  router.get('/golfers/me/bookings', validate({ query: listBookingsQuery }), async (req, res) => {
    res.json(await listGolferBookings(db, profileOf(req, 'golfer').id, req.query));
  });

  /** Caddie: their bookings at every club, latest tee time first, optionally by status. */
  router.get('/caddies/me/bookings', validate({ query: listBookingsQuery }), async (req, res) => {
    res.json(await listCaddieBookings(db, profileOf(req, 'caddie').id, req.query));
  });

  return router;
}
