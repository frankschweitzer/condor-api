import { sql } from 'drizzle-orm';
import { check, date, integer, numeric, pgEnum, pgTable, text, uuid } from 'drizzle-orm/pg-core';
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
    photoUrl: text(),
    bio: text(),
    yearsExperience: integer().notNull().default(0),
    // Denormalized from reviews (BE-22).
    ratingAvg: numeric({ precision: 3, scale: 2, mode: 'number' }).notNull().default(0),
    ratingCount: integer().notNull().default(0),
    status: caddieStatus().notNull().default('active'),
    // BE-27. Golfers never see birth_date, only the age computed from it.
    birthDate: date({ mode: 'string' }),
    // Handicap index, exactly like golfers.handicap.
    handicap: numeric({ precision: 3, scale: 1, mode: 'number' }),
    // Where the caddie was trained (free text, may be a club not on Condor).
    // Set only by Condor operators (PATCH /internal/caddies/{id}).
    trainedAt: text(),
    ...timestamps,
  },
  (t) => [
    check('caddies_years_experience_nonnegative', sql`${t.yearsExperience} >= 0`),
    check('caddies_rating_avg_range', sql`${t.ratingAvg} between 0 and 5`),
    check('caddies_rating_count_nonnegative', sql`${t.ratingCount} >= 0`),
    // At least 14 years old. current_date is checked on write only, which is
    // all this needs: a valid birth date stays valid as time passes.
    check(
      'caddies_birth_date_range',
      sql`${t.birthDate} between date '1900-01-01' and current_date - interval '14 years'`,
    ),
    check('caddies_handicap_range', sql`${t.handicap} between -10 and 54`),
    check('caddies_trained_at_length', sql`char_length(${t.trainedAt}) between 1 and 120`),
  ],
);
