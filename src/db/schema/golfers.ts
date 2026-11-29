import { sql } from 'drizzle-orm';
import {
  check,
  index,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { id, timestamps } from './columns.js';
import { users } from './users.js';

export const golfers = pgTable(
  'golfers',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .unique('golfers_user_id_unique')
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    zipcode: text().notNull(),
    // Handicap index: one decimal, +10.0 (stored -10.0) to 54.0.
    handicap: numeric({ precision: 3, scale: 1, mode: 'number' }),
    homeClubId: uuid().references(() => clubs.id, { onDelete: 'set null' }),
    photoUrl: text(),
    ...timestamps,
  },
  (t) => [
    check('golfers_handicap_range', sql`${t.handicap} between -10 and 54`),
    index('golfers_home_club_id_idx').on(t.homeClubId),
  ],
);

/** Golfer.favorite_caddie_ids from the design doc, as a join table. */
export const golferFavoriteCaddies = pgTable(
  'golfer_favorite_caddies',
  {
    golferId: uuid()
      .notNull()
      .references(() => golfers.id, { onDelete: 'cascade' }),
    caddieId: uuid()
      .notNull()
      .references(() => caddies.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.golferId, t.caddieId] }),
    // PK covers lookups by golfer; this one covers "who favorited this caddie".
    index('golfer_favorite_caddies_caddie_id_idx').on(t.caddieId),
  ],
);
