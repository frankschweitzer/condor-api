import { index, pgEnum, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { clubs } from './clubs.js';
import { id, timestamps } from './columns.js';
import { golfers } from './golfers.js';

export const clubMembershipRole = pgEnum('club_membership_role', ['member', 'guest']);
export const clubMembershipStatus = pgEnum('club_membership_status', [
  'pending',
  'active',
  'revoked',
]);

/**
 * Golfer ↔ club. Clubs approve memberships: a row starts `pending`, and only
 * `active` members can search and book. Restrict on delete: a membership is
 * history, so golfers and clubs are retired via status, not deleted.
 */
export const clubMemberships = pgTable(
  'club_memberships',
  {
    id: id(),
    golferId: uuid()
      .notNull()
      .references(() => golfers.id, { onDelete: 'restrict' }),
    clubId: uuid()
      .notNull()
      .references(() => clubs.id, { onDelete: 'restrict' }),
    role: clubMembershipRole().notNull().default('member'),
    memberNumber: text(),
    status: clubMembershipStatus().notNull().default('pending'),
    ...timestamps,
  },
  (t) => [
    // Leading golfer_id also serves "my clubs" lookups.
    unique('club_memberships_golfer_club_unique').on(t.golferId, t.clubId),
    index('club_memberships_club_id_idx').on(t.clubId),
  ],
);
