import { OAuth2Client, type TokenPayload } from 'google-auth-library';

/** Google's public signing keys: key id => PEM certificate (or JWK-derived PEM). */
export type GoogleCerts = Record<string, string>;

/** Issuers of Google-signed ID tokens (service-account OIDC tokens use the https form). */
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/**
 * Thrown when a token fails verification (bad signature, expired, wrong issuer
 * or audience, malformed). Its message never contains the token.
 */
export class InvalidOidcTokenError extends Error {
  constructor(readonly reason: string) {
    super(`OIDC token rejected: ${reason}`);
    this.name = 'InvalidOidcTokenError';
  }
}

/**
 * Verifies a Google-signed OIDC ID token: signature against Google's public
 * keys, `iss`, `exp`/`iat` and `aud`. Resolves with the claims, rejects with
 * InvalidOidcTokenError for a bad token. Any other rejection (e.g. Google's
 * keys can't be fetched) is a server fault.
 */
export interface GoogleOidcVerifier {
  verify(idToken: string): Promise<TokenPayload>;
}

export interface GoogleOidcVerifierOptions {
  /** The `aud` the token must carry (Condor uses the service's run.app URL). */
  audience: string;
  /** Where the signing keys come from. Default: Google's certs endpoint (cached by the client). Tests inject their own. */
  certs?: () => Promise<GoogleCerts>;
}

// google-auth-library error messages often embed the whole JWT; map them to a
// short reason so nothing token-shaped reaches logs or responses.
function reasonOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/too far in future/i.test(message)) return 'lifetime too long';
  if (/too late/i.test(message)) return 'expired';
  if (/too early/i.test(message)) return 'not yet valid';
  if (/audience|recipient/i.test(message)) return 'wrong audience';
  if (/issuer/i.test(message)) return 'wrong issuer';
  if (/signature|no pem/i.test(message)) return 'bad signature';
  return 'malformed';
}

export function createGoogleOidcVerifier({
  audience,
  certs,
}: GoogleOidcVerifierOptions): GoogleOidcVerifier {
  const client = new OAuth2Client();
  const loadCerts = certs ?? (async () => (await client.getFederatedSignonCertsAsync()).certs);

  return {
    async verify(idToken) {
      // Fetching keys can fail for reasons that aren't the caller's: let it be a 500.
      const keys = await loadCerts();
      let payload: TokenPayload | undefined;
      try {
        const ticket = await client.verifySignedJwtWithCertsAsync(
          idToken,
          keys,
          audience,
          GOOGLE_ISSUERS,
        );
        payload = ticket.getPayload();
      } catch (err) {
        throw new InvalidOidcTokenError(reasonOf(err));
      }
      if (!payload) throw new InvalidOidcTokenError('malformed');
      return payload;
    },
  };
}
