import { createSign, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createGoogleOidcVerifier } from '../src/auth/google-oidc.js';
import type { Db } from '../src/db/client.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';

// Real RS256 tokens signed with a throwaway key that the verifier is told is
// one of Google's, so signature, issuer, expiry and audience checks all run
// for real (only fetching Google's keys is replaced).
const AUDIENCE = 'https://condor-api-123.us-central1.run.app';
const INVOKER = 'condor-jobs-invoker@condor-dev-0fa3.iam.gserviceaccount.com';
const KID = 'test-key-1';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certs = { [KID]: publicKey.export({ type: 'spki', format: 'pem' }).toString() };

const b64url = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

function sign(claims: Record<string, unknown>, { key = privateKey, kid = KID } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: 'RS256', typ: 'JWT', kid });
  const payload = b64url({
    iss: 'https://accounts.google.com',
    aud: AUDIENCE,
    sub: '111111111111111111111',
    email: INVOKER,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  });
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(key).toString('base64url')}`;
}

let certFetches = 0;
const app = createApp({
  jobs: {
    verifier: createGoogleOidcVerifier({
      audience: AUDIENCE,
      certs: async () => {
        certFetches++;
        return certs;
      },
    }),
    invokerEmail: INVOKER,
  },
});

const sweep = (token?: string) => {
  const req = request(app).post('/internal/jobs/sweep');
  return token === undefined ? req : req.set('Authorization', `Bearer ${token}`);
};

describe('POST /internal/jobs/sweep: authenticated', () => {
  it('accepts a valid OIDC token from the invoker SA (204)', async () => {
    const res = await sweep(sign({}));
    expect(res.status).toBe(204);
    expect(certFetches).toBeGreaterThan(0);
  });

  it('accepts the non-https issuer form and a differently-cased email', async () => {
    const res = await sweep(sign({ iss: 'accounts.google.com', email: INVOKER.toUpperCase() }));
    expect(res.status).toBe(204);
  });

  it('accepts Cloud Tasks headers', async () => {
    const res = await sweep(sign({}))
      .set('X-CloudTasks-QueueName', 'booking-jobs')
      .set('X-CloudTasks-TaskName', 'test-1');
    expect(res.status).toBe(204);
  });
});

describe('POST /internal/jobs/sweep: rejected', () => {
  it('401 without an Authorization header', async () => {
    const res = await sweep();
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_missing');
  });

  it('401 for a non-Bearer header', async () => {
    const res = await request(app).post('/internal/jobs/sweep').set('Authorization', 'Basic abc');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_invalid');
  });

  it('401 for the wrong audience', async () => {
    const res = await sweep(sign({ aud: 'https://evil.example.com' }));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_invalid');
  });

  it('403 for a valid Google token of another service account', async () => {
    const res = await sweep(
      sign({ email: 'someone-else@condor-dev-0fa3.iam.gserviceaccount.com' }),
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('wrong_invoker');
  });

  it('403 when the email is not verified', async () => {
    const res = await sweep(sign({ email_verified: false }));
    expect(res.status).toBe(403);
  });

  it('403 for a token with no email (e.g. a user token without the email scope)', async () => {
    const res = await sweep(sign({ email: undefined }));
    expect(res.status).toBe(403);
  });

  it('401 for a token signed by another key', async () => {
    const res = await sweep(sign({}, { key: otherKey }));
    expect(res.status).toBe(401);
  });

  it('401 for an unknown key id', async () => {
    const res = await sweep(sign({}, { kid: 'nope' }));
    expect(res.status).toBe(401);
  });

  it('401 for the wrong issuer', async () => {
    const res = await sweep(sign({ iss: 'https://securetoken.google.com/condor-dev-0fa3' }));
    expect(res.status).toBe(401);
  });

  it('401 for an expired token', async () => {
    const past = Math.floor(Date.now() / 1000) - 7200;
    const res = await sweep(sign({ iat: past, exp: past + 600 }));
    expect(res.status).toBe(401);
  });

  it('401 for garbage', async () => {
    const res = await sweep('not.a.jwt');
    expect(res.status).toBe(401);
  });

  it('never echoes the token in the response', async () => {
    const token = sign({ aud: 'https://evil.example.com' });
    const res = await sweep(token);
    expect(JSON.stringify(res.body)).not.toContain(token.split('.')[1]);
  });
});

describe('/internal/jobs routing', () => {
  it('404 for an unknown job path with a valid token (no fall-through)', async () => {
    const res = await request(app)
      .post('/internal/jobs/nope')
      .set('Authorization', `Bearer ${sign({})}`);
    expect(res.status).toBe(404);
  });

  it('authenticates before revealing whether a job path exists', async () => {
    const res = await request(app).post('/internal/jobs/nope');
    expect(res.status).toBe(401);
  });

  it('GET /internal/jobs/sweep is not a route', async () => {
    const res = await request(app)
      .get('/internal/jobs/sweep')
      .set('Authorization', `Bearer ${sign({})}`);
    expect(res.status).toBe(404);
  });

  it('a 500, not a 401, when Google keys cannot be fetched', async () => {
    const broken = createApp({
      jobs: {
        verifier: createGoogleOidcVerifier({
          audience: AUDIENCE,
          certs: async () => {
            throw new Error('network down');
          },
        }),
        invokerEmail: INVOKER,
      },
    });
    const res = await request(broken)
      .post('/internal/jobs/sweep')
      .set('Authorization', `Bearer ${sign({})}`);
    expect(res.status).toBe(500);
  });

  it('without jobs config the routes are not served', async () => {
    const res = await request(createApp()).post('/internal/jobs/sweep');
    expect(res.status).toBe(404);
  });
});

describe('existing /internal operator routes', () => {
  // Firebase auth rejects these before touching the database.
  const both = createApp({
    api: { db: {} as Db, verifier: fakeVerifier({}), admin: fakeAuthAdmin().admin },
    jobs: {
      verifier: createGoogleOidcVerifier({ audience: AUDIENCE, certs: async () => certs }),
      invokerEmail: INVOKER,
    },
  });

  it('still require a Firebase token', async () => {
    const res = await request(both).post('/internal/clubs').send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_missing');
  });

  it('do not accept the invoker OIDC token', async () => {
    const res = await request(both)
      .post('/internal/clubs')
      .set('Authorization', `Bearer ${sign({})}`)
      .send({});
    expect(res.status).toBe(401);
  });

  it('job routes still work alongside them', async () => {
    // The fake db can't run the sweep's steps (500), but the call got past
    // the OIDC check to the handler; expire-booking validates before any query.
    const sweep = await request(both)
      .post('/internal/jobs/sweep')
      .set('Authorization', `Bearer ${sign({})}`);
    expect(sweep.status).toBe(500);
    const expire = await request(both)
      .post('/internal/jobs/expire-booking')
      .set('Authorization', `Bearer ${sign({})}`)
      .send({});
    expect(expire.status).toBe(400);
    const noToken = await request(both).post('/internal/jobs/expire-booking').send({});
    expect(noToken.status).toBe(401);
  });
});
