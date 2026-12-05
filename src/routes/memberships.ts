import { Router } from 'express';
import { z } from 'zod';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, profileOf, requireClub, requireGolfer } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  createMembershipInput,
  listClubMemberships,
  listGolferMemberships,
  listMembershipsQuery,
  requestMembership,
  updateClubMembership,
  updateMembershipInput,
} from '../services/memberships.js';

export interface MembershipsDeps {
  db: Db;
  verifier: TokenVerifier;
}

const idParams = z.object({ id: z.uuid() });

/**
 * Golfer club memberships (BE-14), mounted at the root before /clubs.
 * Golfers ask to join (`pending`); the club approves (`active`) or revokes.
 * Authentication is per path so other paths fall through untouched.
 */
export function membershipsRouter({ db, verifier }: MembershipsDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  // Guards for the /me paths run as path middleware, so the list handlers'
  // req.query is typed by validate() alone (Express can't infer it through a
  // chain of differently typed handlers).
  router.use('/clubs/me/memberships', auth, requireClub);
  router.use('/golfers/me/memberships', auth, requireGolfer);

  /** Club: its memberships, optionally `?status=pending|active|revoked`, paginated. */
  router.get(
    '/clubs/me/memberships',
    validate({ query: listMembershipsQuery }),
    async (req, res) => {
      res.json(await listClubMemberships(db, profileOf(req, 'club').id, req.query));
    },
  );

  /** Club: approve / revoke / edit one of its own memberships. */
  router.patch(
    '/clubs/me/memberships/:id',
    validate({ params: idParams, body: updateMembershipInput }),
    async (req, res) => {
      const clubId = profileOf(req, 'club').id;
      const membership = await updateClubMembership(db, clubId, req.params.id, req.body);
      req.log.info(
        { clubId, membershipId: membership.id, fields: Object.keys(req.body) },
        'club membership updated',
      );
      res.json(membership);
    },
  );

  /** Golfer: ask to join a club. Always starts `pending`. */
  router.post(
    '/clubs/:id/memberships',
    auth,
    requireGolfer,
    validate({ params: idParams, body: createMembershipInput }),
    async (req, res) => {
      const golferId = profileOf(req, 'golfer').id;
      const membership = await requestMembership(db, golferId, req.params.id, req.body);
      req.log.info(
        { golferId, clubId: membership.clubId, membershipId: membership.id },
        'membership requested',
      );
      res.status(201).json(membership);
    },
  );

  /** Golfer: their memberships at every club, optionally filtered by status. */
  router.get(
    '/golfers/me/memberships',
    validate({ query: listMembershipsQuery }),
    async (req, res) => {
      res.json(await listGolferMemberships(db, profileOf(req, 'golfer').id, req.query));
    },
  );

  return router;
}
