import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { users } from '../db/schema/index.js';
import type { VerifiedToken } from '../auth/verifier.js';

async function findByFirebaseUid(db: Db, firebaseUid: string) {
  return db.query.users.findFirst({
    where: eq(users.firebaseUid, firebaseUid),
    with: { golfer: true, caddie: true, club: true },
  });
}

/** A users row with its golfer, caddie and club profiles (each null if absent). */
export type UserWithProfiles = NonNullable<Awaited<ReturnType<typeof findByFirebaseUid>>>;

/**
 * Load the users row for a verified token, creating it on the caller's first
 * request. Every Firebase account therefore has a users row, with no profiles
 * until sign-up (BE-10) or club onboarding (BE-9) creates one.
 *
 * email/phone are copied from the token only when the row is created; they are
 * not kept in sync afterwards. Safe under concurrent first requests: the insert
 * is ON CONFLICT DO NOTHING on firebase_uid and the row is re-read.
 */
export async function loadOrCreateUser(db: Db, token: VerifiedToken): Promise<UserWithProfiles> {
  const existing = await findByFirebaseUid(db, token.uid);
  if (existing) return existing;

  await db
    .insert(users)
    .values({
      firebaseUid: token.uid,
      email: token.email ?? null,
      phone: token.phone_number ?? null,
    })
    .onConflictDoNothing({ target: users.firebaseUid });

  const created = await findByFirebaseUid(db, token.uid);
  if (!created) throw new Error(`users row for firebase_uid ${token.uid} missing after insert`);
  return created;
}
