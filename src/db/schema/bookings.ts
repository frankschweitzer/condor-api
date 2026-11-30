import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { id, timestamps } from './columns.js';
import { golfers } from './golfers.js';

export const bookingStatus = pgEnum('booking_status', [
  'requested',
  'confirmed',
  'declined',
  'cancelled',
  'checked_in',
  'completed',
  'no_show',
]);

/** Statuses that hold the caddie's time. Must match bookings_no_caddie_overlap (0004). */
export const caddieHoldingStatuses = ['requested', 'confirmed', 'checked_in'] as const;

/**
 * One single-bag loop: one golfer, one caddie, one club, one tee time.
 *
 * No double-booking: migration 0004 adds the exclusion constraint
 * `bookings_no_caddie_overlap` on (caddie_id WITH =, tstzrange(tee_time, ends_at) WITH &&)
 * for statuses in caddieHoldingStatuses. drizzle-kit can't express it, so it
 * lives only in that hand-written migration.
 *
 * Restrict on delete: bookings are history, so profiles and clubs are retired
 * via status, not deleted.
 */
export const bookings = pgTable(
  'bookings',
  {
    id: id(),
    clubId: uuid()
      .notNull()
      .references(() => clubs.id, { onDelete: 'restrict' }),
    golferId: uuid()
      .notNull()
      .references(() => golfers.id, { onDelete: 'restrict' }),
    caddieId: uuid()
      .notNull()
      .references(() => caddies.id, { onDelete: 'restrict' }),
    teeTime: timestamp({ withTimezone: true }).notNull(),
    // End of the caddie's hold, set by the API at request time:
    // tee_time + clubs.default_round_minutes + travel buffer. A snapshot, so
    // later changes to the club's round length don't move existing bookings.
    // The booked window is [tee_time, ends_at), so back-to-back loops are allowed.
    endsAt: timestamp({ withTimezone: true }).notNull(),
    players: integer().notNull().default(1), // size of the group; the caddie carries one bag
    status: bookingStatus().notNull().default('requested'),
    // Snapshot of caddie_affiliations.suggested_rate_cents at request time
    // (informational; payments aren't in-app). Null when the caddie had no rate.
    suggestedRateCents: integer(),
    notes: text(),
    // When a `requested` booking lapses to `declined` if the caddie hasn't
    // answered (request time + clubs.caddie_response_window_minutes).
    expiresAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    check('bookings_ends_after_tee_time', sql`${t.endsAt} > ${t.teeTime}`),
    check('bookings_players_range', sql`${t.players} between 1 and 4`),
    check('bookings_rate_nonnegative', sql`${t.suggestedRateCents} >= 0`),
    // Club-day view (GET /clubs/me/bookings?date=) and the caddie / golfer schedules.
    index('bookings_club_tee_time_idx').on(t.clubId, t.teeTime),
    index('bookings_caddie_tee_time_idx').on(t.caddieId, t.teeTime),
    index('bookings_golfer_tee_time_idx').on(t.golferId, t.teeTime),
  ],
);

export const reviewAuthor = pgEnum('review_author', ['golfer', 'caddie']);

/** A rating left after a round, at most one per side per booking. */
export const reviews = pgTable(
  'reviews',
  {
    id: id(),
    bookingId: uuid()
      .notNull()
      .references(() => bookings.id, { onDelete: 'restrict' }),
    author: reviewAuthor().notNull(),
    rating: integer().notNull(),
    comment: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Leading booking_id also serves "reviews for this booking" lookups.
    unique('reviews_booking_author_unique').on(t.bookingId, t.author),
    check('reviews_rating_range', sql`${t.rating} between 1 and 5`),
  ],
);
