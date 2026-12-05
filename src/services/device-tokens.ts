import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { devicePlatform, deviceTokens } from '../db/schema/index.js';

// Device tokens (BE-23): the FCM registration tokens of the signed-in user's
// app installs. The app registers its token after sign-in and whenever FCM
// rotates it, and unregisters it on sign-out.

/** More than this and the least recently seen tokens are dropped. */
export const MAX_DEVICE_TOKENS_PER_USER = 10;

/** FCM tokens are opaque; real ones are ~150–250 chars of [A-Za-z0-9_:-]. */
const fcmToken = z
  .string()
  .trim()
  .min(20)
  .max(4096)
  .regex(/^[\w:.-]+$/, 'Not an FCM registration token');

/** Body of POST /me/device-tokens. */
export const registerDeviceTokenInput = z
  .object({
    token: fcmToken,
    platform: z.enum(devicePlatform.enumValues),
  })
  .strict();
export type RegisterDeviceTokenInput = z.output<typeof registerDeviceTokenInput>;

/** Params of DELETE /me/device-tokens/{token}. */
export const deviceTokenParams = z.object({ token: fcmToken });

export interface DeviceTokenView {
  token: string;
  platform: (typeof devicePlatform.enumValues)[number];
  lastSeenAt: Date;
  createdAt: Date;
}

const view = {
  token: deviceTokens.token,
  platform: deviceTokens.platform,
  lastSeenAt: deviceTokens.lastSeenAt,
  createdAt: deviceTokens.createdAt,
};

/**
 * Register (or refresh) a token for the user. Upserts on the token: a token
 * already held by this user is refreshed (lastSeenAt, platform); one held by
 * another user moves to this one (the device changed hands). `created` is true
 * only when this user didn't already hold it. Then trims the user's tokens to
 * MAX_DEVICE_TOKENS_PER_USER, least recently seen first.
 */
export async function registerDeviceToken(
  db: Db,
  userId: string,
  input: RegisterDeviceTokenInput,
  now = new Date(),
): Promise<{ deviceToken: DeviceTokenView; created: boolean }> {
  return db.transaction(async (tx) => {
    // A subquery in RETURNING sees the table as it was before this statement:
    // null for a new token, else the token's previous owner.
    const [row] = await tx
      .insert(deviceTokens)
      .values({ userId, token: input.token, platform: input.platform, lastSeenAt: now })
      .onConflictDoUpdate({
        target: deviceTokens.token,
        set: { userId, platform: input.platform, lastSeenAt: now, updatedAt: now },
      })
      .returning({
        ...view,
        previousUserId: sql<
          string | null
        >`(select d.user_id from ${deviceTokens} d where d.token = ${input.token})`,
      });
    const { previousUserId, ...deviceToken } = row!;

    const keep = tx
      .select({ id: deviceTokens.id })
      .from(deviceTokens)
      .where(eq(deviceTokens.userId, userId))
      .orderBy(desc(deviceTokens.lastSeenAt), desc(deviceTokens.id))
      .limit(MAX_DEVICE_TOKENS_PER_USER);
    await tx
      .delete(deviceTokens)
      .where(and(eq(deviceTokens.userId, userId), notInArray(deviceTokens.id, keep)));

    return { deviceToken, created: previousUserId !== userId };
  });
}

/** The user's tokens, most recently seen first. */
export function listDeviceTokens(db: Db, userId: string): Promise<DeviceTokenView[]> {
  return db
    .select(view)
    .from(deviceTokens)
    .where(eq(deviceTokens.userId, userId))
    .orderBy(desc(deviceTokens.lastSeenAt), desc(deviceTokens.id));
}

/**
 * Unregister one of the user's tokens. Idempotent: an unknown token, or one
 * that belongs to someone else, is left alone and still reports success, so
 * the endpoint can't be used to probe or remove other users' tokens.
 */
export async function removeDeviceToken(db: Db, userId: string, token: string): Promise<void> {
  await db
    .delete(deviceTokens)
    .where(and(eq(deviceTokens.userId, userId), eq(deviceTokens.token, token)));
}

/** Tokens of these users, for sending. */
export async function tokensForUsers(db: Db, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const rows = await db
    .select({ token: deviceTokens.token })
    .from(deviceTokens)
    .where(inArray(deviceTokens.userId, userIds));
  return rows.map((r) => r.token);
}

/** Drop tokens FCM reported as invalid or unregistered. Returns how many were removed. */
export async function dropDeviceTokens(db: Db, tokens: string[]): Promise<number> {
  if (!tokens.length) return 0;
  const removed = await db
    .delete(deviceTokens)
    .where(inArray(deviceTokens.token, tokens))
    .returning({ id: deviceTokens.id });
  return removed.length;
}
