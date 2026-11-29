import { sql } from 'drizzle-orm';
import { check, integer, numeric, pgEnum, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './columns.js';
import { users } from './users.js';

export const caddieStatus = pgEnum('caddie_status', ['active', 'inactive', 'suspended']);

export const caddies = pgTable(
  'caddies',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .unique('caddies_user_id_unique')
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    phone: text(),
    photoUrl: text(),
    bio: text(),
    yearsExperience: integer().notNull().default(0),
    // Denormalized from reviews (BE-22).
    ratingAvg: numeric({ precision: 3, scale: 2, mode: 'number' }).notNull().default(0),
    ratingCount: integer().notNull().default(0),
    status: caddieStatus().notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    check('caddies_years_experience_nonnegative', sql`${t.yearsExperience} >= 0`),
    check('caddies_rating_avg_range', sql`${t.ratingAvg} between 0 and 5`),
    check('caddies_rating_count_nonnegative', sql`${t.ratingCount} >= 0`),
  ],
);
