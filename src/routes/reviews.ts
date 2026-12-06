import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, authOf } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  createReview,
  createReviewInput,
  listCaddieReviews,
  listReviewsQuery,
} from '../services/reviews.js';

export interface ReviewsDeps {
  db: Db;
  verifier: TokenVerifier;
}

const idParams = z.object({ id: z.uuid() });

/**
 * Reviews (BE-22), mounted at the root before /caddies (whose GET /:id and
 * router-wide auth would otherwise see /caddies/{id}/reviews first).
 * Authentication is per path so other paths fall through untouched.
 */
export function reviewsRouter({ db, verifier }: ReviewsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });
  router.use('/caddies/:id/reviews', auth);

  /**
   * The booking's golfer (reviewing the caddie) or caddie (reviewing the
   * golfer), once each, after the booking is `completed`. 201 with the
   * review; see createReview() for refusals.
   */
  router.post(
    '/bookings/:id/reviews',
    auth,
    validate({ params: idParams, body: createReviewInput }),
    async (req, res) => {
      const { golfer, caddie } = authOf(req);
      const review = await createReview(
        db,
        { golferId: golfer?.id ?? null, caddieId: caddie?.id ?? null },
        req.params.id,
        req.body,
      );
      req.log.info(
        { reviewId: review.id, bookingId: review.bookingId, author: review.author },
        'review created',
      );
      res.status(201).json(review);
    },
  );

  /** Any signed-in user: golfers' reviews of a caddie, newest first, paginated. */
  router.get(
    '/caddies/:id/reviews',
    validate({ params: idParams, query: listReviewsQuery }),
    async (req, res) => {
      res.json(await listCaddieReviews(db, req.params.id, req.query));
    },
  );

  return router;
}
