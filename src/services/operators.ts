import type { AuthAdmin } from '../auth/admin.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import { CLUB_UID_PREFIX } from './clubs.js';

export interface OperatorChange {
  uid: string;
  /** The account's custom claims after the change. */
  claims: Record<string, unknown>;
  /** False when the account was already in the requested state. */
  changed: boolean;
}

/**
 * Grant (or with `grant: false`, revoke) the Condor-operator custom claim
 * `role: 'operator'` on an existing Firebase account. Other custom claims are
 * kept. requireOperator sees the change on the account's next ID token (sign
 * out and in, or force a token refresh).
 *
 * Club logins can't be operators: the operator check is meant to be separate
 * from any club's login.
 */
export async function setOperator(
  admin: AuthAdmin,
  email: string,
  grant: boolean,
): Promise<OperatorChange> {
  const account = await admin.getUserByEmail(email.trim().toLowerCase());
  if (!account) {
    throw new NotFoundError(`No Firebase account with email ${email}; sign in once first`, {
      code: 'user_not_found',
    });
  }
  if (grant && account.uid.startsWith(CLUB_UID_PREFIX)) {
    throw new ConflictError('A club login cannot be a Condor operator', {
      code: 'club_login',
    });
  }

  const { role, ...others } = account.customClaims;
  const isOperator = role === 'operator';
  if (grant === isOperator)
    return { uid: account.uid, claims: account.customClaims, changed: false };
  if (grant && role !== undefined) {
    throw new ConflictError(`Account already has custom claim role=${JSON.stringify(role)}`, {
      code: 'role_conflict',
    });
  }

  const claims = grant ? { ...others, role: 'operator' } : others;
  await admin.setCustomClaims(account.uid, claims);
  return { uid: account.uid, claims, changed: true };
}
