import { Router } from 'express';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireGolfer } from '../middleware/auth.js';
import { idParams } from '../http/params.js';
import { validate } from '../middleware/validate.js';
import { availableCaddiesQuery, searchAvailableCaddies } from '../services/search.js';

export interface SearchDeps {
  db: Db;
  verifier: TokenVerifier;
}

/**
 * Available caddies search (BE-16), mounted at the root before /clubs (which
 * authenticates every path). Golfers only, and only at clubs where their
 * membership is active.
 */
export function searchRouter({ db, verifier }: SearchDeps) {
  const router = Router();
  router.use('/clubs/:id/caddies/available', authenticate({ verifier, db }), requireGolfer);

  /** The golfer's caddie list for `?tee_time=`, sorted, paginated. */
  router.get(
    '/clubs/:id/caddies/available',
    validate({ params: idParams, query: availableCaddiesQuery }),
    async (req, res) => {
      const golferId = profileOf(req, 'golfer').id;
      res.json(await searchAvailableCaddies(db, golferId, req.params.id, req.query));
    },
  );

  return router;
}
