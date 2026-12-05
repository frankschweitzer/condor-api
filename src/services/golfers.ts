import { and, asc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from '../db/client.js';
import { isUniqueViolation, pgErrorOf } from '../db/errors.js';
import { caddies, golferFavoriteCaddies, golfers } from '../db/schema/index.js';
import { golferInsertSchema, golferUpdateSchema, type Golfer } from '../db/zod.js';
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.js';

// Fields a golfer sets on their own profile. Email and phone live on `users`
// (the Firebase account), never on the golfer profile.
const editable = {
  name: true,
  zipcode: true,
  handicap: true,
  homeClubId: true,
  photoUrl: true,
} as const;

/** Body of POST /golfers/me. */
export const createGolferInput = golferInsertSchema.pick(editable);
/** Body of PATCH /golfers/me: any subset; nullable fields accept null to clear them. */
export const updateGolferInput = golferUpdateSchema.pick(editable);

/** A golfer profile as the API returns it (GET /me, POST/PATCH /golfers/me). */
export type GolferView = Golfer & { favoriteCaddieIds: string[] };

export async function favoriteCaddieIds(db: Db, golferId: string): Promise<string[]> {
  const rows = await db
    .select({ caddieId: golferFavoriteCaddies.caddieId })
    .from(golferFavoriteCaddies)
    .where(eq(golferFavoriteCaddies.golferId, golferId))
    .orderBy(asc(golferFavoriteCaddies.createdAt), asc(golferFavoriteCaddies.caddieId));
  return rows.map((r) => r.caddieId);
}

export async function golferView(db: Db, golfer: Golfer): Promise<GolferView> {
  return { ...golfer, favoriteCaddieIds: await favoriteCaddieIds(db, golfer.id) };
}

/** A foreign-key violation on golfers.home_club_id becomes a 400 on that field. */
function rethrowUnknownHomeClub(err: unknown): never {
  const pg = pgErrorOf(err);
  if (pg?.code === '23503' && pg.constraint === 'golfers_home_club_id_clubs_id_fk') {
    throw new ValidationError([
      { source: 'body', field: 'homeClubId', message: 'No club with this id', code: 'not_found' },
    ]);
  }
  throw err;
}

/** Create the caller's golfer profile. 409 `golfer_exists` if they already have one. */
export async function createGolfer(
  db: Db,
  userId: string,
  input: z.output<typeof createGolferInput>,
): Promise<GolferView> {
  try {
    const [golfer] = await db
      .insert(golfers)
      .values({ ...input, userId })
      .returning();
    return { ...golfer!, favoriteCaddieIds: [] };
  } catch (err) {
    if (isUniqueViolation(err, 'golfers_user_id_unique')) {
      throw new ConflictError('You already have a golfer profile', { code: 'golfer_exists' });
    }
    rethrowUnknownHomeClub(err);
  }
}

/** Update the caller's golfer profile with the fields given. */
export async function updateGolfer(
  db: Db,
  golferId: string,
  input: z.output<typeof updateGolferInput>,
): Promise<GolferView> {
  const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  let golfer: Golfer | undefined;
  try {
    golfer =
      Object.keys(changes).length === 0
        ? await db.query.golfers.findFirst({ where: eq(golfers.id, golferId) })
        : (await db.update(golfers).set(changes).where(eq(golfers.id, golferId)).returning())[0];
  } catch (err) {
    rethrowUnknownHomeClub(err);
  }
  // The profile was loaded by authenticate(); it can only vanish if the account
  // was deleted mid-request.
  if (!golfer) throw new NotFoundError('Golfer profile not found', { code: 'golfer_not_found' });
  return golferView(db, golfer);
}

/** Add a favorite caddie (idempotent). 404 `caddie_not_found` for an unknown caddie. */
export async function addFavoriteCaddie(
  db: Db,
  golferId: string,
  caddieId: string,
): Promise<string[]> {
  const caddie = await db.query.caddies.findFirst({
    where: eq(caddies.id, caddieId),
    columns: { id: true },
  });
  if (!caddie) throw new NotFoundError('Caddie not found', { code: 'caddie_not_found' });
  try {
    await db.insert(golferFavoriteCaddies).values({ golferId, caddieId }).onConflictDoNothing();
  } catch (err) {
    // The caddie was deleted between the lookup and the insert.
    if (pgErrorOf(err)?.code === '23503') {
      throw new NotFoundError('Caddie not found', { code: 'caddie_not_found' });
    }
    throw err;
  }
  return favoriteCaddieIds(db, golferId);
}

/** Remove a favorite caddie (idempotent: removing a non-favorite is fine). */
export async function removeFavoriteCaddie(
  db: Db,
  golferId: string,
  caddieId: string,
): Promise<string[]> {
  await db
    .delete(golferFavoriteCaddies)
    .where(
      and(
        eq(golferFavoriteCaddies.golferId, golferId),
        eq(golferFavoriteCaddies.caddieId, caddieId),
      ),
    );
  return favoriteCaddieIds(db, golferId);
}
