import type { Request, RequestHandler } from 'express';
import type { TokenVerifier, VerifiedToken } from '../auth/verifier.js';
import type { Db } from '../db/client.js';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';
import { loadOrCreateUser, type UserWithProfiles } from '../services/users.js';

export type Role = 'golfer' | 'caddie' | 'club' | 'operator';

type Golfer = NonNullable<UserWithProfiles['golfer']>;
type Caddie = NonNullable<UserWithProfiles['caddie']>;
type Club = NonNullable<UserWithProfiles['club']>;

/** Who the caller is; set on `req.auth` by authenticate(). */
export interface AuthContext {
  /** Firebase UID (users.firebase_uid). */
  uid: string;
  /** All claims of the verified ID token, custom claims included. */
  claims: VerifiedToken;
  /** The caller's users row (created on first request, so never missing). */
  user: Omit<UserWithProfiles, 'golfer' | 'caddie' | 'club'>;
  golfer: Golfer | null;
  caddie: Caddie | null;
  club: Club | null;
  /** Roles the caller holds: a role per profile, plus `operator` from the custom claim. */
  roles: ReadonlySet<Role>;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by authenticate(); undefined on routes that don't use it. */
    auth?: AuthContext;
  }
}

export interface AuthDeps {
  verifier: TokenVerifier;
  db: Db;
}

const BEARER = /^Bearer +([^\s]+)$/i;

function bearerToken(req: Request): string {
  const header = req.get('authorization');
  if (!header) {
    throw new UnauthorizedError('Missing Authorization header', { code: 'token_missing' });
  }
  const match = BEARER.exec(header.trim());
  if (!match) {
    throw new UnauthorizedError('Authorization header must be "Bearer <Firebase ID token>"', {
      code: 'token_invalid',
    });
  }
  return match[1]!;
}

function toAuthContext(claims: VerifiedToken, row: UserWithProfiles): AuthContext {
  const { golfer, caddie, club, ...user } = row;
  const roles = new Set<Role>();
  if (golfer) roles.add('golfer');
  if (caddie) roles.add('caddie');
  if (club) roles.add('club');
  if (claims.role === 'operator') roles.add('operator');
  return { uid: claims.uid, claims, user, golfer, caddie, club, roles };
}

/**
 * Require a valid Firebase ID token (`Authorization: Bearer <token>`), load or
 * create the caller's users row with its profiles, and set `req.auth`.
 * Missing, malformed, invalid or expired tokens are a 401.
 *
 *   router.use(authenticate(deps));
 *   router.post('/bookings', requireGolfer, handler);
 */
export function authenticate({ verifier, db }: AuthDeps): RequestHandler {
  return async (req, _res, next) => {
    const claims = await verifier.verifyIdToken(bearerToken(req));
    const row = await loadOrCreateUser(db, claims);
    req.auth = toAuthContext(claims, row);
    req.log = req.log.child({ uid: claims.uid, userId: row.id });
    next();
  };
}

/**
 * Anything carrying `auth`: any Request, whatever its params/body/query types
 * (e.g. a query typed by validate()).
 */
type WithAuth = Pick<Request, 'auth'>;

/** req.auth, or a 401 if authenticate() didn't run for this route. */
export function authOf(req: WithAuth): AuthContext {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

const roleNames: Record<Role, string> = {
  golfer: 'a golfer profile',
  caddie: 'a caddie profile',
  club: 'a club login',
  operator: 'a Condor operator',
};

/** 401 without auth; 403 unless the caller holds at least one of `roles`. */
export function requireRole(...roles: [Role, ...Role[]]): RequestHandler {
  return (req, _res, next) => {
    const auth = authOf(req);
    if (!roles.some((r) => auth.roles.has(r))) {
      const needed = roles.map((r) => roleNames[r]).join(' or ');
      throw new ForbiddenError(`Requires ${needed}`, { details: { requiredRoles: roles } });
    }
    next();
  };
}

export const requireGolfer = requireRole('golfer');
export const requireCaddie = requireRole('caddie');
export const requireClub = requireRole('club');
/** Firebase custom claim `role: 'operator'` (set with the Admin SDK, e.g. BE-9). */
export const requireOperator = requireRole('operator');

/**
 * In a handler behind the matching guard: the caller's profile, non-null.
 * Throws 403 if it is missing, so it also works as an inline check.
 *
 *   const golfer = profileOf(req, 'golfer');
 */
export function profileOf(req: WithAuth, role: 'golfer'): Golfer;
export function profileOf(req: WithAuth, role: 'caddie'): Caddie;
export function profileOf(req: WithAuth, role: 'club'): Club;
export function profileOf(req: WithAuth, role: 'golfer' | 'caddie' | 'club') {
  const profile = authOf(req)[role];
  if (!profile)
    throw new ForbiddenError(`Requires ${roleNames[role]}`, { details: { requiredRoles: [role] } });
  return profile;
}
