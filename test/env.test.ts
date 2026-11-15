import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';

describe('loadEnv', () => {
  it('applies defaults', () => {
    expect(loadEnv({})).toEqual({ NODE_ENV: 'development', PORT: 8080, LOG_LEVEL: 'info' });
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
});
