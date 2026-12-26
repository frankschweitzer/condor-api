import { describe, expect, it } from 'vitest';
import {
  assertSeedTarget,
  checkInTeeTime,
  DEV_API_URL,
  ensurePassword,
  generatePassword,
  localTimeOn,
  parseSeedState,
  SEED_CADDIES,
  SEED_GOLFERS,
  teeTimeCandidates,
} from '../src/scripts/seed-dev-lib.js';
import { isOfferedTeeTime } from '../src/services/tee-times.js';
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

  const club = {
    timezone: 'America/Los_Angeles',
    defaultRoundMinutes: 270,
    firstTeeMinutes: 480,
    lastTeeMinutes: 960,
    teeIntervalMinutes: 10,
  };
  const iso = (d: Date | undefined) => d?.toISOString();

  it('teeTimeCandidates: club tee times from tomorrow, half an hour apart', () => {
    const now = new Date('2026-12-06T18:00:00Z'); // 10:00 in Los Angeles
    const times = teeTimeCandidates(now, club, 2);
    // 08:00 → 16:00: 17 half-hour slots a day.
    expect(times).toHaveLength(34);
    expect(iso(times[0])).toBe('2026-12-07T16:00:00.000Z');
    expect(iso(times[16])).toBe('2026-12-08T00:00:00.000Z');
    expect(iso(times[17])).toBe('2026-12-08T16:00:00.000Z');
  });

  it('teeTimeCandidates stay on odd slots and inside the daily window', () => {
    const now = new Date('2026-12-06T18:00:00Z');
    const odd = {
      ...club,
      firstTeeMinutes: 305, // 05:05, before the 05:30 window
      lastTeeMinutes: 1439,
      teeIntervalMinutes: 7,
    };
    const times = teeTimeCandidates(now, odd, 1);
    expect(times.every((t) => isOfferedTeeTime(t, odd))).toBe(true);
    expect(iso(times[0])).toBe('2026-12-07T13:33:00.000Z'); // 05:33 = 305 + 4 * 7
    // The round (4h30) ends by 21:00.
    expect(times.at(-1)! <= new Date('2026-12-08T00:30:00Z')).toBe(true);
  });

  it('checkInTeeTime picks the slot nearest 45 minutes out', () => {
    // 10:02 local → 10:47 → 10:50.
    expect(iso(checkInTeeTime(new Date('2026-12-06T18:02:00Z'), club))).toBe(
      '2026-12-06T18:50:00.000Z',
    );
    // Hourly tee times, 10:35 local: 11:00 is the only one in reach.
    const hourly = { ...club, teeIntervalMinutes: 60 };
    expect(iso(checkInTeeTime(new Date('2026-12-06T18:35:00Z'), hourly))).toBe(
      '2026-12-06T19:00:00.000Z',
    );
  });

  it('checkInTeeTime is undefined when no slot fits', () => {
    // 20:00 local, after the last tee; 15:58, too close to it; 10:00 with hourly slots.
    expect(checkInTeeTime(new Date('2026-12-07T04:00:00Z'), club)).toBeUndefined();
    expect(checkInTeeTime(new Date('2026-12-06T23:58:00Z'), club)).toBeUndefined();
    const hourly = { ...club, teeIntervalMinutes: 60 };
    expect(checkInTeeTime(new Date('2026-12-06T18:00:00Z'), hourly)).toBeUndefined();
  });

  it('checkInTeeTime looks past midnight', () => {
    const allDay = { ...club, firstTeeMinutes: 0, lastTeeMinutes: 1439 };
    // 23:40 local → 00:20 or 00:30 the next day (both 5 minutes off): the earlier.
    expect(iso(checkInTeeTime(new Date('2026-12-07T07:40:00Z'), allDay))).toBe(
      '2026-12-07T08:20:00.000Z',
    );
  });
});
