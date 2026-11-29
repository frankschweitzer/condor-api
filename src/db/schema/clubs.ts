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
    ...timestamps,
  },
  (t) => [
    check('clubs_response_window_positive', sql`${t.caddieResponseWindowMinutes} > 0`),
    check('clubs_default_round_positive', sql`${t.defaultRoundMinutes} > 0`),
    check('clubs_max_loops_positive', sql`${t.maxLoopsPerCaddiePerDay} > 0`),
  ],
);
