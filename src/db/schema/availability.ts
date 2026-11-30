import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { id, timestamps } from './columns.js';

/**
 * A window when a caddie can loop at one club (availability is per caddie,
 * per club). Windows may overlap, including at different clubs: double-booking
 * is prevented on bookings (bookings_no_caddie_overlap), not here.
 *
 * Recurrence: [start_at, end_at) is the first occurrence. When recurrence_rule
 * is set (an RFC 5545 RRULE body without DTSTART, e.g.
 * `FREQ=WEEKLY;BYDAY=SA,SU;UNTIL=20270401T000000Z`), the API expands it with
 * start_at as DTSTART and (end_at - start_at) as each occurrence's length, in
 * the club's timezone so local times survive DST. Nothing is materialised.
 *
 * The caddie must hold an approved affiliation with the club; that's enforced
 * in the service layer, not by a foreign key.
 *
 * Restrict on delete, like affiliations and bookings: caddies and clubs are
 * retired via status, not deleted.
 */
export const availabilities = pgTable(
  'availabilities',
  {
    id: id(),
    caddieId: uuid()
      .notNull()
      .references(() => caddies.id, { onDelete: 'restrict' }),
    clubId: uuid()
      .notNull()
      .references(() => clubs.id, { onDelete: 'restrict' }),
    startAt: timestamp({ withTimezone: true }).notNull(),
    endAt: timestamp({ withTimezone: true }).notNull(),
    recurrenceRule: text(), // null = one-off window
    ...timestamps,
  },
  (t) => [
    check('availabilities_end_after_start', sql`${t.endAt} > ${t.startAt}`),
    // A caddie's own windows (PUT /caddies/me/availability), per club.
    index('availabilities_caddie_club_start_idx').on(t.caddieId, t.clubId, t.startAt),
    // Availability rule 2: windows at club C that could cover tee time T
    // (club_id = C and start_at <= T; recurring rows are then expanded).
    index('availabilities_club_start_idx').on(t.clubId, t.startAt),
  ],
);
