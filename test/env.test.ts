import { describe, expect, it } from 'vitest';
import { LOCAL_DATABASE_URL, loadEnv } from '../src/config/env.js';

describe('loadEnv', () => {
  it('applies defaults', () => {
    expect(loadEnv({})).toEqual({
      NODE_ENV: 'development',
      PORT: 8080,
      LOG_LEVEL: 'info',
      DATABASE_URL: LOCAL_DATABASE_URL,
    });
  });

  it('coerces PORT from a string', () => {
    expect(loadEnv({ PORT: '3000' }).PORT).toBe(3000);
  });

  it('fails fast on invalid values', () => {
    const run = () => loadEnv({ PORT: 'abc', NODE_ENV: 'staging' });
    expect(run).toThrow(/Invalid environment configuration/);
    expect(run).toThrow(/at PORT/);
    expect(run).toThrow(/at NODE_ENV/);
  });

  it('accepts a postgres DATABASE_URL', () => {
    const url = 'postgresql://u:p@db.internal:5432/condor';
    expect(loadEnv({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => loadEnv({ DATABASE_URL: 'mysql://u:p@localhost/x' })).toThrow(/at DATABASE_URL/);
  });

  it('requires DATABASE_URL in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL is required/);
  });
});
