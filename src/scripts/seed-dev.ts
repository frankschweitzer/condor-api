// npm run seed:dev [-- --base-url https://condor-api-hpgw2rr6aq-uc.a.run.app] [--club-id <uuid>]
//
// Fills the dev environment with test caddies, golfers, applications,
// availability and bookings at the dev club, entirely through the deployed
// API (no database access, no Admin SDK, no service-account keys). Users sign
// in through Firebase Auth's public REST endpoints with the web API key.
//
// Safe to rerun: users, profiles, applications and availability are reused;
// each run adds a fresh set of bookings. See "Seeding dev" in the README.
//
// Secrets: seed passwords live in the gitignored .seed-dev.local.json; the
// club login comes from SEED_CLUB_EMAIL / SEED_CLUB_PASSWORD in .env, and the
// optional Condor operator login (to set caddies' trained_at) from
// SEED_OPERATOR_EMAIL / SEED_OPERATOR_PASSWORD. Neither passwords nor tokens
// are ever printed.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runCli } from './cli.js';
import {
  addMinutes,
  assertSeedTarget,
  checkInTeeTime,
  DAILY_WINDOW,
  DEV_API_URL,
  DEV_FIREBASE_INIT_URL,
  DEV_FIREBASE_PROJECT,
  ensurePassword,
  formatLocal,
  localTimeOn,
  parseSeedState,
  SEED_CADDIES,
  SEED_GOLFERS,
  teeTimeCandidates,
  type SeedCaddie,
  type SeedGolfer,
  type SeedState,
} from './seed-dev-lib.js';

const STATE_FILE = resolve(process.cwd(), '.seed-dev.local.json');

// ---- Local state ----

function loadState(): SeedState {
  let text: string | undefined;
  try {
    text = readFileSync(STATE_FILE, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return parseSeedState(text);
}

function saveState(state: SeedState): void {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

// ---- Firebase Auth (public REST API) ----

interface Firebase {
  signIn(email: string, password: string): Promise<string>;
  signUpOrIn(email: string, password: string): Promise<string>;
}

async function resolveApiKey(): Promise<string> {
  const fromEnv = process.env.SEED_FIREBASE_API_KEY;
  if (fromEnv) return fromEnv;
  // The web app's public client config, served by Firebase Hosting.
  const res = await fetch(DEV_FIREBASE_INIT_URL);
  if (!res.ok) throw new Error(`Could not read ${DEV_FIREBASE_INIT_URL} (${res.status})`);
  const config = (await res.json()) as { apiKey?: string; projectId?: string };
  if (config.projectId !== DEV_FIREBASE_PROJECT || !config.apiKey) {
    throw new Error(`${DEV_FIREBASE_INIT_URL} is not the ${DEV_FIREBASE_PROJECT} config`);
  }
  return config.apiKey;
}

async function createFirebase(): Promise<Firebase> {
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const key = emulator ? 'seed-dev' : await resolveApiKey();
  const base = emulator
    ? `http://${emulator}/identitytoolkit.googleapis.com/v1`
    : 'https://identitytoolkit.googleapis.com/v1';
  console.log(
    `Firebase Auth: ${emulator ? `emulator at ${emulator}` : `project ${DEV_FIREBASE_PROJECT}`}`,
  );

  /** POST an Identity Toolkit call; returns the ID token or the Firebase error message. */
  async function call(
    method: 'signUp' | 'signInWithPassword',
    email: string,
    password: string,
  ): Promise<{ idToken: string } | { error: string }> {
    const res = await fetch(`${base}/accounts:${method}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    const body = (await res.json()) as { idToken?: string; error?: { message?: string } };
    if (res.ok && body.idToken) return { idToken: body.idToken };
    return { error: body.error?.message ?? `HTTP ${res.status}` };
  }

  async function signIn(email: string, password: string): Promise<string> {
    const r = await call('signInWithPassword', email, password);
    if ('idToken' in r) return r.idToken;
    if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/.test(r.error)) {
      throw new Error(
        `Firebase sign-in failed for ${email} (${r.error}). For a seed user this means the ` +
          `password in .seed-dev.local.json no longer matches: restore the file, or delete ` +
          `the user in the Firebase console (Authentication > Users) and rerun.`,
      );
    }
    throw new Error(`Firebase sign-in failed for ${email}: ${r.error}`);
  }

  return {
    signIn,
    async signUpOrIn(email, password) {
      const r = await call('signUp', email, password);
      if ('idToken' in r) return r.idToken;
      if (r.error.startsWith('EMAIL_EXISTS')) return signIn(email, password);
      throw new Error(`Firebase sign-up failed for ${email}: ${r.error}`);
    },
  };
}

// ---- API client ----

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Page<T> {
  items: T[];
  page: { nextOffset: number | null };
}

function createApi(baseUrl: string) {
  async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApiError(
        res.status,
        err?.code ?? `http_${res.status}`,
        `${method} ${path} → ${res.status} ${err?.code ?? ''}: ${err?.message ?? text.slice(0, 200)}`,
      );
    }
    return json as T;
  }

  /** Every item of a paged list endpoint. */
  async function listAll<T>(token: string, path: string): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    let offset: number | null = 0;
    while (offset !== null) {
      const page: Page<T> = await call<Page<T>>(
        token,
        'GET',
        `${path}${sep}limit=100&offset=${offset}`,
      );
      out.push(...page.items);
      offset = page.page.nextOffset;
    }
    return out;
  }

  return {
    get: <T>(token: string, path: string) => call<T>(token, 'GET', path),
    post: <T>(token: string, path: string, body: unknown = {}) =>
      call<T>(token, 'POST', path, body),
    patch: <T>(token: string, path: string, body: unknown) => call<T>(token, 'PATCH', path, body),
    listAll,
  };
}
type Api = ReturnType<typeof createApi>;

// ---- API shapes (just the fields the seed reads) ----

interface Me {
  caddie: {
    id: string;
    birthDate: string | null;
    handicap: number | null;
    trainedAt: string | null;
  } | null;
  golfer: { id: string } | null;
  club: { id: string } | null;
}
interface PublicClub {
  id: string;
  name: string;
  timezone: string;
  caddieResponseWindowMinutes: number;
  defaultRoundMinutes: number;
  firstTeeMinutes: number;
  lastTeeMinutes: number;
  teeIntervalMinutes: number;
}
interface Affiliation {
  id: string;
  caddieId: string;
  clubId: string;
  status: 'pending' | 'approved' | 'removed';
  level: string | null;
}
interface Membership {
  id: string;
  golferId: string;
  clubId: string;
  status: 'pending' | 'active' | 'revoked';
}
interface AvailabilityRow {
  id: string;
  recurrenceRule: string | null;
}
interface Booking {
  id: string;
  status: string;
  teeTime: string;
  caddieId: string;
}

// ---- Seed actors ----

interface CaddieActor {
  seed: SeedCaddie;
  token: string;
  id: string;
  status: Affiliation['status'] | 'none';
}
interface GolferActor {
  seed: SeedGolfer;
  token: string;
  id: string;
  status: Membership['status'] | 'none';
}

interface Ctx {
  api: Api;
  club: PublicClub;
  clubToken: string | null;
  /** A Condor operator's token, to set trained_at; null without operator credentials. */
  operatorToken: string | null;
  now: Date;
}

const log = (msg: string) => console.log(`  ${msg}`);

async function signInSeedUser(
  firebase: Firebase,
  state: SeedState,
  email: string,
): Promise<string> {
  const { password, changed } = ensurePassword(state, email);
  // Save before signing up, so a crash can't lose a password Firebase already has.
  if (changed) saveState(state);
  return firebase.signUpOrIn(email, password);
}

async function seedCaddie(ctx: Ctx, seed: SeedCaddie, token: string): Promise<CaddieActor> {
  const { api, club } = ctx;
  const me = await api.get<Me>(token, '/me');
  let id = me.caddie?.id;
  if (!id) {
    const created = await api.post<{ id: string }>(token, '/caddies/me', {
      name: seed.name,
      bio: seed.bio,
      yearsExperience: seed.yearsExperience,
      birthDate: seed.birthDate,
      handicap: seed.handicap,
    });
    id = created.id;
    log(`${seed.name}: caddie profile created`);
  } else if (me.caddie!.birthDate === null || me.caddie!.handicap === null) {
    // Profiles from before BE-27: fill the new fields once, keep any edits.
    await api.patch(token, '/caddies/me', {
      birthDate: me.caddie!.birthDate ?? seed.birthDate,
      handicap: me.caddie!.handicap ?? seed.handicap,
    });
    log(`${seed.name}: birth date and handicap set`);
  }
  if (ctx.operatorToken && me.caddie?.trainedAt == null) {
    await api.patch(ctx.operatorToken, `/internal/caddies/${id}`, { trainedAt: seed.trainedAt });
    log(`${seed.name}: trained at set (operator)`);
  }
  const affiliations = await api.listAll<Affiliation>(token, '/caddies/me/affiliations');
  let aff = affiliations.find((a) => a.clubId === club.id);
  if (!aff) {
    aff = await api.post<Affiliation>(token, `/clubs/${club.id}/affiliations`, {
      suggestedRateCents: seed.suggestedRateCents,
    });
    log(`${seed.name}: applied to ${club.name}`);
  }
  return { seed, token, id, status: aff.status };
}

async function seedGolfer(ctx: Ctx, seed: SeedGolfer, token: string): Promise<GolferActor> {
  const { api, club } = ctx;
  const me = await api.get<Me>(token, '/me');
  let id = me.golfer?.id;
  if (!id) {
    const created = await api.post<{ id: string }>(token, '/golfers/me', {
      name: seed.name,
      zipcode: seed.zipcode,
      handicap: seed.handicap,
      homeClubId: club.id,
    });
    id = created.id;
    log(`${seed.name}: golfer profile created`);
  }
  const memberships = await api.listAll<Membership>(token, '/golfers/me/memberships');
  let m = memberships.find((x) => x.clubId === club.id);
  if (!m) {
    m = await api.post<Membership>(token, `/clubs/${club.id}/memberships`, {
      role: 'member',
      memberNumber: seed.memberNumber,
    });
    log(`${seed.name}: requested membership at ${club.name}`);
  }
  return { seed, token, id, status: m.status };
}

/** As the club: approve the seed applications marked `approve`, set levels. Never touches others. */
async function clubApprovals(
  ctx: Ctx,
  clubToken: string,
  caddies: CaddieActor[],
  golfers: GolferActor[],
) {
  const { api } = ctx;
  const affiliations = await api.listAll<Affiliation>(clubToken, '/clubs/me/affiliations');
  for (const c of caddies) {
    const aff = affiliations.find((a) => a.caddieId === c.id);
    if (!aff) continue;
    const change: { status?: 'approved'; level?: string } = {};
    if (c.seed.approve && aff.status === 'pending') change.status = 'approved';
    const willBeApproved = aff.status === 'approved' || change.status === 'approved';
    if (willBeApproved && c.seed.level && aff.level === null) change.level = c.seed.level;
    if (Object.keys(change).length === 0) continue;
    const updated = await api.patch<Affiliation>(
      clubToken,
      `/clubs/me/affiliations/${aff.id}`,
      change,
    );
    c.status = updated.status;
    log(
      `club: ${c.seed.name} ${change.status ? 'approved' : 'updated'}` +
        (change.level ? `, level ${change.level}` : ''),
    );
  }

  const memberships = await api.listAll<Membership>(clubToken, '/clubs/me/memberships');
  for (const g of golfers) {
    const m = memberships.find((x) => x.golferId === g.id);
    if (!m || !g.seed.approve || m.status !== 'pending') continue;
    const updated = await api.patch<Membership>(clubToken, `/clubs/me/memberships/${m.id}`, {
      status: 'active',
    });
    g.status = updated.status;
    log(`club: ${g.seed.name} membership approved`);
  }
}

/** Every approved caddie gets one daily recurring window at the club (once). */
async function ensureDailyWindow(ctx: Ctx, c: CaddieActor) {
  const { api, club, now } = ctx;
  const rows = await api.listAll<AvailabilityRow>(
    c.token,
    `/caddies/me/availability?clubId=${club.id}`,
  );
  if (rows.some((r) => r.recurrenceRule?.startsWith('FREQ=DAILY'))) return;
  const { start, end } = DAILY_WINDOW;
  await api.post(c.token, '/caddies/me/availability', {
    clubId: club.id,
    startAt: localTimeOn(now, club.timezone, 0, start.hour, start.minute).toISOString(),
    endAt: localTimeOn(now, club.timezone, 0, end.hour, end.minute).toISOString(),
    recurrenceRule: 'FREQ=DAILY',
  });
  log(`${c.seed.name}: daily availability published`);
}

// ---- Bookings ----

interface Outcome {
  scenario: string;
  booking?: Booking;
  golfer: string;
  caddie: string;
  note?: string;
  /** Why the scenario was left out this run; not a failure. */
  skipped?: string;
  error?: string;
}

async function availableCaddieIds(ctx: Ctx, golfer: GolferActor, teeTime: Date) {
  const page = await ctx.api.get<Page<{ id: string }>>(
    golfer.token,
    `/clubs/${ctx.club.id}/caddies/available?tee_time=${encodeURIComponent(teeTime.toISOString())}&limit=100`,
  );
  return new Set(page.items.map((c) => c.id));
}

/** The first candidate tee time at which every caddie in `need` is available. */
async function findSlot(
  ctx: Ctx,
  golfer: GolferActor,
  need: CaddieActor[],
  candidates: Date[],
  taken: Set<string>,
): Promise<Date | undefined> {
  for (const t of candidates) {
    const key = `${golfer.id}@${t.toISOString()}`;
    if (taken.has(key)) continue;
    const ids = await availableCaddieIds(ctx, golfer, t);
    if (need.every((c) => ids.has(c.id))) {
      taken.add(key);
      return t;
    }
  }
  return undefined;
}

async function book(ctx: Ctx, golfer: GolferActor, caddie: CaddieActor, teeTime: Date) {
  return ctx.api.post<Booking>(golfer.token, '/bookings', {
    clubId: ctx.club.id,
    caddieId: caddie.id,
    teeTime: teeTime.toISOString(),
    players: 1 + Math.floor(Math.random() * 4),
  });
}

/** A round at the club tee time nearest 45 minutes out: book, accept, check in, complete, review both ways. */
async function completedRound(
  ctx: Ctx,
  golfer: GolferActor,
  caddies: CaddieActor[],
): Promise<Outcome> {
  const { api, club } = ctx;
  // The clock now, not ctx.now: signing everyone in may have taken a while.
  const teeTime = checkInTeeTime(new Date(), club);
  if (!teeTime) {
    return {
      scenario: 'completed + reviews',
      golfer: golfer.seed.name,
      caddie: '-',
      skipped:
        'no club tee time in the next hour to check in to; rerun during the club’s tee times',
    };
  }
  let caddie: CaddieActor | undefined;
  for (const c of caddies) {
    let ids = await availableCaddieIds(ctx, golfer, teeTime);
    if (!ids.has(c.id)) {
      // Round ends outside the daily window (late in the day): a one-off window just for this round.
      await api.post(c.token, '/caddies/me/availability', {
        clubId: club.id,
        startAt: addMinutes(teeTime, -15).toISOString(),
        endAt: addMinutes(teeTime, club.defaultRoundMinutes + 15).toISOString(),
      });
      ids = await availableCaddieIds(ctx, golfer, teeTime);
    }
    if (ids.has(c.id)) {
      caddie = c;
      break;
    }
  }
  if (!caddie) {
    return {
      scenario: 'completed + reviews',
      golfer: golfer.seed.name,
      caddie: '-',
      error: `no caddie free at ${formatLocal(teeTime, club.timezone)}`,
    };
  }
  const b = await book(ctx, golfer, caddie, teeTime);
  await api.post(caddie.token, `/bookings/${b.id}/accept`);
  await api.post(caddie.token, `/bookings/${b.id}/check-in`);
  const done = await api.post<Booking>(caddie.token, `/bookings/${b.id}/complete`);
  await api.post(golfer.token, `/bookings/${b.id}/reviews`, {
    rating: 5,
    comment: `${caddie.seed.name.split(' ')[0]} had every yardage ready and read the greens perfectly.`,
  });
  await api.post(caddie.token, `/bookings/${b.id}/reviews`, {
    rating: 4,
    comment: 'Friendly group, kept a good pace. Would loop for them again.',
  });
  return {
    scenario: 'completed + reviews',
    booking: done,
    golfer: golfer.seed.name,
    caddie: caddie.seed.name,
    note: 'reviews posted both ways',
  };
}

type Step = 'requested' | 'accept' | 'decline' | 'cancel' | 'reassign';

async function futureBooking(
  ctx: Ctx,
  scenario: string,
  golfer: GolferActor,
  caddie: CaddieActor,
  steps: Step[],
  candidates: Date[],
  taken: Set<string>,
  reassignTo?: CaddieActor,
): Promise<Outcome> {
  const { api } = ctx;
  const base = { scenario, golfer: golfer.seed.name, caddie: caddie.seed.name };
  const need = reassignTo ? [caddie, reassignTo] : [caddie];
  const teeTime = await findSlot(ctx, golfer, need, candidates, taken);
  if (!teeTime) return { ...base, error: 'no free tee time in the next few days' };
  let b = await book(ctx, golfer, caddie, teeTime);
  for (const step of steps) {
    if (step === 'accept') b = await api.post<Booking>(caddie.token, `/bookings/${b.id}/accept`);
    if (step === 'decline') b = await api.post<Booking>(caddie.token, `/bookings/${b.id}/decline`);
    if (step === 'cancel') b = await api.post<Booking>(golfer.token, `/bookings/${b.id}/cancel`);
    if (step === 'reassign' && reassignTo && ctx.clubToken) {
      b = await api.post<Booking>(ctx.clubToken, `/bookings/${b.id}/reassign`, {
        caddieId: reassignTo.id,
      });
      return {
        ...base,
        booking: b,
        note: `reassigned from ${caddie.seed.name}`,
        caddie: reassignTo.seed.name,
      };
    }
  }
  return { ...base, booking: b };
}

async function runScenario(fn: () => Promise<Outcome>, fallback: Omit<Outcome, 'error'>) {
  try {
    return await fn();
  } catch (err) {
    return { ...fallback, error: err instanceof Error ? err.message : String(err) };
  }
}

async function seedBookings(
  ctx: Ctx,
  golfers: GolferActor[],
  caddies: CaddieActor[],
): Promise<Outcome[]> {
  const g = (i: number) => golfers[i % golfers.length]!;
  const c = (i: number) => caddies[i % caddies.length]!;
  const candidates = teeTimeCandidates(ctx.now, ctx.club);
  const taken = new Set<string>();
  const outcomes: Outcome[] = [];
  const run = async (
    scenario: string,
    golfer: GolferActor,
    caddie: CaddieActor,
    steps: Step[],
    reassignTo?: CaddieActor,
  ) => {
    const outcome = await runScenario(
      () => futureBooking(ctx, scenario, golfer, caddie, steps, candidates, taken, reassignTo),
      { scenario, golfer: golfer.seed.name, caddie: caddie.seed.name },
    );
    outcomes.push(outcome);
  };

  // Prefer the third caddie for the live round, so the first two stay free for the rest.
  const roundCaddies = [...caddies.slice(2), ...caddies.slice(0, 2)];
  outcomes.push(
    await runScenario(() => completedRound(ctx, g(0), roundCaddies), {
      scenario: 'completed + reviews',
      golfer: g(0).seed.name,
      caddie: '-',
    }),
  );
  await run('confirmed', g(0), c(0), ['accept']);
  await run('requested', g(1), c(1), ['requested']);
  await run('requested', g(2), c(2), ['requested']);
  await run('declined', g(2), c(0), ['decline']);
  await run('cancelled', g(1), c(2), ['accept', 'cancel']);
  if (ctx.clubToken && caddies.length >= 2) {
    await run('reassigned', g(2), c(0), ['accept', 'reassign'], c(1));
  }
  return outcomes;
}

// ---- Main ----

const flags = {
  'base-url': { type: 'string', default: DEV_API_URL },
  'club-id': { type: 'string' },
} as const;

runCli(async () => {
  const { values } = parseArgs({ options: flags, strict: true });
  const baseUrl = assertSeedTarget(values['base-url']);
  const clubEmail = process.env.SEED_CLUB_EMAIL;
  const clubPassword = process.env.SEED_CLUB_PASSWORD;
  if (Boolean(clubEmail) !== Boolean(clubPassword)) {
    throw new Error('Set both SEED_CLUB_EMAIL and SEED_CLUB_PASSWORD, or neither');
  }
  const operatorEmail = process.env.SEED_OPERATOR_EMAIL;
  const operatorPassword = process.env.SEED_OPERATOR_PASSWORD;
  if (Boolean(operatorEmail) !== Boolean(operatorPassword)) {
    throw new Error('Set both SEED_OPERATOR_EMAIL and SEED_OPERATOR_PASSWORD, or neither');
  }

  console.log(`Seeding ${baseUrl}`);
  const api = createApi(baseUrl);
  const firebase = await createFirebase();
  const state = loadState();

  // Club: sign in as it when we can; otherwise use --club-id / SEED_CLUB_ID / the last run's.
  let clubToken: string | null = null;
  let clubId = values['club-id'] ?? process.env.SEED_CLUB_ID ?? state.clubId;
  if (clubEmail && clubPassword) {
    clubToken = await firebase.signIn(clubEmail, clubPassword);
    const me = await api.get<Me>(clubToken, '/me');
    if (!me.club) throw new Error('SEED_CLUB_EMAIL signs in, but that user has no club');
    if (values['club-id'] && values['club-id'] !== me.club.id) {
      throw new Error('--club-id does not match the club SEED_CLUB_EMAIL signs in to');
    }
    clubId = me.club.id;
  }
  if (!clubId) {
    throw new Error(
      'No club: set SEED_CLUB_EMAIL / SEED_CLUB_PASSWORD in .env, or pass --club-id <uuid>',
    );
  }
  // Public endpoint, but it still needs a signed-in caller: use the first seed user.
  const firstToken = await signInSeedUser(firebase, state, SEED_CADDIES[0]!.email);
  const club = await api.get<PublicClub>(firstToken, `/clubs/${clubId}`);
  if (state.clubId !== club.id) {
    state.clubId = club.id;
    saveState(state);
  }
  console.log(
    `Club: ${club.name} (${club.timezone}; round ${club.defaultRoundMinutes} min, ` +
      `caddies answer within ${club.caddieResponseWindowMinutes} min)` +
      (clubToken ? ', signed in as the club' : ', no club credentials'),
  );
  const operatorToken =
    operatorEmail && operatorPassword
      ? await firebase.signIn(operatorEmail, operatorPassword)
      : null;
  if (!operatorToken) {
    console.log('No operator credentials: caddies’ trained at is left unset');
  }
  const ctx: Ctx = { api, club, clubToken, operatorToken, now: new Date() };

  console.log('\nUsers and profiles');
  const caddies: CaddieActor[] = [];
  for (const seed of SEED_CADDIES) {
    const token = await signInSeedUser(firebase, state, seed.email);
    caddies.push(await seedCaddie(ctx, seed, token));
  }
  const golfers: GolferActor[] = [];
  for (const seed of SEED_GOLFERS) {
    const token = await signInSeedUser(firebase, state, seed.email);
    golfers.push(await seedGolfer(ctx, seed, token));
  }

  if (clubToken) {
    console.log('\nClub approvals');
    await clubApprovals(ctx, clubToken, caddies, golfers);
  }

  const approved = caddies.filter((c) => c.status === 'approved');
  const active = golfers.filter((g) => g.status === 'active');

  console.log('\nAvailability');
  for (const c of approved) await ensureDailyWindow(ctx, c);

  let outcomes: Outcome[] = [];
  if (approved.length > 0 && active.length > 0) {
    console.log('\nBookings');
    outcomes = await seedBookings(ctx, active, approved);
  }

  // ---- Summary (no secrets) ----
  const tz = club.timezone;
  console.log('\n=== Seed summary ===');
  console.log('Caddies (Roster):');
  for (const c of caddies)
    console.log(`  ${c.seed.name.padEnd(18)} ${c.seed.email.padEnd(28)} ${c.status}`);
  console.log('Golfers (Members):');
  for (const g of golfers)
    console.log(`  ${g.seed.name.padEnd(18)} ${g.seed.email.padEnd(28)} ${g.status}`);

  if (outcomes.length > 0) {
    console.log('Bookings created this run:');
    for (const o of outcomes) {
      const when = o.booking ? formatLocal(new Date(o.booking.teeTime), tz) : '';
      const line = o.error
        ? `  ${o.scenario.padEnd(20)} FAILED: ${o.error}`
        : o.skipped
          ? `  ${o.scenario.padEnd(20)} skipped: ${o.skipped}`
          : `  ${o.scenario.padEnd(20)} ${o.booking!.status.padEnd(10)} ${when.padEnd(18)} ` +
            `${o.golfer} → ${o.caddie}${o.note ? ` (${o.note})` : ''}`;
      console.log(line);
    }
    if (outcomes.some((o) => o.booking?.status === 'requested')) {
      console.log(
        `  Requested bookings auto-decline after ${club.caddieResponseWindowMinutes} min if nobody answers.`,
      );
    }
  } else {
    console.log('No bookings: they need at least one approved caddie and one active member.');
  }

  const toApprove = [
    ...caddies
      .filter((c) => c.status === 'pending' && c.seed.approve)
      .map((c) => `caddie ${c.seed.name} (Roster)`),
    ...golfers
      .filter((g) => g.status === 'pending' && g.seed.approve)
      .map((g) => `golfer ${g.seed.name} (Members)`),
  ];
  if (toApprove.length > 0) {
    console.log(
      '\nLeft for you to approve in the web app (then rerun for availability and bookings):',
    );
    for (const item of toApprove) console.log(`  - ${item}`);
  }
  const keptPending = [
    ...caddies.filter((c) => c.status === 'pending' && !c.seed.approve).map((c) => c.seed.name),
    ...golfers.filter((g) => g.status === 'pending' && !g.seed.approve).map((g) => g.seed.name),
  ];
  if (keptPending.length > 0) {
    console.log(`Left pending on purpose (to show the pending state): ${keptPending.join(', ')}`);
  }
  const failed = outcomes.filter((o) => o.error).length;
  if (failed > 0) throw new Error(`${failed} booking scenario(s) failed (see above)`);
});
