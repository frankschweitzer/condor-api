import { describe, expect, it } from 'vitest';
import { LOCAL_DATABASE_URL, loadEnv } from '../src/config/env.js';

// Outside NODE_ENV=test a Firebase project is required.
const base = { FIREBASE_PROJECT_ID: 'demo-condor' };

describe('loadEnv', () => {
  it('applies defaults', () => {
    expect(loadEnv(base)).toEqual({
      NODE_ENV: 'development',
      PORT: 8080,
      LOG_LEVEL: 'info',
      DATABASE_URL: LOCAL_DATABASE_URL,
      FIREBASE_PROJECT_ID: 'demo-condor',
    });
  });

  it('coerces PORT from a string', () => {
    expect(loadEnv({ ...base, PORT: '3000' }).PORT).toBe(3000);
  });

  it('fails fast on invalid values', () => {
    const run = () => loadEnv({ PORT: 'abc', NODE_ENV: 'staging' });
    expect(run).toThrow(/Invalid environment configuration/);
    expect(run).toThrow(/at PORT/);
    expect(run).toThrow(/at NODE_ENV/);
  });

  it('accepts a postgres DATABASE_URL', () => {
    const url = 'postgresql://u:p@db.internal:5432/condor';
    expect(loadEnv({ ...base, DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => loadEnv({ ...base, DATABASE_URL: 'mysql://u:p@localhost/x' })).toThrow(
      /at DATABASE_URL/,
    );
  });

  it('requires DATABASE_URL in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/DATABASE_URL is required/);
  });

  it('requires FIREBASE_PROJECT_ID outside test', () => {
    expect(() => loadEnv({})).toThrow(/FIREBASE_PROJECT_ID is required/);
    expect(() =>
      loadEnv({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@db/condor' }),
    ).toThrow(/FIREBASE_PROJECT_ID is required/);
  });

  it('does not require FIREBASE_PROJECT_ID under NODE_ENV=test', () => {
    expect(loadEnv({ NODE_ENV: 'test' }).FIREBASE_PROJECT_ID).toBeUndefined();
  });

  it('accepts the job (INFRA-7) settings together', () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      JOBS_OIDC_AUDIENCE: 'https://condor-api-1.us-central1.run.app',
      JOBS_INVOKER_EMAIL: 'condor-jobs-invoker@p.iam.gserviceaccount.com',
      JOBS_QUEUE: 'projects/p/locations/us-central1/queues/booking-jobs',
    });
    expect(env.JOBS_OIDC_AUDIENCE).toBe('https://condor-api-1.us-central1.run.app');
    expect(env.JOBS_QUEUE).toBe('projects/p/locations/us-central1/queues/booking-jobs');
  });

  it('requires JOBS_OIDC_AUDIENCE and JOBS_INVOKER_EMAIL together', () => {
    expect(() =>
      loadEnv({ NODE_ENV: 'test', JOBS_OIDC_AUDIENCE: 'https://condor-api-1.us-central1.run.app' }),
    ).toThrow(/together, or neither/);
    expect(() =>
      loadEnv({ NODE_ENV: 'test', JOBS_INVOKER_EMAIL: 'x@p.iam.gserviceaccount.com' }),
    ).toThrow(/together, or neither/);
  });

  it('rejects a short JOBS_QUEUE', () => {
    expect(() => loadEnv({ NODE_ENV: 'test', JOBS_QUEUE: 'booking-jobs' })).toThrow(/JOBS_QUEUE/);
  });

  it('rejects a malformed FIREBASE_PROJECT_ID', () => {
    expect(() => loadEnv({ FIREBASE_PROJECT_ID: 'Not A Project' })).toThrow(
      /at FIREBASE_PROJECT_ID/,
    );
  });

  it('accepts the Auth emulator host locally', () => {
    const env = loadEnv({ ...base, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' });
    expect(env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
    expect(() =>
      loadEnv({ ...base, FIREBASE_AUTH_EMULATOR_HOST: 'http://127.0.0.1:9099' }),
    ).toThrow(/at FIREBASE_AUTH_EMULATOR_HOST/);
  });

  it('refuses the Auth emulator in production', () => {
    const run = () =>
      loadEnv({
        ...base,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://u:p@db/condor',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      });
    expect(run).toThrow(/must not be set in production/);
  });

  it('lets DB-only tools skip FIREBASE_PROJECT_ID', () => {
    expect(loadEnv({}, { requireFirebase: false }).DATABASE_URL).toBe(LOCAL_DATABASE_URL);
  });
});
