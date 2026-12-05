import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { UnauthorizedError } from '../http/errors.js';

/**
 * The claims of a verified Firebase ID token that the API uses. Custom claims
 * (e.g. `role: 'operator'`) sit at the top level next to the standard ones.
 */
export interface VerifiedToken {
  uid: string;
  email?: string;
  phone_number?: string;
  [claim: string]: unknown;
}

/**
 * Checks a Firebase ID token. Resolves with its claims, or rejects with an
 * UnauthorizedError when the token is malformed, expired or not for this
 * project. Any other rejection (e.g. Google's public keys can't be fetched) is
 * a server fault and becomes a 500.
 *
 * The middleware depends on this interface, not on firebase-admin, so tests
 * pass a fake.
 */
export interface TokenVerifier {
  verifyIdToken(idToken: string): Promise<VerifiedToken>;
}

export interface FirebaseVerifierOptions {
  projectId: string;
  /** host:port of the Auth emulator; firebase-admin then accepts its unsigned tokens. */
  emulatorHost?: string;
}

// firebase-admin error codes that mean "the caller's token is bad", not "we broke".
const INVALID_TOKEN_CODES = new Set([
  'auth/argument-error',
  'auth/invalid-argument',
  'auth/invalid-id-token',
  'auth/id-token-revoked',
  'auth/user-disabled',
]);

/** Map a firebase-admin verifyIdToken rejection to a 401, or undefined if it isn't the caller's fault. */
export function toUnauthorized(err: unknown): UnauthorizedError | undefined {
  const code = (err as { code?: unknown })?.code;
  if (code === 'auth/id-token-expired') {
    return new UnauthorizedError('ID token has expired', { code: 'token_expired', cause: err });
  }
  if (typeof code === 'string' && INVALID_TOKEN_CODES.has(code)) {
    return new UnauthorizedError('ID token is invalid', { code: 'token_invalid', cause: err });
  }
  return undefined;
}

/**
 * Verifier backed by firebase-admin. Uses Application Default Credentials and
 * the project ID only: verifying a token needs no credentials at all (it checks
 * the signature against Google's public certificates), and there are never key
 * files. Revocation is not checked (that needs an admin API call per request).
 */
export function createFirebaseVerifier({
  projectId,
  emulatorHost,
}: FirebaseVerifierOptions): TokenVerifier {
  // firebase-admin only reads the emulator host from the environment.
  if (emulatorHost) process.env.FIREBASE_AUTH_EMULATOR_HOST = emulatorHost;

  // A named app per project, so this can be called more than once (tests).
  const name = `condor-api:${projectId}`;
  const app =
    getApps().find((a) => a.name === name) ??
    initializeApp({ projectId, credential: applicationDefault() }, name);
  const auth = getAuth(app);

  return {
    async verifyIdToken(idToken) {
      try {
        return await auth.verifyIdToken(idToken);
      } catch (err) {
        throw toUnauthorized(err) ?? err;
      }
    },
  };
}
