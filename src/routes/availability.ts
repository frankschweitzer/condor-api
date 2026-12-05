import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireCaddie } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  createAvailability,
  createAvailabilityInput,
  deleteAvailability,
  listAvailabilityQuery,
  listMyAvailability,
  listMyOccurrences,
  occurrencesQuery,
  updateAvailability,
  updateAvailabilityInput,
} from '../services/availability.js';

export interface AvailabilityDeps {
  db: Db;
  verifier: TokenVerifier;
}

const idParams = z.object({ id: z.uuid() });

/**
 * The caller's availability windows (BE-15), per club. Mounted at the app root
 * before caddiesRouter (which authenticates router-wide); auth runs only on
 * /caddies/me/availability paths.
 *
 *   GET    /caddies/me/availability?clubId=        windows as stored (paginated)
 *   GET    /caddies/me/availability/occurrences?from=&to=&clubId=   expanded
 *   POST   /caddies/me/availability                publish a window
 *   PATCH  /caddies/me/availability/{id}           change times / recurrence
 *   DELETE /caddies/me/availability/{id}
 */
export function availabilityRouter({ db, verifier }: AvailabilityDeps) {
  const router = Router();
  const base = '/caddies/me/availability';
  router.use(base, authenticate({ verifier, db }), requireCaddie);

  router.get(base, validate({ query: listAvailabilityQuery }), async (req, res) => {
    res.json(await listMyAvailability(db, profileOf(req, 'caddie').id, req.query));
  });

  // Before /:id so "occurrences" isn't read as an id.
  router.get(`${base}/occurrences`, validate({ query: occurrencesQuery }), async (req, res) => {
    res.json(await listMyOccurrences(db, profileOf(req, 'caddie').id, req.query));
  });

  router.post(base, validate({ body: createAvailabilityInput }), async (req, res) => {
    const caddieId = profileOf(req, 'caddie').id;
    const window = await createAvailability(db, caddieId, req.body);
    req.log.info(
      { caddieId, clubId: window.clubId, availabilityId: window.id },
      'availability created',
    );
    res.status(201).json(window);
  });

  router.patch(
    `${base}/:id`,
    validate({ params: idParams, body: updateAvailabilityInput }),
    async (req, res) => {
      res.json(await updateAvailability(db, profileOf(req, 'caddie').id, req.params.id, req.body));
    },
  );

  router.delete(`${base}/:id`, validate({ params: idParams }), async (req, res) => {
    await deleteAvailability(db, profileOf(req, 'caddie').id, req.params.id);
    res.status(204).end();
  });

  return router;
}
