import type { RequestHandler } from 'express';
import type { TokenPayload } from 'google-auth-library';
import { InvalidOidcTokenError, type GoogleOidcVerifier } from '../auth/google-oidc.js';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';

/** Who called a job endpoint; set on `req.job` by authenticateJobCaller(). */
export interface JobCaller {
  /** The service account email in the verified token (the invoker SA). */
  email: string;
  claims: TokenPayload;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by authenticateJobCaller(); undefined elsewhere. */
    job?: JobCaller;
  }
}

export interface JobAuthOptions {
  /** Checks signature, issuer, expiry and audience. */
  verifier: GoogleOidcVerifier;
  /** The only identity allowed: the Cloud Tasks / Cloud Scheduler invoker service account. */
  invokerEmail: string;
}

const BEARER = /^Bearer +([^\s]+)$/i;

/**
 * Accept a request only with a Google-signed OIDC token
 * (`Authorization: Bearer <token>`) for our audience, minted for the invoker
 * service account. Cloud Tasks and Cloud Scheduler attach such a token when the
 * queue / job is configured with `oidc_token` (infra/envs/dev/jobs.tf).
 *
 * The Cloud Run service is public, so this check is the only thing between the
 * internet and the job endpoints. Missing or invalid token: 401. A valid
 * Google token for any other identity: 403.
 */
export function authenticateJobCaller({ verifier, invokerEmail }: JobAuthOptions): RequestHandler {
  const expected = invokerEmail.toLowerCase();

  return async (req, _res, next) => {
    const header = req.get('authorization');
    if (!header) {
      throw new UnauthorizedError('Missing Authorization header', { code: 'token_missing' });
    }
    const match = BEARER.exec(header.trim());
    if (!match) {
      throw new UnauthorizedError('Authorization header must be "Bearer <OIDC token>"', {
        code: 'token_invalid',
      });
    }

    let claims: TokenPayload;
    try {
      claims = await verifier.verify(match[1]!);
    } catch (err) {
      if (err instanceof InvalidOidcTokenError) {
        req.log.warn({ reason: err.reason }, 'job call rejected: invalid OIDC token');
        throw new UnauthorizedError('OIDC token is invalid', { code: 'token_invalid' });
      }
      throw err;
    }

    const email = claims.email?.toLowerCase();
    if (!email || claims.email_verified !== true || email !== expected) {
      req.log.warn({ email: claims.email, sub: claims.sub }, 'job call rejected: wrong identity');
      throw new ForbiddenError('Caller is not the job invoker', { code: 'wrong_invoker' });
    }

    req.job = { email, claims };
    req.log = req.log.child({ jobCaller: email });
    next();
  };
}
