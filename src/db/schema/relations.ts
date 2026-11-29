import { relations } from 'drizzle-orm';
import { caddies } from './caddies.js';
import { clubs } from './clubs.js';
import { golferFavoriteCaddies, golfers } from './golfers.js';
import { users } from './users.js';

export const usersRelations = relations(users, ({ one }) => ({
  golfer: one(golfers),
  caddie: one(caddies),
  club: one(clubs),
}));

export const clubsRelations = relations(clubs, ({ one, many }) => ({
  user: one(users, { fields: [clubs.userId], references: [users.id] }),
  homeGolfers: many(golfers),
}));

export const golfersRelations = relations(golfers, ({ one, many }) => ({
  user: one(users, { fields: [golfers.userId], references: [users.id] }),
  homeClub: one(clubs, { fields: [golfers.homeClubId], references: [clubs.id] }),
  favoriteCaddies: many(golferFavoriteCaddies),
}));

export const caddiesRelations = relations(caddies, ({ one, many }) => ({
  user: one(users, { fields: [caddies.userId], references: [users.id] }),
  favoritedBy: many(golferFavoriteCaddies),
}));

export const golferFavoriteCaddiesRelations = relations(golferFavoriteCaddies, ({ one }) => ({
  golfer: one(golfers, { fields: [golferFavoriteCaddies.golferId], references: [golfers.id] }),
  caddie: one(caddies, { fields: [golferFavoriteCaddies.caddieId], references: [caddies.id] }),
}));
