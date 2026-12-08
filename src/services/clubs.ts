import { randomUUID } from 'node:crypto';
import { and, asc, eq, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthAdmin } from '../auth/admin.js';
import type { Db } from '../db/client.js';
import { isUniqueViolation } from '../db/errors.js';
import { clubs, users } from '../db/schema/index.js';
import { clubInsertSchema, clubUpdateSchema, serverOwned, type Club } from '../db/zod.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import type { Logger } from '../logger.js';

/**
 * Firebase uids of club logins start with this. Only createClubWithLogin()
 * mints them, so an account with this prefix and no club is a leftover from an
 * interrupted onboarding and is safe to adopt on a re-run.
 */
export const CLUB_UID_PREFIX = 'club_';

/** Body of POST /internal/clubs and the flags of `npm run create-club`. */
export const createClubInput = clubInsertSchema.omit({ ...serverOwned, userId: true }).extend({
  /** The club's single login. */
  email: z.string().trim().toLowerCase().pipe(z.email()),
});
export type CreateClubInput = z.input<typeof createClubInput>;

export interface OnboardingDeps {
  db: Db;
  admin: AuthAdmin;
  log?: Logger;
}

export interface CreatedClub {
  club: Club;
  login: { userId: string; firebaseUid: string; email: string };
  /** One-time link for the club to set its password; null if it couldn't be made (see logs). */
  passwordSetupLink: string | null;
}

const clubExists = (clubId?: string, cause?: unknown) =>
  new ConflictError('A club already exists for this login email', {
    code: 'club_exists',
    details: clubId ? { clubId } : undefined,
    cause,
  });

/**
 * Create a club and its login in one step: the Firebase Auth account, the
 * `users` row and the `clubs` row. Either all three exist afterwards or none
 * of the new ones do:
 *
 * - The rows are inserted in a transaction, and the Firebase account is created
 *   inside it, last. If Firebase refuses (e.g. the email is taken), the
 *   transaction rolls back. If the commit fails after Firebase said yes, the
 *   new Firebase account is deleted again.
 * - If the process dies between those steps, a `club_…` Firebase account with
 *   no club is left behind. Running this again with the same email adopts it,
 *   so a re-run always finishes the job.
 * - An email that belongs to any other Firebase account (a golfer, an
 *   operator) is refused with 409 `email_in_use`; an email that already has a
 *   club is refused with 409 `club_exists`. Nothing is changed in either case.
 */
export async function createClubWithLogin(
  { db, admin, log }: OnboardingDeps,
  input: z.output<typeof createClubInput>,
): Promise<CreatedClub> {
  const { email, ...clubFields } = input;

  const account = await admin.getUserByEmail(email);
  if (account && !account.uid.startsWith(CLUB_UID_PREFIX)) {
    throw new ConflictError('This email belongs to a Condor account that is not a club login', {
      code: 'email_in_use',
    });
  }
  if (account) {
    const existing = await db.query.users.findFirst({
      where: eq(users.firebaseUid, account.uid),
      with: { club: true },
    });
    if (existing?.club) throw clubExists(existing.club.id);
    log?.info({ uid: account.uid }, 'adopting club login left by an interrupted onboarding');
  }

  const uid = account?.uid ?? `${CLUB_UID_PREFIX}${randomUUID().replaceAll('-', '')}`;
  let createdFirebaseUser = false;
  let created: { user: typeof users.$inferSelect; club: Club };
  try {
    created = await db.transaction(async (tx) => {
      // The row may already exist if an adopted login ever signed in.
      await tx
        .insert(users)
        .values({ firebaseUid: uid, email })
        .onConflictDoNothing({ target: users.firebaseUid });
      const [user] = await tx.select().from(users).where(eq(users.firebaseUid, uid));
      const [club] = await tx
        .insert(clubs)
        .values({ ...clubFields, userId: user!.id })
        .returning();
      if (!account) {
        await admin.createUser({ uid, email, displayName: clubFields.name });
        createdFirebaseUser = true;
      }
      return { user: user!, club: club! };
    });
  } catch (err) {
    if (createdFirebaseUser) {
      try {
        await admin.deleteUser(uid);
      } catch (deleteErr) {
        // Re-running with the same email adopts this account (see above).
        log?.error(
          { uid, err: deleteErr },
          'could not delete Firebase user after a failed club onboarding',
        );
      }
    }
    // Two onboardings racing on one leftover login.
    if (isUniqueViolation(err, 'clubs_user_id_unique')) throw clubExists(undefined, err);
    throw err;
  }

  let passwordSetupLink: string | null = null;
  try {
    passwordSetupLink = await admin.passwordSetupLink(email);
  } catch (err) {
    // The club exists; don't fail the request. The link can be re-sent from the
    // Firebase console ("Reset password").
    log?.warn({ uid, err }, 'club created but the password setup link could not be generated');
  }

  return {
    club: created.club,
    login: { userId: created.user.id, firebaseUid: uid, email },
    passwordSetupLink,
  };
}

// ---- Club profile + booking rules (GET/PATCH /clubs/me, GET /clubs/:id) ----

/** Fields a club may change about itself. Anything else (id, userId, timestamps) is refused. */
const clubProfileFields = {
  name: true,
  address: true,
  zipcode: true,
  timezone: true,
  logoUrl: true,
  caddieResponseWindowMinutes: true,
  defaultRoundMinutes: true,
  maxLoopsPerCaddiePerDay: true,
} as const;

/**
 * Body of PATCH /clubs/me: any subset of the profile and booking rules, at
 * least one. Unknown keys are a 400 so a typo (or an attempt to move the club
 * to another login) is never silently ignored. `logoUrl` and
 * `maxLoopsPerCaddiePerDay` accept null (no logo / no daily limit).
 */
export const updateClubInput = clubUpdateSchema
  .pick(clubProfileFields)
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');
export type UpdateClubInput = z.input<typeof updateClubInput>;

/** What any signed-in golfer or caddie may see about a club (no login, no internal limits). */
export type PublicClub = Pick<
  Club,
  | 'id'
  | 'name'
  | 'address'
  | 'zipcode'
  | 'timezone'
  | 'logoUrl'
  | 'caddieResponseWindowMinutes'
  | 'defaultRoundMinutes'
>;

const publicColumns = {
  id: clubs.id,
  name: clubs.name,
  address: clubs.address,
  zipcode: clubs.zipcode,
  timezone: clubs.timezone,
  logoUrl: clubs.logoUrl,
  caddieResponseWindowMinutes: clubs.caddieResponseWindowMinutes,
  defaultRoundMinutes: clubs.defaultRoundMinutes,
};

export async function getClub(db: Db, clubId: string): Promise<Club> {
  const club = await db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  return club;
}

export async function getPublicClub(db: Db, clubId: string): Promise<PublicClub> {
  const [club] = await db.select(publicColumns).from(clubs).where(eq(clubs.id, clubId));
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  return club;
}

/** Apply a validated PATCH /clubs/me body to the club and return the updated row. */
export async function updateClub(
  db: Db,
  clubId: string,
  changes: z.output<typeof updateClubInput>,
): Promise<Club> {
  const [club] = await db.update(clubs).set(changes).where(eq(clubs.id, clubId)).returning();
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  return club;
}

// ---- Club search (GET /clubs, BE-26) ----

export const DEFAULT_CLUB_SEARCH_LIMIT = 20;
export const MAX_CLUB_SEARCH_LIMIT = 50;

/**
 * Opaque keyset cursor: the sort key of the last club on the page. Clients
 * pass back `page.nextCursor` unchanged; anything else is a 400.
 */
const cursorPayload = z.object({ n: z.string(), i: z.uuid() });
type CursorPayload = z.output<typeof cursorPayload>;

const encodeCursor = (c: CursorPayload) => Buffer.from(JSON.stringify(c)).toString('base64url');

const clubCursor = z
  .string()
  .max(1024)
  .transform((raw, ctx) => {
    try {
      return cursorPayload.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
      return z.NEVER;
    }
  });

/** `?query=&limit=&cursor=` for GET /clubs. */
export const searchClubsQuery = z.object({
  query: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('Case-insensitive match on the club name or address (city, state); omit to list all'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_CLUB_SEARCH_LIMIT)
    .default(DEFAULT_CLUB_SEARCH_LIMIT),
  cursor: clubCursor.optional().describe('`page.nextCursor` from the previous page'),
});
export type SearchClubsQuery = z.output<typeof searchClubsQuery>;

/** A club in search results: enough to show it in a list. No booking rules or login. */
export type ClubSummary = Pick<Club, 'id' | 'name' | 'address' | 'zipcode' | 'logoUrl'>;

export interface ClubSearchPage {
  items: ClubSummary[];
  page: { limit: number; nextCursor: string | null };
}

/** Escape LIKE wildcards so a query of `%` or `_` matches itself. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Clubs whose name or address contains `query` (case-insensitive), ordered by
 * name (case-insensitive) then id, paged with a keyset cursor so pages never
 * overlap or skip even as clubs are added.
 */
export async function searchClubs(db: Db, q: SearchClubsQuery): Promise<ClubSearchPage> {
  const sortName = sql<string>`lower(${clubs.name})`;
  const conditions = [];
  if (q.query) {
    const pattern = `%${likeEscape(q.query)}%`;
    conditions.push(or(ilike(clubs.name, pattern), ilike(clubs.address, pattern)));
  }
  if (q.cursor) {
    conditions.push(sql`(${sortName}, ${clubs.id}) > (${q.cursor.n}, ${q.cursor.i})`);
  }
  const rows = await db
    .select({
      id: clubs.id,
      name: clubs.name,
      address: clubs.address,
      zipcode: clubs.zipcode,
      logoUrl: clubs.logoUrl,
      sortName,
    })
    .from(clubs)
    .where(and(...conditions))
    .orderBy(sortName, asc(clubs.id))
    .limit(q.limit + 1);

  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id,
      name: r.name,
      address: r.address,
      zipcode: r.zipcode,
      logoUrl: r.logoUrl,
    })),
    page: {
      limit: q.limit,
      nextCursor: hasMore && last ? encodeCursor({ n: last.sortName, i: last.id }) : null,
    },
  };
}
