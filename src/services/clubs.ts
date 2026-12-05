import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthAdmin } from '../auth/admin.js';
import type { Db } from '../db/client.js';
import { isUniqueViolation } from '../db/errors.js';
import { clubs, users } from '../db/schema/index.js';
import { clubInsertSchema, serverOwned, type Club } from '../db/zod.js';
import { ConflictError } from '../http/errors.js';
import type { Logger } from '../logger.js';

/**
 * Firebase uids of club logins start with this. Only createClubWithLogin()
 * mints them, so an account with this prefix and no club is a leftover from an
 * interrupted onboarding and is safe to adopt on a re-run.
 */
export const CLUB_UID_PREFIX = 'club_';

/** Body of POST /internal/clubs and the flags of `npm run create-club`. */
export const createClubInput = clubInsertSchema.omit({ ...serverOwned, userId: true }).extend({
  /** The club's single login. */
  email: z.string().trim().toLowerCase().pipe(z.email()),
});
export type CreateClubInput = z.input<typeof createClubInput>;

export interface OnboardingDeps {
  db: Db;
  admin: AuthAdmin;
  log?: Logger;
}

export interface CreatedClub {
  club: Club;
  login: { userId: string; firebaseUid: string; email: string };
  /** One-time link for the club to set its password; null if it couldn't be made (see logs). */
  passwordSetupLink: string | null;
}

const clubExists = (clubId?: string, cause?: unknown) =>
  new ConflictError('A club already exists for this login email', {
    code: 'club_exists',
    details: clubId ? { clubId } : undefined,
    cause,
  });

/**
 * Create a club and its login in one step: the Firebase Auth account, the
 * `users` row and the `clubs` row. Either all three exist afterwards or none
 * of the new ones do:
 *
 * - The rows are inserted in a transaction, and the Firebase account is created
 *   inside it, last. If Firebase refuses (e.g. the email is taken), the
 *   transaction rolls back. If the commit fails after Firebase said yes, the
 *   new Firebase account is deleted again.
 * - If the process dies between those steps, a `club_…` Firebase account with
 *   no club is left behind. Running this again with the same email adopts it,
 *   so a re-run always finishes the job.
 * - An email that belongs to any other Firebase account (a golfer, an
 *   operator) is refused with 409 `email_in_use`; an email that already has a
 *   club is refused with 409 `club_exists`. Nothing is changed in either case.
 */
export async function createClubWithLogin(
  { db, admin, log }: OnboardingDeps,
  input: z.output<typeof createClubInput>,
): Promise<CreatedClub> {
  const { email, ...clubFields } = input;

  const account = await admin.getUserByEmail(email);
  if (account && !account.uid.startsWith(CLUB_UID_PREFIX)) {
    throw new ConflictError('This email belongs to a Condor account that is not a club login', {
      code: 'email_in_use',
    });
  }
  if (account) {
    const existing = await db.query.users.findFirst({
      where: eq(users.firebaseUid, account.uid),
      with: { club: true },
    });
    if (existing?.club) throw clubExists(existing.club.id);
    log?.info({ uid: account.uid }, 'adopting club login left by an interrupted onboarding');
  }

  const uid = account?.uid ?? `${CLUB_UID_PREFIX}${randomUUID().replaceAll('-', '')}`;
  let createdFirebaseUser = false;
  let created: { user: typeof users.$inferSelect; club: Club };
  try {
    created = await db.transaction(async (tx) => {
      // The row may already exist if an adopted login ever signed in.
      await tx
        .insert(users)
        .values({ firebaseUid: uid, email })
        .onConflictDoNothing({ target: users.firebaseUid });
      const [user] = await tx.select().from(users).where(eq(users.firebaseUid, uid));
      const [club] = await tx
        .insert(clubs)
        .values({ ...clubFields, userId: user!.id })
        .returning();
      if (!account) {
        await admin.createUser({ uid, email, displayName: clubFields.name });
        createdFirebaseUser = true;
      }
      return { user: user!, club: club! };
    });
  } catch (err) {
    if (createdFirebaseUser) {
      try {
        await admin.deleteUser(uid);
      } catch (deleteErr) {
        // Re-running with the same email adopts this account (see above).
        log?.error(
          { uid, err: deleteErr },
          'could not delete Firebase user after a failed club onboarding',
        );
      }
    }
    // Two onboardings racing on one leftover login.
    if (isUniqueViolation(err, 'clubs_user_id_unique')) throw clubExists(undefined, err);
    throw err;
  }

  let passwordSetupLink: string | null = null;
  try {
    passwordSetupLink = await admin.passwordSetupLink(email);
  } catch (err) {
    // The club exists; don't fail the request. The link can be re-sent from the
    // Firebase console ("Reset password").
    log?.warn({ uid, err }, 'club created but the password setup link could not be generated');
  }

  return {
    club: created.club,
    login: { userId: created.user.id, firebaseUid: uid, email },
    passwordSetupLink,
  };
}
