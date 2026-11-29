import { text, pgTable } from 'drizzle-orm/pg-core';
import { id, timestamps } from './columns.js';

/**
 * One row per Firebase Auth account. Golfer, caddie and club profiles hang off
 * a user, so one person can hold several roles.
 */
export const users = pgTable('users', {
  id: id(),
  firebaseUid: text().notNull().unique('users_firebase_uid_unique'),
  // Either may be missing depending on the sign-in provider (e.g. phone-only).
  email: text(),
  phone: text(),
  ...timestamps,
});
