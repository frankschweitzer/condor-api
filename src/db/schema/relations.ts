import { relations } from 'drizzle-orm';
import { caddieAffiliations } from './affiliations.js';
import { availabilities } from './availability.js';
import { bookings, reviews } from './bookings.js';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { deviceTokens } from './device-tokens.js';
import { golferFavoriteCaddies, golfers } from './golfers.js';
import { clubMemberships } from './memberships.js';
import { users } from './users.js';

export const usersRelations = relations(users, ({ one, many }) => ({
  golfer: one(golfers),
  caddie: one(caddies),
  club: one(clubs),
  deviceTokens: many(deviceTokens),
}));

export const deviceTokensRelations = relations(deviceTokens, ({ one }) => ({
  user: one(users, { fields: [deviceTokens.userId], references: [users.id] }),
}));

export const clubsRelations = relations(clubs, ({ one, many }) => ({
  user: one(users, { fields: [clubs.userId], references: [users.id] }),
  homeGolfers: many(golfers),
  memberships: many(clubMemberships),
  caddieAffiliations: many(caddieAffiliations),
  availability: many(availabilities),
  bookings: many(bookings),
}));

export const golfersRelations = relations(golfers, ({ one, many }) => ({
  user: one(users, { fields: [golfers.userId], references: [users.id] }),
  homeClub: one(clubs, { fields: [golfers.homeClubId], references: [clubs.id] }),
  favoriteCaddies: many(golferFavoriteCaddies),
  memberships: many(clubMemberships),
  bookings: many(bookings),
}));

export const caddiesRelations = relations(caddies, ({ one, many }) => ({
  user: one(users, { fields: [caddies.userId], references: [users.id] }),
  favoritedBy: many(golferFavoriteCaddies),
  affiliations: many(caddieAffiliations),
  availability: many(availabilities),
  bookings: many(bookings),
}));

export const golferFavoriteCaddiesRelations = relations(golferFavoriteCaddies, ({ one }) => ({
  golfer: one(golfers, { fields: [golferFavoriteCaddies.golferId], references: [golfers.id] }),
  caddie: one(caddies, { fields: [golferFavoriteCaddies.caddieId], references: [caddies.id] }),
}));

export const clubMembershipsRelations = relations(clubMemberships, ({ one }) => ({
  golfer: one(golfers, { fields: [clubMemberships.golferId], references: [golfers.id] }),
  club: one(clubs, { fields: [clubMemberships.clubId], references: [clubs.id] }),
}));

export const caddieAffiliationsRelations = relations(caddieAffiliations, ({ one }) => ({
  caddie: one(caddies, { fields: [caddieAffiliations.caddieId], references: [caddies.id] }),
  club: one(clubs, { fields: [caddieAffiliations.clubId], references: [clubs.id] }),
}));

export const availabilitiesRelations = relations(availabilities, ({ one }) => ({
  caddie: one(caddies, { fields: [availabilities.caddieId], references: [caddies.id] }),
  club: one(clubs, { fields: [availabilities.clubId], references: [clubs.id] }),
}));

export const bookingsRelations = relations(bookings, ({ one, many }) => ({
  club: one(clubs, { fields: [bookings.clubId], references: [clubs.id] }),
  golfer: one(golfers, { fields: [bookings.golferId], references: [golfers.id] }),
  caddie: one(caddies, { fields: [bookings.caddieId], references: [caddies.id] }),
  reviews: many(reviews),
}));

export const reviewsRelations = relations(reviews, ({ one }) => ({
  booking: one(bookings, { fields: [reviews.bookingId], references: [bookings.id] }),
}));
