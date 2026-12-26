import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './columns.js';
import { users } from './users.js';

export const clubs = pgTable(
  'clubs',
  {
    id: id(),
    // The club's single login (no separate staff accounts yet). Restrict, not
    // cascade: deleting a login must never silently delete a club and its history.
    userId: uuid()
      .notNull()
      .unique('clubs_user_id_unique')
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text().notNull(),
    address: text().notNull(),
    zipcode: text().notNull(),
    timezone: text().notNull(), // IANA, e.g. America/Los_Angeles
    logoUrl: text(),
    // How long a caddie has to accept before the request expires.
    caddieResponseWindowMinutes: integer().notNull().default(120),
    defaultRoundMinutes: integer().notNull().default(270),
    maxLoopsPerCaddiePerDay: integer(), // null = no limit
    // Tee times golfers can book (BE-28): every tee_interval_minutes from the
    // first tee to the last, same every day. Minutes after local midnight, wall
    // clock. Checked when a booking is created, never against existing ones.
    firstTeeMinutes: integer().notNull().default(480), // 8:00 AM
    lastTeeMinutes: integer().notNull().default(960), // 4:00 PM
    teeIntervalMinutes: integer().notNull().default(10),
    ...timestamps,
  },
  (t) => [
    check('clubs_response_window_positive', sql`${t.caddieResponseWindowMinutes} > 0`),
    check('clubs_default_round_positive', sql`${t.defaultRoundMinutes} > 0`),
    check('clubs_max_loops_positive', sql`${t.maxLoopsPerCaddiePerDay} > 0`),
    check('clubs_first_tee_range', sql`${t.firstTeeMinutes} between 0 and 1439`),
    check('clubs_last_tee_range', sql`${t.lastTeeMinutes} between 0 and 1439`),
    // The errorHandler turns a violation of this one into a 422 (isTeeTimesInverted).
    check('clubs_last_tee_not_before_first', sql`${t.lastTeeMinutes} >= ${t.firstTeeMinutes}`),
    check('clubs_tee_interval_range', sql`${t.teeIntervalMinutes} between 1 and 60`),
  ],
);
