import { Router } from 'express';
import type { AuthAdmin } from '../auth/admin.js';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, requireOperator } from '../middleware/auth.js';
import { idParams } from '../http/params.js';
import { validate } from '../middleware/validate.js';
import {
  operatorUpdateCaddieInput,
  toOwnCaddie,
  updateCaddieProfile,
} from '../services/caddies.js';
import { createClubInput, createClubWithLogin } from '../services/clubs.js';

export interface InternalDeps {
  db: Db;
  verifier: TokenVerifier;
  admin: AuthAdmin;
}

/**
 * Condor-operator-only endpoints, mounted at /internal. Every route needs a
 * Firebase ID token carrying the custom claim `role: 'operator'`
 * (`npm run grant-operator <email>`), never a club login.
 */
export function internalRouter({ db, verifier, admin }: InternalDeps) {
  const router = Router();
  router.use(authenticate({ verifier, db }), requireOperator);

  /** Create a club and its single login (Firebase account + users row + clubs row). */
  router.post('/clubs', validate({ body: createClubInput }), async (req, res) => {
    const created = await createClubWithLogin({ db, admin, log: req.log }, req.body);
    req.log.info({ clubId: created.club.id, clubUid: created.login.firebaseUid }, 'club onboarded');
    res.status(201).json(created);
  });

  /**
   * Set or clear (null) where a caddie was trained. Part of Condor's audit and
   * verification of caddies: neither caddies nor clubs can write it (BE-27).
   */
  router.patch(
    '/caddies/:id',
    validate({ params: idParams, body: operatorUpdateCaddieInput }),
    async (req, res) => {
      const caddie = await updateCaddieProfile(db, req.params.id, req.body);
      req.log.info({ caddieId: caddie.id }, 'caddie trained_at set by operator');
      res.json(toOwnCaddie(caddie));
    },
  );

  return router;
}
