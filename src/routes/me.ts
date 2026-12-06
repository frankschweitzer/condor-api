import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, authOf, profileOf, requireGolfer } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  addFavoriteCaddie,
  createGolfer,
  createGolferInput,
  removeFavoriteCaddie,
  updateGolfer,
  updateGolferInput,
} from '../services/golfers.js';
import { buildMe } from '../services/me.js';

export interface MeDeps {
  db: Db;
  verifier: TokenVerifier;
}

export const caddieParams = z.object({ caddieId: z.uuid() });

/**
 * The signed-in caller's own account: GET /me and the golfer profile under
 * /golfers/me. Authentication is per route (not router.use) so unknown paths
 * still fall through to the 404 handler.
 */
export function meRouter({ db, verifier }: MeDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  /** The user and whichever profiles they hold (golfer, caddie, club). */
  router.get('/me', auth, async (req, res) => {
    res.json(await buildMe(db, authOf(req)));
  });

  /** Become a golfer. 409 `golfer_profile_exists` if already one. */
  router.post('/golfers/me', auth, validate({ body: createGolferInput }), async (req, res) => {
    const golfer = await createGolfer(db, authOf(req).user.id, req.body);
    req.log.info({ golferId: golfer.id }, 'golfer profile created');
    res.status(201).json(golfer);
  });

  router.patch(
    '/golfers/me',
    auth,
    requireGolfer,
    validate({ body: updateGolferInput }),
    async (req, res) => {
      res.json(await updateGolfer(db, profileOf(req, 'golfer').id, req.body));
    },
  );

  /** Add / remove a favorite caddie; both are idempotent and return the new list. */
  router.put(
    '/golfers/me/favorites/:caddieId',
    auth,
    requireGolfer,
    validate({ params: caddieParams }),
    async (req, res) => {
      const ids = await addFavoriteCaddie(db, profileOf(req, 'golfer').id, req.params.caddieId);
      res.json({ favoriteCaddieIds: ids });
    },
  );

  router.delete(
    '/golfers/me/favorites/:caddieId',
    auth,
    requireGolfer,
    validate({ params: caddieParams }),
    async (req, res) => {
      const ids = await removeFavoriteCaddie(db, profileOf(req, 'golfer').id, req.params.caddieId);
      res.json({ favoriteCaddieIds: ids });
    },
  );

  return router;
}
