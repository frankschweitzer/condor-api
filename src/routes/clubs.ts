import { Router } from 'express';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireClub } from '../middleware/auth.js';
import { idParams } from '../http/params.js';
import { validate } from '../middleware/validate.js';
import {
  getClub,
  getPublicClub,
  searchClubs,
  searchClubsQuery,
  updateClub,
  updateClubInput,
} from '../services/clubs.js';

export interface ClubsDeps {
  db: Db;
  verifier: TokenVerifier;
}

/**
 * Club endpoints, mounted at /clubs. Every route needs a Firebase ID token.
 * `/clubs/me…` is for the club's own login; `/clubs` (search) and `/clubs/:id`
 * are for any signed-in user.
 */
export function clubsRouter({ db, verifier }: ClubsDeps) {
  const router = Router();
  router.use(authenticate({ verifier, db }));

  /** Find clubs by name or address (city/state), for golfers and caddies to join. */
  router.get('/', validate({ query: searchClubsQuery }), async (req, res) => {
    res.json(await searchClubs(db, req.query));
  });

  /** The caller's club: profile and booking rules. */
  router.get('/me', requireClub, async (req, res) => {
    res.json(await getClub(db, profileOf(req, 'club').id));
  });

  /** Update the caller's club profile and/or booking rules (partial). */
  router.patch('/me', requireClub, validate({ body: updateClubInput }), async (req, res) => {
    const club = await updateClub(db, profileOf(req, 'club').id, req.body);
    req.log.info({ clubId: club.id, fields: Object.keys(req.body) }, 'club profile updated');
    res.json(club);
  });

  /** Public club info for golfers and caddies. */
  router.get('/:id', validate({ params: idParams }), async (req, res) => {
    res.json(await getPublicClub(db, req.params.id));
  });

  return router;
}
