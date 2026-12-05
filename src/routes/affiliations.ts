import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireCaddie, requireClub } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  applyInput,
  applyToClub,
  listAffiliationsQuery,
  listCaddieAffiliations,
  listClubAffiliations,
  setRateInput,
  setSuggestedRate,
  updateAffiliationInput,
  updateClubAffiliation,
} from '../services/affiliations.js';

export interface AffiliationsDeps {
  db: Db;
  verifier: TokenVerifier;
}

const idParams = z.object({ id: z.uuid() });

/**
 * Caddie ↔ club affiliations (BE-13), mounted at the app root because the
 * routes span /clubs and /caddies. Kept apart from clubsRouter/caddiesRouter so
 * other club-side features can grow those files independently. Authentication
 * is per path (never router-wide) so other paths fall through untouched.
 *
 * Caddie: POST /clubs/{id}/affiliations, GET /caddies/me/affiliations,
 *         PUT /caddies/me/clubs/{id}/rate
 * Club:   GET /clubs/me/affiliations?status=, PATCH /clubs/me/affiliations/{id}
 */
export function affiliationsRouter({ db, verifier }: AffiliationsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  // ---- Club (its own roster only) ----

  // Guards for the /me list paths run as path middleware (as in memberships.ts),
  // so the list handlers' req.query is typed by validate() alone.
  router.use('/clubs/me/affiliations', auth, requireClub);
  router.use('/caddies/me/affiliations', auth, requireCaddie);

  /** Applications and roster, optionally filtered by status. Paginated. */
  router.get(
    '/clubs/me/affiliations',
    validate({ query: listAffiliationsQuery }),
    async (req, res) => {
      res.json(await listClubAffiliations(db, profileOf(req, 'club').id, req.query));
    },
  );

  /** Approve, remove and/or set the level of one of the club's caddies. */
  router.patch(
    '/clubs/me/affiliations/:id',
    validate({ params: idParams, body: updateAffiliationInput }),
    async (req, res) => {
      const clubId = profileOf(req, 'club').id;
      const affiliation = await updateClubAffiliation(db, clubId, req.params.id, req.body);
      req.log.info(
        { clubId, affiliationId: affiliation.id, changes: req.body },
        'caddie affiliation updated',
      );
      res.json(affiliation);
    },
  );

  // ---- Caddie (their own affiliations only) ----

  /** Apply to a club, optionally with a suggested rate. */
  router.post(
    '/clubs/:id/affiliations',
    auth,
    requireCaddie,
    validate({ params: idParams, body: applyInput }),
    async (req, res) => {
      const caddieId = profileOf(req, 'caddie').id;
      const affiliation = await applyToClub(db, caddieId, req.params.id, req.body);
      req.log.info(
        { caddieId, clubId: req.params.id, affiliationId: affiliation.id },
        'caddie applied to club',
      );
      res.status(201).json(affiliation);
    },
  );

  /** The caller's clubs, optionally filtered by status. Paginated. */
  router.get(
    '/caddies/me/affiliations',
    validate({ query: listAffiliationsQuery }),
    async (req, res) => {
      res.json(await listCaddieAffiliations(db, profileOf(req, 'caddie').id, req.query));
    },
  );

  /** Set or clear (null) the caller's suggested rate at a club. */
  router.put(
    '/caddies/me/clubs/:id/rate',
    auth,
    requireCaddie,
    validate({ params: idParams, body: setRateInput }),
    async (req, res) => {
      const caddieId = profileOf(req, 'caddie').id;
      res.json(await setSuggestedRate(db, caddieId, req.params.id, req.body));
    },
  );

  return router;
}
