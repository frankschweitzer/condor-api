import { Router } from 'express';
import type { TokenVerifier } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { authenticate, authOf } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  deviceTokenParams,
  listDeviceTokens,
  registerDeviceToken,
  registerDeviceTokenInput,
  removeDeviceToken,
} from '../services/device-tokens.js';

export interface DeviceTokensDeps {
  db: Db;
  verifier: TokenVerifier;
}

/**
 * The signed-in user's push tokens (BE-23). Any signed-in user may register,
 * whatever their roles: tokens belong to the user, so one device gets the
 * pushes for every profile they hold.
 */
export function deviceTokensRouter({ db, verifier }: DeviceTokensDeps) {
  const router = Router();
  const auth = authenticate({ verifier, db });

  /** Register or refresh this device's token. 201 if new for the user, 200 if refreshed. */
  router.post(
    '/me/device-tokens',
    auth,
    validate({ body: registerDeviceTokenInput }),
    async (req, res) => {
      const { deviceToken, created } = await registerDeviceToken(db, authOf(req).user.id, req.body);
      res.status(created ? 201 : 200).json(deviceToken);
    },
  );

  /** The user's registered devices, most recently seen first. */
  router.get('/me/device-tokens', auth, async (req, res) => {
    res.json({ items: await listDeviceTokens(db, authOf(req).user.id) });
  });

  /** Unregister a token (on sign-out). 204 whether or not it was registered. */
  router.delete(
    '/me/device-tokens/:token',
    auth,
    validate({ params: deviceTokenParams }),
    async (req, res) => {
      await removeDeviceToken(db, authOf(req).user.id, req.params.token);
      res.status(204).end();
    },
  );

  return router;
}
