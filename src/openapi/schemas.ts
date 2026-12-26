import { z } from 'zod';
import {
  availabilitySelectSchema,
  bookingSelectSchema,
  caddieAffiliationSelectSchema,
  caddieSelectSchema,
  clubMembershipSelectSchema,
  clubSelectSchema,
  golferSelectSchema,
  reviewSelectSchema,
  userSelectSchema,
} from '../db/zod.js';
import type { ErrorBody } from '../http/errors.js';
import type { Page } from '../http/pagination.js';
import type { ExpireResult } from '../jobs/booking-expiry.js';
import type { CaddieAffiliationView, ClubAffiliationView } from '../services/affiliations.js';
import type { AvailabilityView, OccurrenceView } from '../services/availability.js';
import type { BookingView } from '../services/bookings.js';
import type { OwnCaddie, PublicCaddie } from '../services/caddies.js';
import type { ClubDay } from '../services/club-bookings.js';
import type { ClubSummary, CreatedClub, PublicClub } from '../services/clubs.js';
import type { DeviceTokenView } from '../services/device-tokens.js';
import type { GolferView } from '../services/golfers.js';
import type { HealthStatus } from '../services/health.js';
import type { MeResponse } from '../services/me.js';
import type { ClubMembershipView, GolferMembershipView } from '../services/memberships.js';
import type { CaddieReviewView, ReviewView } from '../services/reviews.js';
import type { AvailableCaddiesPage } from '../services/search.js';

// Response schemas (BE-25), for the OpenAPI spec and the clients generated
// from it. They are documentation only: no route validates its response.
//
// Each one is pinned to the TypeScript type its handler actually sends (the
// service's view type) by the Same<> checks at the bottom, so a view that
// gains, loses or retypes a field fails `npm run typecheck` until its schema
// follows. Dates are sent as ISO 8601 strings; zod-to-openapi already renders
// z.date() as `string, format: date-time`, and Json<> maps Date to string on
// both sides of each check.
//
// `.meta({ id })` names the schema as a reusable component
// (#/components/schemas/<id>); zod-to-openapi reads Zod 4's own metadata.

// ---- Shared ----

/** `{ error: { code, message, details? } }`: every 4xx/5xx body (see AppError). */
export const errorResponse = z
  .object({
    error: z.object({
      code: z.string().describe('Stable machine-readable code, e.g. `booking_not_found`'),
      message: z.string().describe('Human-readable explanation; may change'),
      details: z
        .unknown()
        .optional()
        .describe(
          'Extra context. For `validation_failed`: an array of { source, field, message, code }',
        ),
    }),
  })
  .meta({ id: 'Error' });

const pageInfo = z
  .object({
    limit: z.number().int(),
    offset: z.number().int(),
    nextOffset: z.number().int().nullable().describe('Offset of the next page; null on the last'),
  })
  .meta({ id: 'PageInfo' });

/** `{ items, page }` from toPage(). */
const pageOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), page: pageInfo });

const itemsOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

export const healthResponse = z
  .object({ status: z.literal('ok'), uptimeSeconds: z.number().int() })
  .meta({ id: 'Health' });

// ---- Profiles and clubs ----

const golferRef = z.object({ id: z.uuid(), name: z.string(), photoUrl: z.string().nullable() });

export const golfer = golferSelectSchema
  .extend({ favoriteCaddieIds: z.array(z.uuid()) })
  .meta({ id: 'Golfer' });

export const favoritesResponse = z
  .object({ favoriteCaddieIds: z.array(z.uuid()) })
  .meta({ id: 'FavoriteCaddies' });

// BE-27: who sees a caddie's birth date. `Caddie` (the caddie themself,
// operators) and `ClubAffiliationView.caddie` (club admins) carry `birthDate`;
// every golfer-facing shape (`PublicCaddie`, `AvailableCaddie`,
// `BookingView.caddie`) carries only `age`.

const age = z
  .number()
  .int()
  .nullable()
  .describe('Whole years, computed from the birth date today; null without one');
const caddieBirthDate = z.iso.date().nullable().describe('YYYY-MM-DD');
const caddieHandicap = z.number().nullable().describe('Handicap index, -10.0 (a +10) to 54.0');
const caddieTrainedAt = z
  .string()
  .nullable()
  .describe('Where the caddie was trained. Set only by Condor operators');
const publicCaddieExtras = { age, handicap: caddieHandicap, trainedAt: caddieTrainedAt };

/** The caller's own caddie profile, as stored, plus age. */
export const caddie = caddieSelectSchema
  .extend({ birthDate: caddieBirthDate, ...publicCaddieExtras })
  .meta({ id: 'Caddie' });

export const publicCaddie = caddieSelectSchema
  .pick({
    id: true,
    name: true,
    photoUrl: true,
    bio: true,
    yearsExperience: true,
    ratingAvg: true,
    ratingCount: true,
  })
  .extend(publicCaddieExtras)
  .meta({ id: 'PublicCaddie' });

/** The caller's own club, with its booking rules. */
export const club = clubSelectSchema.meta({ id: 'Club' });

export const publicClub = clubSelectSchema
  .pick({
    id: true,
    name: true,
    address: true,
    zipcode: true,
    timezone: true,
    logoUrl: true,
    caddieResponseWindowMinutes: true,
    defaultRoundMinutes: true,
    firstTeeMinutes: true,
    lastTeeMinutes: true,
    teeIntervalMinutes: true,
  })
  .meta({ id: 'PublicClub' });

/** A club in GET /clubs results: no booking rules or login. */
export const clubSummary = clubSelectSchema
  .pick({ id: true, name: true, address: true, zipcode: true, logoUrl: true })
  .meta({ id: 'ClubSummary' });

export const clubSummaryPage = pageOf(clubSummary).meta({ id: 'ClubSummaryPage' });

export const createdClub = z
  .object({
    club,
    login: z.object({ userId: z.uuid(), firebaseUid: z.string(), email: z.email() }),
    passwordSetupLink: z
      .string()
      .nullable()
      .describe('One-time link for the club to set its password; null if it could not be made'),
  })
  .meta({ id: 'CreatedClub' });

export const meResponse = z
  .object({
    user: userSelectSchema.pick({
      id: true,
      email: true,
      phone: true,
      createdAt: true,
      updatedAt: true,
    }),
    roles: z
      .array(z.enum(['caddie', 'club', 'golfer', 'operator']))
      .describe('Sorted. One per profile held, plus `operator` from the Firebase custom claim'),
    golfer: golfer.nullable(),
    caddie: caddie.nullable(),
    club: club.nullable(),
  })
  .meta({ id: 'Me' });

export const deviceToken = z
  .object({
    token: z.string(),
    platform: z.enum(['ios', 'android', 'web']),
    lastSeenAt: z.date(),
    createdAt: z.date(),
  })
  .meta({ id: 'DeviceToken' });
export const deviceTokenList = itemsOf(deviceToken).meta({ id: 'DeviceTokenList' });

// ---- Memberships and affiliations ----

export const clubMembership = clubMembershipSelectSchema.meta({ id: 'ClubMembership' });

export const clubMembershipView = clubMembershipSelectSchema
  .extend({
    golfer: z.object({
      id: z.uuid(),
      name: z.string(),
      handicap: z.number().nullable(),
      photoUrl: z.string().nullable(),
    }),
  })
  .meta({ id: 'ClubMembershipView' });
export const clubMembershipPage = pageOf(clubMembershipView).meta({ id: 'ClubMembershipPage' });

export const golferMembershipView = clubMembershipSelectSchema
  .extend({
    club: z.object({ id: z.uuid(), name: z.string(), logoUrl: z.string().nullable() }),
  })
  .meta({ id: 'GolferMembershipView' });
export const golferMembershipPage = pageOf(golferMembershipView).meta({
  id: 'GolferMembershipPage',
});

const affiliationFields = caddieAffiliationSelectSchema.pick({
  id: true,
  caddieId: true,
  clubId: true,
  status: true,
  level: true,
  suggestedRateCents: true,
  loopsCompleted: true,
  createdAt: true,
  updatedAt: true,
});

export const caddieAffiliationView = affiliationFields
  .extend({
    club: z.object({
      id: z.uuid(),
      name: z.string(),
      logoUrl: z.string().nullable(),
      timezone: z.string(),
    }),
  })
  .meta({ id: 'CaddieAffiliationView' });
export const caddieAffiliationPage = pageOf(caddieAffiliationView).meta({
  id: 'CaddieAffiliationPage',
});

export const clubAffiliationView = affiliationFields
  .extend({
    caddie: caddieSelectSchema
      .pick({
        id: true,
        name: true,
        photoUrl: true,
        bio: true,
        yearsExperience: true,
        ratingAvg: true,
        ratingCount: true,
        status: true,
      })
      .extend({
        birthDate: caddieBirthDate.describe(
          'YYYY-MM-DD. Shown to the club while the caddie is pending or approved; null once removed',
        ),
        ...publicCaddieExtras,
      }),
  })
  .meta({ id: 'ClubAffiliationView' });
export const clubAffiliationPage = pageOf(clubAffiliationView).meta({ id: 'ClubAffiliationPage' });

// ---- Availability and search ----

export const availabilityView = availabilitySelectSchema
  .extend({ club: z.object({ id: z.uuid(), name: z.string(), timezone: z.string() }) })
  .meta({ id: 'Availability' });
export const availabilityPage = pageOf(availabilityView).meta({ id: 'AvailabilityPage' });

export const occurrence = z
  .object({
    availabilityId: z.uuid(),
    clubId: z.uuid(),
    timezone: z.string(),
    startAt: z.date(),
    endAt: z.date(),
  })
  .meta({ id: 'AvailabilityOccurrence' });
export const occurrenceList = itemsOf(occurrence).meta({ id: 'AvailabilityOccurrenceList' });

export const availableCaddie = z
  .object({
    id: z.uuid(),
    name: z.string(),
    photoUrl: z.string().nullable(),
    yearsExperience: z.number().int(),
    level: z.string().nullable().describe('Club-defined level at this club (A, B, honor…)'),
    ratingAvg: z.number(),
    ratingCount: z.number().int(),
    ...publicCaddieExtras,
    loopsAtClub: z.number().int(),
    suggestedRateCents: z.number().int().nullable(),
    favorite: z.boolean().describe('In the golfer’s favorites'),
    loopedWithYou: z.boolean().describe('Has completed a loop with this golfer before'),
  })
  .meta({ id: 'AvailableCaddie' });

export const availableCaddiesPage = pageOf(availableCaddie)
  .extend({
    teeTime: z.date(),
    roundEndsAt: z.date().describe('Tee time + the club’s default round length'),
  })
  .meta({ id: 'AvailableCaddiesPage' });

// ---- Bookings ----

/** The stored booking row, as POST /bookings returns it. */
export const booking = bookingSelectSchema.meta({ id: 'Booking' });

export const bookingView = bookingSelectSchema
  .extend({
    club: z.object({
      id: z.uuid(),
      name: z.string(),
      timezone: z.string(),
      logoUrl: z.string().nullable(),
    }),
    caddie: golferRef.extend(publicCaddieExtras),
    golfer: golferRef,
  })
  .meta({ id: 'BookingView' });
export const bookingPage = pageOf(bookingView).meta({ id: 'BookingPage' });

export const clubDay = z
  .object({
    date: z.iso.date(),
    timezone: z.string(),
    start: z.date().describe('Start of that local day, as an instant'),
    end: z.date().describe('End (exclusive) of that local day; 23h or 25h on DST days'),
    items: z.array(bookingView).describe('Earliest tee time first'),
  })
  .meta({ id: 'ClubDay' });

export const reviewView = reviewSelectSchema
  .pick({ id: true, bookingId: true, author: true, rating: true, comment: true, createdAt: true })
  .meta({ id: 'Review' });

export const caddieReviewView = z
  .object({
    id: z.uuid(),
    rating: z.number().int(),
    comment: z.string().nullable(),
    createdAt: z.date(),
    reviewer: golferRef,
  })
  .meta({ id: 'CaddieReview' });
export const caddieReviewPage = pageOf(caddieReviewView).meta({ id: 'CaddieReviewPage' });

// ---- Jobs ----

export const expireResult = z
  .object({
    bookingId: z.uuid(),
    outcome: z.enum(['declined', 'already_declined', 'skipped', 'stale', 'not_found']),
    status: z
      .string()
      .optional()
      .describe('The booking’s status afterwards (absent for not_found), e.g. `declined`'),
  })
  .meta({ id: 'ExpireBookingResult' });

// ---- Drift checks: each schema's output must equal what its handler sends ----

/** The JSON a value turns into (Dates become strings). */
type Json<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Json<U>[]
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Check<S extends z.ZodType, T> = Same<Json<z.output<S>>, Json<T>>;
const pinned = <T extends true>(): T | undefined => undefined;

pinned<Check<typeof errorResponse, ErrorBody>>();
pinned<Check<typeof healthResponse, HealthStatus>>();
pinned<Check<typeof golfer, GolferView>>();
pinned<Check<typeof caddie, OwnCaddie>>();
pinned<Check<typeof publicCaddie, PublicCaddie>>();
pinned<Check<typeof publicClub, PublicClub>>();
pinned<Check<typeof clubSummaryPage, Page<ClubSummary>>>();
pinned<Check<typeof createdClub, CreatedClub>>();
pinned<Check<typeof meResponse, MeResponse>>();
pinned<Check<typeof deviceToken, DeviceTokenView>>();
pinned<Check<typeof clubMembershipPage, Page<ClubMembershipView>>>();
pinned<Check<typeof golferMembershipPage, Page<GolferMembershipView>>>();
pinned<Check<typeof caddieAffiliationPage, Page<CaddieAffiliationView>>>();
pinned<Check<typeof clubAffiliationPage, Page<ClubAffiliationView>>>();
pinned<Check<typeof availabilityPage, Page<AvailabilityView>>>();
pinned<Check<typeof occurrence, OccurrenceView>>();
pinned<Check<typeof availableCaddiesPage, AvailableCaddiesPage>>();
pinned<Check<typeof bookingPage, Page<BookingView>>>();
pinned<Check<typeof clubDay, ClubDay>>();
pinned<Check<typeof reviewView, ReviewView>>();
pinned<Check<typeof caddieReviewPage, Page<CaddieReviewView>>>();
pinned<Check<typeof expireResult, ExpireResult>>();
