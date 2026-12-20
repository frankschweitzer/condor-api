import { and, asc, desc, eq, exists, gt, gte, inArray, lt, ne, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import {
  bookings,
  caddieAffiliations,
  caddieHoldingStatuses,
  caddies,
  clubs,
  golferFavoriteCaddies,
  golfers,
} from '../db/schema/index.js';
import { NotFoundError, UnprocessableError } from '../http/errors.js';
import { pageQuery, toPage, type Page } from '../http/pagination.js';
import { caddiesWithWindowCovering } from './availability.js';
import { withAgeOnly } from './caddies.js';
import { assertActiveMember } from './memberships.js';
import { fromLocalParts, toLocalParts } from './recurrence.js';

// Available caddies search (BE-16): the golfer's scrollable list for a club and
// tee time. A caddie is listed for club C at tee time T when all of the design
// doc's availability rules hold:
//
//   1. approved affiliation with C, and caddies.status = active;
//   2. availability windows at C cover [T, T + C.default_round_minutes)
//      (BE-15, recurrence expanded in C's timezone);
//   3. no booking in requested / confirmed / checked_in at ANY club overlaps
//      the hold [T, T + round + TRAVEL_BUFFER_MINUTES);
//   4. fewer than C.max_loops_per_caddie_per_day loops at C on T's calendar
//      day in C's timezone (when the club sets a cap).
//
// Rules 1, 3 and 4 are filtered in one SQL query; rule 2 (RRULE expansion)
// then runs on the survivors only, in one more query. BE-17 reuses the same
// checks through checkCaddieAvailability() and holdEndsAt().

/**
 * Decided: 90 to start (can become a club setting later). Minutes a caddie is held after the round, so they
 * can get to another club (or turn around at this one) before the next loop.
 * Added to every booking's ends_at, so the exclusion constraint
 * bookings_no_caddie_overlap and this search agree on what overlaps. Applied
 * uniformly (same club or not), since ends_at is a snapshot and the next
 * booking's club isn't known when it's written.
 */
export const TRAVEL_BUFFER_MINUTES = 90;

/** Booking statuses that count towards rule 4's daily loop cap: held or done. */
export const loopCapStatuses = [...caddieHoldingStatuses, 'completed'] as const;

const MINUTE_MS = 60_000;

// ---- Request schema ----

/** ?tee_time=&limit=&offset= for GET /clubs/{id}/caddies/available. */
export const availableCaddiesQuery = pageQuery.extend({
  tee_time: z.iso
    .datetime({ offset: true })
    .transform((s) => new Date(s))
    .describe('Tee time, ISO 8601 with Z or a UTC offset, e.g. 2027-03-06T08:10:00-05:00'),
});
export type AvailableCaddiesQuery = z.output<typeof availableCaddiesQuery>;

// ---- Times ----

/** End of the round itself: what availability windows must cover (rule 2). */
export const roundEndsAt = (teeTime: Date, roundMinutes: number) =>
  new Date(teeTime.getTime() + roundMinutes * MINUTE_MS);

/**
 * End of the caddie's hold: the round plus the travel buffer. BE-17 stores
 * this as bookings.ends_at, which is what bookings_no_caddie_overlap checks.
 */
export const holdEndsAt = (teeTime: Date, roundMinutes: number) =>
  new Date(roundEndsAt(teeTime, roundMinutes).getTime() + TRAVEL_BUFFER_MINUTES * MINUTE_MS);

/**
 * The club-local calendar day containing `at`, as [start, end) instants.
 * Usually 24h; 23h or 25h on DST change days.
 */
export function localDayBounds(at: Date, timeZone: string): { start: Date; end: Date } {
  const { year, month, day } = toLocalParts(at, timeZone);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const midnight = { hour: 0, minute: 0, second: 0 };
  return {
    start: fromLocalParts({ year, month, day, ...midnight }, timeZone),
    end: fromLocalParts(
      {
        year: next.getUTCFullYear(),
        month: next.getUTCMonth() + 1,
        day: next.getUTCDate(),
        ...midnight,
      },
      timeZone,
    ),
  };
}

// ---- Rule expressions (correlated on caddies.id) ----

type ClubRules = Pick<
  typeof clubs.$inferSelect,
  'id' | 'timezone' | 'defaultRoundMinutes' | 'maxLoopsPerCaddiePerDay'
>;

interface Slot {
  club: ClubRules;
  teeTime: Date;
  /** Ignore this booking (BE-20: the one being reassigned) in rules 3 and 4. */
  excludeBookingId?: string;
}

/**
 * Rule 3: holding bookings anywhere that overlap [T, T + round + buffer).
 * The same test as bookings_no_caddie_overlap, so an insert with
 * ends_at = holdEndsAt() fails exactly when this finds a row.
 */
function overlappingBookings(db: Db, { club, teeTime, excludeBookingId }: Slot) {
  return db
    .select({ one: sql`1` })
    .from(bookings)
    .where(
      and(
        eq(bookings.caddieId, caddies.id),
        excludeBookingId ? ne(bookings.id, excludeBookingId) : undefined,
        inArray(bookings.status, [...caddieHoldingStatuses]),
        lt(bookings.teeTime, holdEndsAt(teeTime, club.defaultRoundMinutes)),
        gt(bookings.endsAt, teeTime),
      ),
    );
}

/** Rule 4: loops at this club on T's local day (uses bookings_caddie_tee_time_idx). */
function loopsThatDay(db: Db, { club, teeTime, excludeBookingId }: Slot) {
  const day = localDayBounds(teeTime, club.timezone);
  return sql<number>`(${db
    .select({ n: sql`count(*)::int` })
    .from(bookings)
    .where(
      and(
        eq(bookings.caddieId, caddies.id),
        excludeBookingId ? ne(bookings.id, excludeBookingId) : undefined,
        eq(bookings.clubId, club.id),
        inArray(bookings.status, [...loopCapStatuses]),
        gte(bookings.teeTime, day.start),
        lt(bookings.teeTime, day.end),
      ),
    )})`;
}

async function loadClub(db: Db, clubId: string): Promise<ClubRules> {
  const club = await db.query.clubs.findFirst({
    where: eq(clubs.id, clubId),
    columns: { id: true, timezone: true, defaultRoundMinutes: true, maxLoopsPerCaddiePerDay: true },
  });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  return club;
}

// ---- Search ----

/** One card in the golfer's list. */
export interface AvailableCaddie {
  id: string;
  name: string;
  photoUrl: string | null;
  yearsExperience: number;
  /** Club-defined level at this club (A, B, honor…), if set. */
  level: string | null;
  ratingAvg: number;
  ratingCount: number;
  /** Whole years; null without a birth date. Golfers never get the date itself. */
  age: number | null;
  handicap: number | null;
  trainedAt: string | null;
  /** caddie_affiliations.loops_completed at this club. */
  loopsAtClub: number;
  suggestedRateCents: number | null;
  /** In the golfer's favorites. */
  favorite: boolean;
  /** Has completed a loop with this golfer before (any club). */
  loopedWithYou: boolean;
}

export interface AvailableCaddiesPage extends Page<AvailableCaddie> {
  teeTime: Date;
  /** T + the club's default round: the span availability windows must cover. */
  roundEndsAt: Date;
}

export interface FindAvailableOptions {
  clubId: string;
  teeTime: Date;
  /** The searching golfer: drives the sort and hides their own caddie profile. */
  golferId?: string;
  /** Limit to these caddies (BE-17: the one being requested). */
  caddieIds?: string[];
}

/**
 * Every caddie available at a club for a tee time, sorted: favorites first,
 * then caddies who've looped with the golfer, then rating (avg, then count),
 * then name and id for a stable order. No membership check: callers do that.
 * Always 3 queries (club, candidates, windows), however many caddies.
 */
export async function findAvailableCaddies(
  db: Db,
  { clubId, ...opts }: FindAvailableOptions,
): Promise<AvailableCaddie[]> {
  return availableAtClub(db, await loadClub(db, clubId), opts);
}

async function availableAtClub(
  db: Db,
  club: ClubRules,
  { teeTime, golferId, caddieIds }: Omit<FindAvailableOptions, 'clubId'>,
): Promise<AvailableCaddie[]> {
  if (caddieIds?.length === 0) return [];
  const slot = { club, teeTime };

  const favorite = golferId
    ? exists(
        db
          .select({ one: sql`1` })
          .from(golferFavoriteCaddies)
          .where(
            and(
              eq(golferFavoriteCaddies.golferId, golferId),
              eq(golferFavoriteCaddies.caddieId, caddies.id),
            ),
          ),
      )
    : sql`false`;
  const loopedWithYou = golferId
    ? exists(
        db
          .select({ one: sql`1` })
          .from(bookings)
          .where(
            and(
              eq(bookings.golferId, golferId),
              eq(bookings.caddieId, caddies.id),
              eq(bookings.status, 'completed'),
            ),
          ),
      )
    : sql`false`;

  const candidates = await db
    .select({
      id: caddies.id,
      name: caddies.name,
      photoUrl: caddies.photoUrl,
      yearsExperience: caddies.yearsExperience,
      level: caddieAffiliations.level,
      ratingAvg: caddies.ratingAvg,
      ratingCount: caddies.ratingCount,
      birthDate: caddies.birthDate,
      handicap: caddies.handicap,
      trainedAt: caddies.trainedAt,
      loopsAtClub: caddieAffiliations.loopsCompleted,
      suggestedRateCents: caddieAffiliations.suggestedRateCents,
      favorite: sql<boolean>`${favorite}`.as('favorite'),
      loopedWithYou: sql<boolean>`${loopedWithYou}`.as('looped_with_you'),
    })
    .from(caddieAffiliations)
    .innerJoin(caddies, eq(caddies.id, caddieAffiliations.caddieId))
    .where(
      and(
        // Rule 1
        eq(caddieAffiliations.clubId, club.id),
        eq(caddieAffiliations.status, 'approved'),
        eq(caddies.status, 'active'),
        caddieIds ? inArray(caddies.id, caddieIds) : undefined,
        // A golfer who is also a caddie doesn't see themselves.
        golferId
          ? ne(
              caddies.userId,
              sql`(${db.select({ userId: golfers.userId }).from(golfers).where(eq(golfers.id, golferId))})`,
            )
          : undefined,
        // Rule 3
        notExists(overlappingBookings(db, slot)),
        // Rule 4
        club.maxLoopsPerCaddiePerDay == null
          ? undefined
          : lt(loopsThatDay(db, slot), club.maxLoopsPerCaddiePerDay),
      ),
    )
    .orderBy(
      desc(sql`favorite`),
      desc(sql`looped_with_you`),
      desc(caddies.ratingAvg),
      desc(caddies.ratingCount),
      asc(caddies.name),
      asc(caddies.id),
    );

  // Rule 2 on the survivors only.
  const covered = await caddiesWithWindowCovering(
    db,
    club.id,
    teeTime,
    roundEndsAt(teeTime, club.defaultRoundMinutes),
    candidates.map((c) => c.id),
  );
  // Golfers see the age, never the birth date (BE-27).
  return candidates.filter((c) => covered.has(c.id)).map(withAgeOnly);
}

/**
 * GET /clubs/{id}/caddies/available: 404 `club_not_found`; 403
 * `membership_required` unless the golfer is an active member; 422
 * `tee_time_in_past`. Then findAvailableCaddies, paginated.
 */
export async function searchAvailableCaddies(
  db: Db,
  golferId: string,
  clubId: string,
  q: AvailableCaddiesQuery,
  now = new Date(),
): Promise<AvailableCaddiesPage> {
  const club = await loadClub(db, clubId);
  await assertActiveMember(db, golferId, clubId);
  const teeTime = q.tee_time;
  if (teeTime <= now) {
    throw new UnprocessableError('tee_time must be in the future', { code: 'tee_time_in_past' });
  }
  const all = await availableAtClub(db, club, { teeTime, golferId });
  return {
    teeTime,
    roundEndsAt: roundEndsAt(teeTime, club.defaultRoundMinutes),
    ...toPage(all.slice(q.offset, q.offset + q.limit + 1), q),
  };
}

// ---- Single caddie (BE-17) ----

export type UnavailableReason =
  | 'not_on_roster' // rule 1: no approved affiliation with the club
  | 'caddie_inactive' // rule 1: caddies.status isn't active
  | 'not_available' // rule 2: windows don't cover the round
  | 'already_booked' // rule 3: overlapping booking (incl. travel buffer)
  | 'daily_loop_cap'; // rule 4

export type AvailabilityCheck =
  { available: true } | { available: false; reason: UnavailableReason };

/**
 * Why (or whether) one caddie can be booked at a club for a tee time: the
 * same 4 rules as the search, reporting the first that fails (in rule order).
 * BE-17 calls this before inserting; the exclusion constraint still guards
 * the race between this check and the insert. BE-20's reassign passes
 * `excludeBookingId` so the booking being moved never counts against the
 * new caddie (overlap or daily cap).
 */
export async function checkCaddieAvailability(
  db: Db,
  caddieId: string,
  clubId: string,
  teeTime: Date,
  { excludeBookingId }: { excludeBookingId?: string } = {},
): Promise<AvailabilityCheck> {
  const club = await loadClub(db, clubId);
  const slot: Slot = { club, teeTime, excludeBookingId };
  const [row] = await db
    .select({
      affiliation: caddieAffiliations.status,
      caddieStatus: caddies.status,
      booked: sql<boolean>`${exists(overlappingBookings(db, slot))}`,
      loops: club.maxLoopsPerCaddiePerDay == null ? sql<number>`0` : loopsThatDay(db, slot),
    })
    .from(caddies)
    .leftJoin(
      caddieAffiliations,
      and(eq(caddieAffiliations.caddieId, caddies.id), eq(caddieAffiliations.clubId, club.id)),
    )
    .where(eq(caddies.id, caddieId));

  const no = (reason: UnavailableReason): AvailabilityCheck => ({ available: false, reason });
  if (!row || row.affiliation !== 'approved') return no('not_on_roster');
  if (row.caddieStatus !== 'active') return no('caddie_inactive');
  const covered = await caddiesWithWindowCovering(
    db,
    club.id,
    teeTime,
    roundEndsAt(teeTime, club.defaultRoundMinutes),
    [caddieId],
  );
  if (!covered.has(caddieId)) return no('not_available');
  if (row.booked) return no('already_booked');
  if (club.maxLoopsPerCaddiePerDay != null && row.loops >= club.maxLoopsPerCaddiePerDay) {
    return no('daily_loop_cap');
  }
  return { available: true };
}
