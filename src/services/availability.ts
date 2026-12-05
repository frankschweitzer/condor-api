import { and, asc, eq, gt, inArray, isNotNull, lt, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { availabilities, clubs } from '../db/schema/index.js';
import { availabilityInsertSchema, type Availability } from '../db/zod.js';
import { NotFoundError, UnprocessableError } from '../http/errors.js';
import { fetchLimit, pageQuery, toPage, type Page } from '../http/pagination.js';
import { assertApprovedAffiliation } from './affiliations.js';
import {
  expandWindow,
  localWeekday,
  parseRRule,
  RRuleError,
  windowsCover,
  type AvailabilityWindow,
} from './recurrence.js';

// Caddie availability windows (BE-15). Per caddie, per club: a caddie may
// publish windows only at clubs where their affiliation is approved, and
// windows at different clubs may overlap (bookings prevent double-booking).
//
// Times: start_at / end_at are instants (timestamptz, sent with a Z or ±hh:mm
// offset, returned in UTC). A recurring window's start_at is also its first
// occurrence; the RRULE is evaluated in the club's timezone (clubs.timezone),
// so every occurrence starts at start_at's wall-clock time there, across DST.
// See recurrence.ts for the supported RRULE subset.

/** A single window (or each occurrence of a recurring one) lasts at most a day. */
export const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Widest range GET /caddies/me/availability/occurrences expands at once. */
export const MAX_OCCURRENCE_RANGE_DAYS = 62;

// ---- Request schemas ----

/** An instant with an explicit offset (`Z` or `±hh:mm`); never a bare local time. */
const instant = z.iso
  .datetime({ offset: true })
  .transform((s) => new Date(s))
  .describe('ISO 8601 date-time with Z or a UTC offset, e.g. 2027-03-06T07:00:00-05:00');

/** BE-6's RRULE shape check, plus a full parse against the supported subset. */
const recurrenceRule = availabilityInsertSchema.shape.recurrenceRule.superRefine((value, ctx) => {
  if (value == null) return;
  try {
    parseRRule(value);
  } catch (err) {
    if (!(err instanceof RRuleError)) throw err;
    ctx.addIssue({ code: 'custom', message: err.message });
  }
});

/** Body of POST /caddies/me/availability. Omit recurrenceRule for a one-off window. */
export const createAvailabilityInput = z
  .object({
    clubId: z.uuid(),
    startAt: instant,
    endAt: instant,
    recurrenceRule: recurrenceRule.transform((v) => v ?? null),
  })
  .strict();

/**
 * Body of PATCH /caddies/me/availability/{id}. The club can't change (delete
 * and recreate instead); recurrenceRule: null turns a recurring window into a
 * one-off.
 */
export const updateAvailabilityInput = z
  .object({ startAt: instant.optional(), endAt: instant.optional(), recurrenceRule })
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'Provide at least one field to update',
  });

/** ?clubId=&limit=&offset= for GET /caddies/me/availability. */
export const listAvailabilityQuery = pageQuery.extend({ clubId: z.uuid().optional() });

/** ?from=&to=&clubId= for GET /caddies/me/availability/occurrences. */
export const occurrencesQuery = z
  .object({ from: instant, to: instant, clubId: z.uuid().optional() })
  .superRefine(({ from, to }, ctx) => {
    if (!(from instanceof Date) || !(to instanceof Date)) return; // already reported
    if (to <= from) {
      ctx.addIssue({ code: 'custom', message: 'to must be after from', path: ['to'] });
    } else if (to.getTime() - from.getTime() > MAX_OCCURRENCE_RANGE_DAYS * 86_400_000) {
      ctx.addIssue({
        code: 'custom',
        message: `The range can be at most ${MAX_OCCURRENCE_RANGE_DAYS} days`,
        path: ['to'],
      });
    }
  });

export type CreateAvailabilityInput = z.output<typeof createAvailabilityInput>;
export type UpdateAvailabilityInput = z.output<typeof updateAvailabilityInput>;
export type ListAvailabilityQuery = z.output<typeof listAvailabilityQuery>;
export type OccurrencesQuery = z.output<typeof occurrencesQuery>;

// ---- Views ----

/** A window as its caddie sees it, with the club whose timezone the RRULE uses. */
export type AvailabilityView = Availability & {
  club: { id: string; name: string; timezone: string };
};

/** One concrete occurrence of a window (a one-off window is its own occurrence). */
export interface OccurrenceView {
  availabilityId: string;
  clubId: string;
  timezone: string;
  startAt: Date;
  endAt: Date;
}

const viewColumns = {
  id: availabilities.id,
  caddieId: availabilities.caddieId,
  clubId: availabilities.clubId,
  startAt: availabilities.startAt,
  endAt: availabilities.endAt,
  recurrenceRule: availabilities.recurrenceRule,
  createdAt: availabilities.createdAt,
  updatedAt: availabilities.updatedAt,
  club: { id: clubs.id, name: clubs.name, timezone: clubs.timezone },
};

function viewQuery(db: Db, where: SQL | undefined) {
  return db
    .select(viewColumns)
    .from(availabilities)
    .innerJoin(clubs, eq(clubs.id, availabilities.clubId))
    .where(where);
}

const notFound = () =>
  new NotFoundError('Availability window not found', { code: 'availability_not_found' });

async function ownView(db: Db, caddieId: string, id: string): Promise<AvailabilityView> {
  const [row] = await viewQuery(
    db,
    and(eq(availabilities.id, id), eq(availabilities.caddieId, caddieId)),
  );
  if (!row) throw notFound();
  return row;
}

// ---- Window rules that need the club's timezone or the clock (422) ----

/**
 * 422 `invalid_window`, `window_in_past` or `invalid_recurrence` when a window's
 * values don't make sense together. Shape errors are 400s from the schemas above.
 */
export function checkWindow(window: AvailabilityWindow, timeZone: string, now = new Date()): void {
  const { startAt, endAt, recurrenceRule: rrule } = window;
  if (endAt <= startAt) {
    throw new UnprocessableError('endAt must be after startAt', { code: 'invalid_window' });
  }
  if (endAt.getTime() - startAt.getTime() > MAX_WINDOW_MS) {
    throw new UnprocessableError(
      'A window can last at most 24 hours; use recurrenceRule for repeating days',
      { code: 'invalid_window' },
    );
  }
  if (rrule === null) {
    if (endAt <= now) {
      throw new UnprocessableError('This window has already ended', { code: 'window_in_past' });
    }
    return;
  }
  const rule = parseRRule(rrule);
  const weekday = localWeekday(startAt, timeZone);
  if (rule.byDay && !rule.byDay.includes(weekday)) {
    // RFC 5545 counts DTSTART as the first occurrence, so it must match the
    // rule. A mismatch is usually a timezone slip: say what we saw.
    throw new UnprocessableError(
      `startAt is a ${weekday} in ${timeZone}, which isn't in BYDAY; startAt must be the first occurrence`,
      { code: 'invalid_recurrence', details: { timezone: timeZone, weekday, byDay: rule.byDay } },
    );
  }
  if (rule.until?.kind === 'datetime' && rule.until.at < startAt) {
    throw new UnprocessableError('UNTIL is before startAt, so the window never occurs', {
      code: 'invalid_recurrence',
    });
  }
}

async function clubTimezone(db: Db, clubId: string): Promise<string> {
  const club = await db.query.clubs.findFirst({
    where: eq(clubs.id, clubId),
    columns: { timezone: true },
  });
  if (!club) throw new NotFoundError('Club not found', { code: 'club_not_found' });
  return club.timezone;
}

// ---- Caddie CRUD ----

/** The caller's windows (optionally at one club), by start then id. Paginated. */
export async function listMyAvailability(
  db: Db,
  caddieId: string,
  q: ListAvailabilityQuery,
): Promise<Page<AvailabilityView>> {
  const rows = await viewQuery(
    db,
    and(
      eq(availabilities.caddieId, caddieId),
      q.clubId ? eq(availabilities.clubId, q.clubId) : undefined,
    ),
  )
    .orderBy(asc(availabilities.startAt), asc(availabilities.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(rows, q);
}

/**
 * Publish a window at a club. 404 `club_not_found`; 409
 * `affiliation_not_approved` unless the caddie is on the club's roster; 422 per
 * checkWindow.
 */
export async function createAvailability(
  db: Db,
  caddieId: string,
  input: CreateAvailabilityInput,
): Promise<AvailabilityView> {
  const timeZone = await clubTimezone(db, input.clubId);
  await assertApprovedAffiliation(db, caddieId, input.clubId);
  checkWindow(input, timeZone);
  const [row] = await db
    .insert(availabilities)
    .values({ caddieId, ...input })
    .returning({ id: availabilities.id });
  return ownView(db, caddieId, row!.id);
}

/**
 * Change a window's times or recurrence. The merged window is checked as a
 * whole. 404 `availability_not_found` for another caddie's window; 409
 * `affiliation_not_approved` if the caddie has since left the roster.
 */
export async function updateAvailability(
  db: Db,
  caddieId: string,
  id: string,
  input: UpdateAvailabilityInput,
): Promise<AvailabilityView> {
  const current = await ownView(db, caddieId, id);
  const next: AvailabilityWindow = {
    startAt: input.startAt ?? current.startAt,
    endAt: input.endAt ?? current.endAt,
    recurrenceRule:
      input.recurrenceRule === undefined ? current.recurrenceRule : input.recurrenceRule,
  };
  await assertApprovedAffiliation(db, caddieId, current.clubId);
  checkWindow(next, current.club.timezone);
  await db
    .update(availabilities)
    .set(next)
    .where(and(eq(availabilities.id, id), eq(availabilities.caddieId, caddieId)));
  return ownView(db, caddieId, id);
}

/** Delete a window. Allowed whatever the affiliation status, so caddies can tidy up. */
export async function deleteAvailability(db: Db, caddieId: string, id: string): Promise<void> {
  const deleted = await db
    .delete(availabilities)
    .where(and(eq(availabilities.id, id), eq(availabilities.caddieId, caddieId)))
    .returning({ id: availabilities.id });
  if (deleted.length === 0) throw notFound();
}

/** The caller's windows expanded into concrete occurrences overlapping [from, to). */
export async function listMyOccurrences(
  db: Db,
  caddieId: string,
  q: OccurrencesQuery,
): Promise<{ items: OccurrenceView[] }> {
  const rows = await candidateWindows(
    db,
    and(
      eq(availabilities.caddieId, caddieId),
      q.clubId ? eq(availabilities.clubId, q.clubId) : undefined,
    ),
    q.from,
    q.to,
  );
  const items = rows
    .flatMap((w) =>
      expandWindow(w, w.timezone, q.from, q.to).map((o) => ({
        availabilityId: w.id,
        clubId: w.clubId,
        timezone: w.timezone,
        ...o,
      })),
    )
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.clubId.localeCompare(b.clubId));
  return { items };
}

// ---- For search (BE-16): availability rule 2 ----

/**
 * Windows that could have an occurrence overlapping [from, to): any recurring
 * window that started before `to`, and one-off windows that overlap. Uses
 * availabilities_club_start_idx / availabilities_caddie_club_start_idx.
 */
function candidateWindows(db: Db, where: SQL | undefined, from: Date, to: Date) {
  return db
    .select({
      id: availabilities.id,
      caddieId: availabilities.caddieId,
      clubId: availabilities.clubId,
      startAt: availabilities.startAt,
      endAt: availabilities.endAt,
      recurrenceRule: availabilities.recurrenceRule,
      timezone: clubs.timezone,
    })
    .from(availabilities)
    .innerJoin(clubs, eq(clubs.id, availabilities.clubId))
    .where(
      and(
        where,
        lt(availabilities.startAt, to),
        or(isNotNull(availabilities.recurrenceRule), gt(availabilities.endAt, from)),
      ),
    );
}

/**
 * Availability rule 2, batched for a club's caddie list: which caddies have
 * windows at `clubId` that together cover all of [start, end)? (For a tee time
 * T: start = T, end = T + clubs.default_round_minutes.) Recurring windows are
 * expanded in the club's timezone; adjacent windows join up.
 *
 * Only rule 2: callers still check the approved affiliation and active caddie
 * (rule 1), overlapping bookings (rule 3) and the daily loop cap (rule 4).
 * Pass `caddieIds` to limit the query to known candidates.
 */
export async function caddiesWithWindowCovering(
  db: Db,
  clubId: string,
  start: Date,
  end: Date,
  caddieIds?: string[],
): Promise<Set<string>> {
  if (caddieIds?.length === 0) return new Set();
  const rows = await candidateWindows(
    db,
    and(
      eq(availabilities.clubId, clubId),
      caddieIds ? inArray(availabilities.caddieId, caddieIds) : undefined,
    ),
    start,
    end,
  );
  const byCaddie = new Map<string, typeof rows>();
  for (const row of rows) byCaddie.set(row.caddieId, [...(byCaddie.get(row.caddieId) ?? []), row]);
  const covered = new Set<string>();
  for (const [caddieId, windows] of byCaddie) {
    if (windowsCover(windows, windows[0]!.timezone, start, end)) covered.add(caddieId);
  }
  return covered;
}

/** Single-caddie form of caddiesWithWindowCovering. */
export async function hasWindowCovering(
  db: Db,
  caddieId: string,
  clubId: string,
  start: Date,
  end: Date,
): Promise<boolean> {
  return (await caddiesWithWindowCovering(db, clubId, start, end, [caddieId])).has(caddieId);
}
