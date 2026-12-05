import { describe, expect, it } from 'vitest';
import { createFirebaseVerifier, toUnauthorized } from '../src/auth/verifier.js';
import { UnauthorizedError } from '../src/http/errors.js';

describe('toUnauthorized', () => {
  it('maps an expired token to 401 token_expired', () => {
    const err = toUnauthorized({ code: 'auth/id-token-expired' });
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err?.status).toBe(401);
    expect(err?.code).toBe('token_expired');
  });

  it.each([
    'auth/argument-error',
    'auth/invalid-argument',
    'auth/invalid-id-token',
    'auth/id-token-revoked',
    'auth/user-disabled',
  ])('maps %s to 401 token_invalid', (code) => {
    expect(toUnauthorized({ code })?.code).toBe('token_invalid');
  });

  it.each([{ code: 'app/network-error' }, { code: 'auth/internal-error' }, new Error('x'), null])(
    'leaves server-side failures alone (%o)',
    (err) => {
      expect(toUnauthorized(err)).toBeUndefined();
    },
  );
});

describe('createFirebaseVerifier', () => {
  // A malformed token fails while decoding, before any network call or credentials.
  it('rejects a malformed token with 401, offline', async () => {
    const verifier = createFirebaseVerifier({ projectId: 'demo-condor-unit' });
    const err = await verifier.verifyIdToken('not-a-jwt').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).code).toBe('token_invalid');
  });

  it('can be created twice for the same project', () => {
    expect(() => {
      createFirebaseVerifier({ projectId: 'demo-condor-unit' });
      createFirebaseVerifier({ projectId: 'demo-condor-unit' });
    }).not.toThrow();
  });
});
