// Pure helpers for `npm run seed:dev` (src/scripts/seed-dev.ts): the dev-only
// guard, the seed users, the local secrets file and tee-time arithmetic. No
// network or filesystem here, so test/seed-dev.test.ts can cover all of it.
import { randomBytes } from 'node:crypto';
import { fromLocalParts, toLocalParts } from '../services/recurrence.js';
import { isOfferedTeeTime, teeSlotMinutes, type TeeTimeRules } from '../services/tee-times.js';

// ---- Target guard ----

/** The deployed dev service (Cloud Run, condor-dev-0fa3, us-central1). */
export const DEV_API_HOST = 'condor-api-hpgw2rr6aq-uc.a.run.app';
export const DEV_API_URL = `https://${DEV_API_HOST}`;
/** The dev Firebase project; the API key must belong to it. */
export const DEV_FIREBASE_PROJECT = 'condor-dev-0fa3';
/** Firebase Hosting serves the web app's public client config here (apiKey included). */
export const DEV_FIREBASE_INIT_URL = `https://${DEV_FIREBASE_PROJECT}.web.app/__/firebase/init.json`;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The API base URL the seed may write to: the dev Cloud Run host over https,
 * or a local server. Anything else (prod, staging, a typo) throws, so the
 * script can never fill a real environment with fake people.
 * Returns the URL without a trailing slash.
 */
export function assertSeedTarget(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--base-url is not a URL: ${raw}`);
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  const dev = url.hostname === DEV_API_HOST && url.protocol === 'https:';
  if (!dev && !(local && (url.protocol === 'http:' || url.protocol === 'https:'))) {
    throw new Error(
      `Refusing to seed ${url.origin}: only ${DEV_API_URL} or a localhost URL is allowed`,
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('--base-url must not carry credentials, a query or a fragment');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

// ---- Seed people ----

export interface SeedCaddie {
  key: string;
  email: string;
  name: string;
  bio: string;
  yearsExperience: number;
  suggestedRateCents: number;
  /** What the club does with the application when the seed signs in as the club. */
  approve: boolean;
  /** Club-defined level set on approval (only when the caddie has none yet). */
  level: string | null;
  /** YYYY-MM-DD. Golfers see only the age computed from it. */
  birthDate: string;
  handicap: number;
  /** Set through the operator-only PATCH /internal/caddies/{id}, with operator credentials. */
  trainedAt: string;
}

export interface SeedGolfer {
  key: string;
  email: string;
  name: string;
  zipcode: string;
  handicap: number;
  memberNumber: string;
  approve: boolean;
}

const seedEmail = (role: 'caddie' | 'golfer', n: number) => `seed-${role}-${n}@example.com`;

/** Three get approved, one stays pending so Roster shows both states. */
export const SEED_CADDIES: readonly SeedCaddie[] = [
  {
    key: 'caddie-1',
    email: seedEmail('caddie', 1),
    name: 'Marcus Bell',
    bio: 'Looped the back nine here for eight summers. Reads greens fast and keeps the pace up.',
    yearsExperience: 8,
    suggestedRateCents: 9000,
    approve: true,
    level: 'A',
    birthDate: '1991-06-14',
    handicap: 4.2,
    trainedAt: 'Pebble Creek Golf Club',
  },
  {
    key: 'caddie-2',
    email: seedEmail('caddie', 2),
    name: 'Priya Natarajan',
    bio: 'Former college golfer. Happy to talk strategy or stay quiet, whichever you prefer.',
    yearsExperience: 4,
    suggestedRateCents: 8000,
    approve: true,
    level: 'B',
    birthDate: '1999-03-02',
    handicap: 1.8,
    trainedAt: 'Stanford Golf Course',
  },
  {
    key: 'caddie-3',
    email: seedEmail('caddie', 3),
    name: 'Danny Okafor',
    bio: 'Weekend regular, strong on yardages and finding balls in the fescue.',
    yearsExperience: 2,
    suggestedRateCents: 7000,
    approve: true,
    level: null,
    birthDate: '2005-09-21',
    handicap: 12.5,
    trainedAt: 'Brookside Municipal',
  },
  {
    key: 'caddie-4',
    email: seedEmail('caddie', 4),
    name: 'Lena Fischer',
    bio: 'New to the club this season, five years at a links course before that.',
    yearsExperience: 5,
    suggestedRateCents: 8500,
    approve: false,
    level: null,
    birthDate: '1995-11-30',
    handicap: -1.3,
    trainedAt: 'Kiawah Island Ocean Course',
  },
];

/** Three get approved, one stays pending so Members shows both states. */
export const SEED_GOLFERS: readonly SeedGolfer[] = [
  {
    key: 'golfer-1',
    email: seedEmail('golfer', 1),
    name: 'Tom Alvarez',
    zipcode: '94123',
    handicap: 7.4,
    memberNumber: 'SEED-101',
    approve: true,
  },
  {
    key: 'golfer-2',
    email: seedEmail('golfer', 2),
    name: 'Grace Whitfield',
    zipcode: '94110',
    handicap: 14.2,
    memberNumber: 'SEED-102',
    approve: true,
  },
  {
    key: 'golfer-3',
    email: seedEmail('golfer', 3),
    name: 'Sam Kowalski',
    zipcode: '94611',
    handicap: 21,
    memberNumber: 'SEED-103',
    approve: true,
  },
  {
    key: 'golfer-4',
    email: seedEmail('golfer', 4),
    name: 'Ava Brennan',
    zipcode: '94025',
    handicap: 3.1,
    memberNumber: 'SEED-104',
    approve: false,
  },
];

// ---- Local secrets file ----

/** Contents of the gitignored .seed-dev.local.json. */
export interface SeedState {
  /** email → password for each seed user; generated once, reused on reruns. */
  passwords: Record<string, string>;
  /** The club last seeded, so a rerun without club credentials knows where. */
  clubId?: string;
}

/** Parse the state file's text; a missing file is an empty state. */
export function parseSeedState(text: string | undefined): SeedState {
  if (text === undefined || text.trim() === '') return { passwords: {} };
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Seed state file is not a JSON object');
  }
  const { passwords, clubId } = raw as Record<string, unknown>;
  const out: SeedState = { passwords: {} };
  if (passwords !== undefined) {
    if (typeof passwords !== 'object' || passwords === null || Array.isArray(passwords)) {
      throw new Error('Seed state file: "passwords" must be an object');
    }
    for (const [email, pw] of Object.entries(passwords)) {
      if (typeof pw !== 'string') throw new Error('Seed state file: passwords must be strings');
      out.passwords[email] = pw;
    }
  }
  if (typeof clubId === 'string') out.clubId = clubId;
  return out;
}

/** A random password Firebase accepts (24 url-safe chars). */
export const generatePassword = (): string => randomBytes(18).toString('base64url');

/**
 * The password for `email`, generating and recording one when it has none.
 * Returns whether the state changed (so the caller knows to save it).
 */
export function ensurePassword(
  state: SeedState,
  email: string,
  generate: () => string = generatePassword,
): { password: string; changed: boolean } {
  const existing = state.passwords[email];
  if (existing) return { password: existing, changed: false };
  const password = generate();
  state.passwords[email] = password;
  return { password, changed: true };
}

// ---- Times ----

const MINUTE_MS = 60_000;

export const addMinutes = (at: Date, minutes: number): Date =>
  new Date(at.getTime() + minutes * MINUTE_MS);

/** The instant of `hh:mm` club-local time, `dayOffset` club-local days after `now`'s day. */
export function localTimeOn(
  now: Date,
  timeZone: string,
  dayOffset: number,
  hour: number,
  minute: number,
): Date {
  const today = toLocalParts(now, timeZone);
  // Date.UTC normalises day overflow (Jan 32 → Feb 1), then we read the date back.
  const d = new Date(Date.UTC(today.year, today.month - 1, today.day + dayOffset));
  return fromLocalParts(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour,
      minute,
      second: 0,
    },
    timeZone,
  );
}

/** The daily availability window every approved seed caddie publishes (club-local). */
export const DAILY_WINDOW = { start: { hour: 5, minute: 30 }, end: { hour: 21, minute: 0 } };

/** What the seed needs to know about a club to pick tee times it offers. */
export type SeedClub = TeeTimeRules & { timezone: string; defaultRoundMinutes: number };

/** The club's tee times `dayOffset` club-local days after `now`'s day. */
function teeTimesOn(now: Date, club: SeedClub, dayOffset: number): Date[] {
  return (
    teeSlotMinutes(club)
      .map((m) => localTimeOn(now, club.timezone, dayOffset, Math.floor(m / 60), m % 60))
      // A slot inside a spring-forward gap doesn't exist that day.
      .filter((t) => isOfferedTeeTime(t, club))
  );
}

/** Future bookings are at least this far apart, to spread them (and the API calls) out. */
const CANDIDATE_STEP_MINUTES = 30;

/**
 * Candidate tee times for the future bookings: `days` days starting tomorrow,
 * the club's tee times thinned to at least half an hour apart, with the whole
 * round inside the daily window. Ordered day by day, so earlier days fill first.
 */
export function teeTimeCandidates(now: Date, club: SeedClub, days = 4): Date[] {
  const { start, end } = DAILY_WINDOW;
  const out: Date[] = [];
  for (let day = 1; day <= days; day++) {
    const opens = localTimeOn(now, club.timezone, day, start.hour, start.minute);
    const closes = localTimeOn(now, club.timezone, day, end.hour, end.minute);
    for (const t of teeTimesOn(now, club, day)) {
      if (t < opens || addMinutes(t, club.defaultRoundMinutes) > closes) continue;
      const last = out.at(-1);
      if (last && t < addMinutes(last, CANDIDATE_STEP_MINUTES)) continue;
      out.push(t);
    }
  }
  return out;
}

/**
 * The club tee time to book, check in to and complete right now: 5 to 58
 * minutes out (it must still be in the future, and check-in opens 60 minutes
 * before), the one nearest 45. Undefined when the club has none then.
 */
export function checkInTeeTime(now: Date, club: SeedClub): Date | undefined {
  const target = addMinutes(now, 45).getTime();
  const distance = (t: Date) => Math.abs(t.getTime() - target);
  return [0, 1] // tomorrow too: `now` may be just before midnight
    .flatMap((day) => teeTimesOn(now, club, day))
    .filter((t) => t >= addMinutes(now, 5) && t <= addMinutes(now, 58))
    .sort((a, b) => distance(a) - distance(b))[0];
}

/** "Tue Dec 8, 07:30" in the club's timezone, for the summary. */
export function formatLocal(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}
