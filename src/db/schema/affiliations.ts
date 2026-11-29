import { sql } from 'drizzle-orm';
import { check, index, integer, pgEnum, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { id, timestamps } from './columns.js';

export const caddieAffiliationStatus = pgEnum('caddie_affiliation_status', [
  'pending',
  'approved',
  'removed',
]);

/**
 * Caddie ↔ club roster entry. A caddie applies (`pending`) and the club
 * approves or removes. A caddie is bookable at a club only when this row is
 * `approved` AND caddies.status is `active`. Restrict on delete: affiliations
 * are history, so caddies and clubs are retired via status, not deleted.
 */
export const caddieAffiliations = pgTable(
  'caddie_affiliations',
  {
    id: id(),
    caddieId: uuid()
      .notNull()
      .references(() => caddies.id, { onDelete: 'restrict' }),
    clubId: uuid()
      .notNull()
      .references(() => clubs.id, { onDelete: 'restrict' }),
    level: text(), // club-defined, e.g. A, B, honor
    status: caddieAffiliationStatus().notNull().default('pending'),
    // Set by the caddie, per club (may come after applying). Shown to golfers before they request.
    suggestedRateCents: integer(), // null until the caddie sets one
    loopsCompleted: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [
    // Leading caddie_id also serves "my clubs" lookups.
    unique('caddie_affiliations_caddie_club_unique').on(t.caddieId, t.clubId),
    index('caddie_affiliations_club_id_idx').on(t.clubId),
    check('caddie_affiliations_rate_nonnegative', sql`${t.suggestedRateCents} >= 0`),
    check('caddie_affiliations_loops_nonnegative', sql`${t.loopsCompleted} >= 0`),
  ],
);
