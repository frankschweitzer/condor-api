import { describe, expect, it } from 'vitest';
import {
  assertSeedTarget,
  ceilToMinutes,
  DEV_API_URL,
  ensurePassword,
  generatePassword,
  localTimeOn,
  parseSeedState,
  SEED_CADDIES,
  SEED_GOLFERS,
  teeTimeCandidates,
} from '../src/scripts/seed-dev-lib.js';
import { createCaddieInput, operatorUpdateCaddieInput } from '../src/services/caddies.js';

describe('assertSeedTarget (dev-only guard)', () => {
  it.each([
    [DEV_API_URL, DEV_API_URL],
    [`${DEV_API_URL}/`, DEV_API_URL],
    ['http://localhost:8080', 'http://localhost:8080'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
    ['http://[::1]:8080', 'http://[::1]:8080'],
    ['http://api.localhost:3000/api', 'http://api.localhost:3000/api'],
  ])('allows %s', (raw, expected) => {
    expect(assertSeedTarget(raw)).toBe(expected);
  });

  it.each([
    'https://condor-api-prod-uc.a.run.app',
    'https://condor-dev-0fa3.web.app/api',
    'http://condor-api-hpgw2rr6aq-uc.a.run.app', // dev host, but not https
    'https://condor-api-hpgw2rr6aq-uc.a.run.app.evil.com',
    'https://localhost.evil.com',
    'ftp://localhost',
  ])('refuses %s', (raw) => {
    expect(() => assertSeedTarget(raw)).toThrow(/Refusing to seed/);
  });

  it('refuses non-URLs and URLs with credentials or a query', () => {
    expect(() => assertSeedTarget('not a url')).toThrow(/not a URL/);
    expect(() => assertSeedTarget('http://u:p@localhost:8080')).toThrow(/credentials/);
    expect(() => assertSeedTarget('http://localhost:8080?x=1')).toThrow(/query/);
  });
});

describe('seed people', () => {
  it('uses fixed example.com addresses, unique per user', () => {
    const emails = [...SEED_CADDIES, ...SEED_GOLFERS].map((p) => p.email);
    expect(new Set(emails).size).toBe(emails.length);
    for (const e of emails) expect(e).toMatch(/^seed-(caddie|golfer)-\d@example\.com$/);
  });

  it('leaves at least one of each pending, so both states show', () => {
    expect(SEED_CADDIES.some((c) => !c.approve)).toBe(true);
    expect(SEED_GOLFERS.some((g) => !g.approve)).toBe(true);
    expect(SEED_CADDIES.filter((c) => c.approve).length).toBeGreaterThanOrEqual(2);
  });

  it('gives every caddie a valid birth date, handicap and trained-at (BE-27)', () => {
    for (const c of SEED_CADDIES) {
      const { name, bio, yearsExperience, birthDate, handicap, trainedAt } = c;
      expect(
        createCaddieInput.safeParse({ name, bio, yearsExperience, birthDate, handicap }).success,
        c.key,
      ).toBe(true);
      expect(operatorUpdateCaddieInput.safeParse({ trainedAt }).success, c.key).toBe(true);
    }
  });
});

describe('seed state file', () => {
  it('treats a missing or empty file as empty state', () => {
    expect(parseSeedState(undefined)).toEqual({ passwords: {} });
    expect(parseSeedState('  ')).toEqual({ passwords: {} });
  });

  it('round-trips passwords and the club id', () => {
    const state = { passwords: { 'a@example.com': 'x' }, clubId: 'c' };
    expect(parseSeedState(JSON.stringify(state))).toEqual(state);
  });

  it('rejects malformed files', () => {
    expect(() => parseSeedState('[]')).toThrow(/JSON object/);
    expect(() => parseSeedState('{"passwords": 1}')).toThrow(/must be an object/);
    expect(() => parseSeedState('{"passwords": {"a": 1}}')).toThrow(/strings/);
  });

  it('generates a password once and reuses it', () => {
    const state = parseSeedState(undefined);
    const first = ensurePassword(state, 'a@example.com', () => 'generated');
    expect(first).toEqual({ password: 'generated', changed: true });
    const again = ensurePassword(state, 'a@example.com', () => 'other');
    expect(again).toEqual({ password: 'generated', changed: false });
  });

  it('generates long random passwords', () => {
    const a = generatePassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(generatePassword()).not.toBe(a);
  });
});

describe('times', () => {
  it('ceilToMinutes rounds up to the next mark', () => {
    expect(ceilToMinutes(new Date('2026-12-06T10:01:30Z'), 5).toISOString()).toBe(
      '2026-12-06T10:05:00.000Z',
    );
    expect(ceilToMinutes(new Date('2026-12-06T10:05:00Z'), 5).toISOString()).toBe(
      '2026-12-06T10:05:00.000Z',
    );
  });

  it('localTimeOn reads the day in the club timezone and crosses months', () => {
    // 03:00 UTC on Dec 31 is still Dec 30 in Los Angeles.
    const now = new Date('2026-12-31T03:00:00Z');
    expect(localTimeOn(now, 'America/Los_Angeles', 0, 7, 0).toISOString()).toBe(
      '2026-12-30T15:00:00.000Z',
    );
    expect(localTimeOn(now, 'America/Los_Angeles', 2, 7, 30).toISOString()).toBe(
      '2027-01-01T15:30:00.000Z',
    );
  });

  it('teeTimeCandidates starts tomorrow and ends the round inside the daily window', () => {
    const now = new Date('2026-12-06T18:00:00Z'); // 10:00 in Los Angeles
    const times = teeTimeCandidates(now, 'America/Los_Angeles', 270, 2);
    // 07:00 → 16:30 latest start (16:30 + 4h30 = 21:00): 20 half-hour slots a day.
    expect(times).toHaveLength(40);
    expect(times[0]!.toISOString()).toBe('2026-12-07T15:00:00.000Z');
    expect(times[19]!.toISOString()).toBe('2026-12-08T00:30:00.000Z');
    expect(times[20]!.toISOString()).toBe('2026-12-08T15:00:00.000Z');
  });
});
