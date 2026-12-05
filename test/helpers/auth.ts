import express from 'express';
import type { AuthAccount, AuthAdmin } from '../../src/auth/admin.js';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/verifier.js';
import type { Db } from '../../src/db/client.js';
import { ConflictError, UnauthorizedError } from '../../src/http/errors.js';
import { createLogger, httpLogger } from '../../src/logger.js';
import {
  authenticate,
  authOf,
  profileOf,
  requireCaddie,
  requireClub,
  requireGolfer,
  requireOperator,
  requireRole,
} from '../../src/middleware/auth.js';
import { errorHandler, notFound } from '../../src/middleware/errors.js';

/**
 * Fake verifier: the bearer token is a key into `tokens`. Unknown tokens are
 * rejected like firebase-admin rejects a bad one; "expired" like an expired one.
 */
export function fakeVerifier(tokens: Record<string, VerifiedToken>): TokenVerifier {
  return {
    async verifyIdToken(idToken) {
      if (idToken === 'expired') {
        throw new UnauthorizedError('ID token has expired', { code: 'token_expired' });
      }
      const claims = tokens[idToken];
      if (!claims) throw new UnauthorizedError('ID token is invalid', { code: 'token_invalid' });
      return claims;
    },
  };
}

/**
 * In-memory AuthAdmin: never talks to Firebase. `accounts` is keyed by uid and
 * can be pre-seeded or inspected. Set `failNext.<method>` to make the next call
 * of that method reject with the given error.
 */
export function fakeAuthAdmin() {
  const accounts = new Map<string, AuthAccount>();
  const failNext: Partial<Record<keyof AuthAdmin, Error>> = {};
  const maybeFail = (method: keyof AuthAdmin) => {
    const err = failNext[method];
    if (err) {
      delete failNext[method];
      throw err;
    }
  };
  const admin: AuthAdmin = {
    async getUserByEmail(email) {
      maybeFail('getUserByEmail');
      return [...accounts.values()].find((a) => a.email === email) ?? null;
    },
    async createUser({ uid, email }) {
      maybeFail('createUser');
      if ([...accounts.values()].some((a) => a.email === email)) {
        throw new ConflictError('A Firebase account with this email already exists', {
          code: 'email_in_use',
        });
      }
      accounts.set(uid, { uid, email, customClaims: {} });
    },
    async deleteUser(uid) {
      maybeFail('deleteUser');
      accounts.delete(uid);
    },
    async setCustomClaims(uid, claims) {
      maybeFail('setCustomClaims');
      const account = accounts.get(uid);
      if (!account) throw new Error(`no account ${uid}`);
      account.customClaims = claims;
    },
    async passwordSetupLink(email) {
      maybeFail('passwordSetupLink');
      return `https://example.test/reset?email=${encodeURIComponent(email)}`;
    },
  };
  return { admin, accounts, failNext };
}

/** A small app with one route per guard; each echoes who the caller is. */
export function authTestApp(verifier: TokenVerifier, db: Db) {
  const app = express();
  app.use(httpLogger(createLogger({ level: 'silent' })));

  // Guard without authenticate(): a wiring mistake must still fail closed.
  app.get('/unauthenticated/golfer', requireGolfer, (_req, res) => {
    res.json({ ok: true });
  });

  app.use(authenticate({ verifier, db }));
  const whoami: express.RequestHandler = (req, res) => {
    const auth = authOf(req);
    res.json({
      uid: auth.uid,
      userId: auth.user.id,
      email: auth.user.email,
      roles: [...auth.roles].sort(),
      golferId: auth.golfer?.id ?? null,
      caddieId: auth.caddie?.id ?? null,
      clubId: auth.club?.id ?? null,
    });
  };
  app.get('/me', whoami);
  app.get('/golfer', requireGolfer, whoami);
  app.get('/caddie', requireCaddie, whoami);
  app.get('/club', requireClub, whoami);
  app.get('/operator', requireOperator, whoami);
  app.get('/golfer-or-caddie', requireRole('golfer', 'caddie'), whoami);
  app.get('/golfer-name', (req, res) => {
    res.json({ name: profileOf(req, 'golfer').name });
  });

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
