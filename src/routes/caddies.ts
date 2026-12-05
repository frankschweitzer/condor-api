import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, authOf, profileOf, requireCaddie } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  createCaddieInput,
  createCaddieProfile,
  getPublicCaddie,
  updateCaddieInput,
  updateCaddieProfile,
} from '../services/caddies.js';

export interface CaddiesDeps {
  db: Db;
  verifier: TokenVerifier;
}

const caddieIdParams = z.object({ id: z.uuid() });

/** Caddie profiles, mounted at /caddies. Every route needs a Firebase ID token. */
export function caddiesRouter({ db, verifier }: CaddiesDeps) {
  const router = Router();
  router.use(authenticate({ verifier, db }));

  /** Create the caller's caddie profile. Any signed-in user, golfers included. */
  router.post('/me', validate({ body: createCaddieInput }), async (req, res) => {
    const caddie = await createCaddieProfile(db, authOf(req).user.id, req.body);
    req.log.info({ caddieId: caddie.id }, 'caddie profile created');
    res.status(201).json(caddie);
  });

  /** Update the caller's caddie profile. */
  router.patch('/me', requireCaddie, validate({ body: updateCaddieInput }), async (req, res) => {
    res.json(await updateCaddieProfile(db, profileOf(req, 'caddie').id, req.body));
  });

  /** Public profile shown to golfers: name, photo, bio, experience, rating. */
  router.get('/:id', validate({ params: caddieIdParams }), async (req, res) => {
    res.json(await getPublicCaddie(db, req.params.id));
  });

  return router;
}
