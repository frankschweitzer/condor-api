import { BadRequestError, ConflictError } from '../http/errors.js';
import { firebaseAuth, type FirebaseOptions } from './firebase.js';

/** The parts of a Firebase Auth account that onboarding and operator grants use. */
export interface AuthAccount {
  uid: string;
  email?: string;
  customClaims: Record<string, unknown>;
}

/**
 * Firebase Auth admin calls (they need credentials, unlike token verification).
 * Services depend on this interface, not on firebase-admin, so tests pass a fake
 * (test/helpers/auth.ts) and never create real Firebase users.
 */
export interface AuthAdmin {
  /** The account with this email, or null. */
  getUserByEmail(email: string): Promise<AuthAccount | null>;
  /**
   * Create an email account with a chosen uid and no password; the owner sets
   * one through passwordSetupLink(). Rejects with a 409 ConflictError
   * (`email_in_use`) when the email is taken.
   */
  createUser(user: { uid: string; email: string; displayName?: string }): Promise<void>;
  /** Delete an account. Resolves if it is already gone. */
  deleteUser(uid: string): Promise<void>;
  /** Replace the account's custom claims (they reach clients on their next ID token). */
  setCustomClaims(uid: string, claims: Record<string, unknown>): Promise<void>;
  /** A one-time link where the owner of `email` sets a password and signs in. */
  passwordSetupLink(email: string): Promise<string>;
}

const codeOf = (err: unknown) => (err as { code?: unknown })?.code;

/** AuthAdmin backed by firebase-admin (or the Auth emulator when emulatorHost is set). */
export function createFirebaseAdmin(options: FirebaseOptions): AuthAdmin {
  const auth = firebaseAuth(options);
  return {
    async getUserByEmail(email) {
      try {
        const u = await auth.getUserByEmail(email);
        return { uid: u.uid, email: u.email, customClaims: u.customClaims ?? {} };
      } catch (err) {
        if (codeOf(err) === 'auth/user-not-found') return null;
        throw err;
      }
    },
    async createUser({ uid, email, displayName }) {
      try {
        await auth.createUser({ uid, email, displayName, emailVerified: false, disabled: false });
      } catch (err) {
        const code = codeOf(err);
        if (code === 'auth/email-already-exists') {
          throw new ConflictError('A Firebase account with this email already exists', {
            code: 'email_in_use',
            cause: err,
          });
        }
        if (code === 'auth/invalid-email' || code === 'auth/invalid-display-name') {
          throw new BadRequestError((err as Error).message, { cause: err });
        }
        throw err;
      }
    },
    async deleteUser(uid) {
      try {
        await auth.deleteUser(uid);
      } catch (err) {
        if (codeOf(err) !== 'auth/user-not-found') throw err;
      }
    },
    async setCustomClaims(uid, claims) {
      await auth.setCustomUserClaims(uid, claims);
    },
    passwordSetupLink: (email) => auth.generatePasswordResetLink(email),
  };
}
