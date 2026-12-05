import { Router } from 'express';
import type { AuthAdmin } from '../auth/admin.js';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, requireOperator } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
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

  return router;
}
