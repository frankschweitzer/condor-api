import { index, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './columns.js';
import { users } from './users.js';

export const devicePlatform = pgEnum('device_platform', ['ios', 'android', 'web']);

/**
 * FCM registration tokens, one row per app install (BE-23). A user may have
 * several devices; push goes to all of them.
 *
 * `token` is unique across users: a token names one install, so when someone
 * else signs in on that device and registers it, the row moves to them and the
 * previous user stops getting that device's pushes.
 *
 * Cascades with the user (profile-side data, not history). Rows are dropped
 * when the user unregisters the device, when FCM reports the token invalid,
 * or when the user has more than MAX_DEVICE_TOKENS_PER_USER (oldest first).
 */
export const deviceTokens = pgTable(
  'device_tokens',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text().notNull().unique('device_tokens_token_unique'),
    platform: devicePlatform().notNull(),
    /** Last time the app registered this token; refreshed on every re-register. */
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [index('device_tokens_user_id_idx').on(t.userId, t.lastSeenAt)],
);
