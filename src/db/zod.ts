import { createInsertSchema, createSelectSchema, createUpdateSchema } from 'drizzle-zod';
import { z } from 'zod';
import {
  availabilities,
  bookings,
  caddieAffiliations,
  caddies,
  clubMemberships,
  clubs,
  golfers,
  reviews,
  users,
} from './schema/index.js';

// Zod schemas derived from the Drizzle tables, with the rules Postgres can't
// express (formats, IANA timezones). Routes build request schemas from these,
// usually with .pick()/.omit() so clients can't set server-owned columns.

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const nonEmpty = (s: z.ZodString) => s.trim().min(1);
const zipcode = (s: z.ZodString) => s.trim().regex(/^\d{5}(-\d{4})?$/, 'Invalid US ZIP code');
const httpUrl = () => z.url({ protocol: /^https?$/ });
const phone = () => z.string().regex(/^\+[1-9]\d{6,14}$/, 'Phone must be E.164, e.g. +14155550123');

/** Handicap index: one decimal, +10.0 (stored -10.0) to 54.0. Golfers and caddies. */
const handicap = (s: z.ZodNumber) => s.min(-10).max(54).multipleOf(0.1);

/** Youngest a caddie can be (caddies_birth_date_range). */
export const MIN_CADDIE_AGE = 15;

/** Whole years from `birthDate` (YYYY-MM-DD) to `today` (UTC calendar day). */
export function ageOn(birthDate: string, today = new Date()): number {
  const [y, m, d] = birthDate.split('-').map(Number) as [number, number, number];
  const ty = today.getUTCFullYear();
  const tm = today.getUTCMonth() + 1;
  const td = today.getUTCDate();
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

const birthDate = () =>
  z.iso
    .date({ abort: true })
    .refine((v) => v >= '1900-01-01', 'Birth date must be on or after 1900-01-01')
    .refine(
      (v) => ageOn(v) >= MIN_CADDIE_AGE,
      `Birth date must be in the past, and at least ${MIN_CADDIE_AGE} years ago`,
    );

/** Columns the database or server owns; omit them from client-facing schemas. */
export const serverOwned = { id: true, createdAt: true, updatedAt: true } as const;

// ---- users ----
const userRefine = { email: () => z.email(), phone };
export const userSelectSchema = createSelectSchema(users);
export const userInsertSchema = createInsertSchema(users, userRefine);
export const userUpdateSchema = createUpdateSchema(users, userRefine);

// ---- clubs ----
/**
 * Bounds for a club's booking rules (minutes / loops). For the first three
 * Postgres only checks > 0; these keep values in a range a caddie program can actually run with.
 */
export const clubRuleBounds = {
  // From 5 minutes to 2 days for a caddie to accept a request.
  caddieResponseWindowMinutes: { min: 5, max: 2880 },
  // From 9 holes at a brisk pace to a very slow 18.
  defaultRoundMinutes: { min: 60, max: 480 },
  // A caddie can carry at most a few loops in one day.
  maxLoopsPerCaddiePerDay: { min: 1, max: 4 },
  // Minutes after local midnight, 0:00 to 23:59 (same bounds in Postgres).
  firstTeeMinutes: { min: 0, max: 1439 },
  lastTeeMinutes: { min: 0, max: 1439 },
  teeIntervalMinutes: { min: 1, max: 60 },
} as const;
const bounded = (key: keyof typeof clubRuleBounds) => (s: z.ZodNumber) =>
  s.int().min(clubRuleBounds[key].min).max(clubRuleBounds[key].max);

const clubRefine = {
  name: nonEmpty,
  address: nonEmpty,
  zipcode,
  timezone: (s: z.ZodString) => s.refine(isTimeZone, 'Invalid IANA timezone'),
  logoUrl: httpUrl,
  caddieResponseWindowMinutes: bounded('caddieResponseWindowMinutes'),
  defaultRoundMinutes: bounded('defaultRoundMinutes'),
  maxLoopsPerCaddiePerDay: bounded('maxLoopsPerCaddiePerDay'),
  firstTeeMinutes: bounded('firstTeeMinutes'),
  lastTeeMinutes: bounded('lastTeeMinutes'),
  teeIntervalMinutes: bounded('teeIntervalMinutes'),
};
export const clubSelectSchema = createSelectSchema(clubs);
export const clubInsertSchema = createInsertSchema(clubs, clubRefine);
export const clubUpdateSchema = createUpdateSchema(clubs, clubRefine);

// ---- golfers ----
const golferRefine = {
  name: nonEmpty,
  zipcode,
  handicap,
  photoUrl: httpUrl,
};
export const golferSelectSchema = createSelectSchema(golfers);
export const golferInsertSchema = createInsertSchema(golfers, golferRefine);
export const golferUpdateSchema = createUpdateSchema(golfers, golferRefine);

// ---- caddies ----
const caddieRefine = {
  name: nonEmpty,
  photoUrl: httpUrl,
  bio: (s: z.ZodString) => s.max(2000),
  yearsExperience: (s: z.ZodNumber) => s.int().min(0).max(80),
  ratingAvg: (s: z.ZodNumber) => s.min(0).max(5),
  ratingCount: (s: z.ZodNumber) => s.int().min(0),
  birthDate,
  handicap,
  trainedAt: (s: z.ZodString) => s.trim().min(1).max(120),
};
export const caddieSelectSchema = createSelectSchema(caddies);
export const caddieInsertSchema = createInsertSchema(caddies, caddieRefine);
export const caddieUpdateSchema = createUpdateSchema(caddies, caddieRefine);

// ---- club_memberships ----
const clubMembershipRefine = {
  memberNumber: (s: z.ZodString) => s.trim().min(1).max(50),
};
export const clubMembershipSelectSchema = createSelectSchema(clubMemberships);
export const clubMembershipInsertSchema = createInsertSchema(clubMemberships, clubMembershipRefine);
export const clubMembershipUpdateSchema = createUpdateSchema(clubMemberships, clubMembershipRefine);

// ---- caddie_affiliations ----
const caddieAffiliationRefine = {
  level: (s: z.ZodString) => s.trim().min(1).max(50),
  suggestedRateCents: (s: z.ZodNumber) => s.int().min(0),
  loopsCompleted: (s: z.ZodNumber) => s.int().min(0),
};
export const caddieAffiliationSelectSchema = createSelectSchema(caddieAffiliations);
export const caddieAffiliationInsertSchema = createInsertSchema(
  caddieAffiliations,
  caddieAffiliationRefine,
);
export const caddieAffiliationUpdateSchema = createUpdateSchema(
  caddieAffiliations,
  caddieAffiliationRefine,
);

// ---- availabilities ----
// recurrence_rule is an RFC 5545 RRULE body (no "RRULE:" prefix, no DTSTART:
// start_at is the DTSTART). Shape check only: FREQ first, then KEY=VALUE parts.
// Full parsing/expansion happens in the availability service.
const rrule = /^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;(?!DTSTART=)[A-Z]+=[A-Za-z0-9,+-]+)*$/;
const availabilityRefine = {
  recurrenceRule: (s: z.ZodString) =>
    s
      .max(500)
      // abort: later refinements (the full parse in services/availability.ts) skip bad shapes.
      .regex(rrule, {
        message: 'recurrence_rule must be an RRULE like FREQ=WEEKLY;BYDAY=SA',
        abort: true,
      }),
};
export const availabilitySelectSchema = createSelectSchema(availabilities);
export const availabilityInsertSchema = createInsertSchema(availabilities, availabilityRefine);
export const availabilityUpdateSchema = createUpdateSchema(availabilities, availabilityRefine);

// ---- bookings ----
// ends_at is computed by the API (tee_time + round length + travel buffer), not
// sent by clients; Postgres enforces ends_at > tee_time (bookings_ends_after_tee_time).
const bookingRefine = {
  players: (s: z.ZodNumber) => s.int().min(1).max(4),
  suggestedRateCents: (s: z.ZodNumber) => s.int().min(0),
  notes: (s: z.ZodString) => s.max(1000),
};
export const bookingSelectSchema = createSelectSchema(bookings);
export const bookingInsertSchema = createInsertSchema(bookings, bookingRefine);
export const bookingUpdateSchema = createUpdateSchema(bookings, bookingRefine);

// ---- reviews ----
const reviewRefine = {
  rating: (s: z.ZodNumber) => s.int().min(1).max(5),
  comment: (s: z.ZodString) => s.max(2000),
};
export const reviewSelectSchema = createSelectSchema(reviews);
export const reviewInsertSchema = createInsertSchema(reviews, reviewRefine);
export const reviewUpdateSchema = createUpdateSchema(reviews, reviewRefine);

export type User = z.infer<typeof userSelectSchema>;
export type Club = z.infer<typeof clubSelectSchema>;
export type Golfer = z.infer<typeof golferSelectSchema>;
export type Caddie = z.infer<typeof caddieSelectSchema>;
export type ClubMembership = z.infer<typeof clubMembershipSelectSchema>;
export type CaddieAffiliation = z.infer<typeof caddieAffiliationSelectSchema>;
export type Availability = z.infer<typeof availabilitySelectSchema>;
export type Booking = z.infer<typeof bookingSelectSchema>;
export type Review = z.infer<typeof reviewSelectSchema>;
