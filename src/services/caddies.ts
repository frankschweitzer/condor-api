import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { isUniqueViolation } from '../db/errors.js';
import { caddies } from '../db/schema/index.js';
import { ageOn, caddieInsertSchema, caddieUpdateSchema, type Caddie } from '../db/zod.js';
import { ConflictError, NotFoundError } from '../http/errors.js';

/**
 * The columns a caddie edits on their own profile. Everything else is
 * server-owned: id, user_id, timestamps, status (clubs/Condor manage it),
 * rating_avg / rating_count (denormalized from reviews, BE-22) and trained_at
 * (set by Condor operators when they verify a caddie, BE-27). The schemas
 * are strict, so a body that tries to set any of those is a 400, not silently
 * ignored. Contact info (email, phone) lives on `users`, not here.
 */
const editable = {
  name: true,
  photoUrl: true,
  bio: true,
  yearsExperience: true,
  birthDate: true,
  handicap: true,
} as const;

/** Body of POST /caddies/me. `name` is required; the rest are optional. */
export const createCaddieInput = caddieInsertSchema.pick(editable).strict();

/** Body of PATCH /caddies/me. Any subset of the editable fields; null clears the nullable ones. */
export const updateCaddieInput = caddieUpdateSchema
  .pick(editable)
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'Provide at least one field to update',
  });

export type CreateCaddieInput = z.output<typeof createCaddieInput>;
export type UpdateCaddieInput = z.output<typeof updateCaddieInput>;

/** Body of PATCH /internal/caddies/{id}: operators only. null clears it. */
export const operatorUpdateCaddieInput = z
  .object({ trainedAt: caddieUpdateSchema.shape.trainedAt.unwrap() })
  .strict();
export type OperatorUpdateCaddieInput = z.output<typeof operatorUpdateCaddieInput>;

// ---- Who sees what (BE-27) ----
// birth_date is seen only by the caddie themself, Condor operators, and club
// admins of clubs the caddie applied to or is on the roster of. Everyone else
// (golfers, booking views, search) gets `age` computed from it, never the date.

/** Whole years old today, or null without a birth date. */
export function caddieAge(birthDate: string | null, today = new Date()): number | null {
  return birthDate === null ? null : ageOn(birthDate, today);
}

/** The caddie's own profile (and what operators see): every column, plus age. */
export type OwnCaddie = Caddie & { age: number | null };

export function toOwnCaddie(c: Caddie): OwnCaddie {
  return { ...c, age: caddieAge(c.birthDate) };
}

/** What golfers see on GET /caddies/{id}. No birthDate. */
export interface PublicCaddie {
  id: string;
  name: string;
  photoUrl: string | null;
  bio: string | null;
  yearsExperience: number;
  ratingAvg: number;
  ratingCount: number;
  age: number | null;
  handicap: number | null;
  trainedAt: string | null;
}

export function toPublicCaddie(c: Caddie): PublicCaddie {
  return {
    id: c.id,
    name: c.name,
    photoUrl: c.photoUrl,
    bio: c.bio,
    yearsExperience: c.yearsExperience,
    ratingAvg: c.ratingAvg,
    ratingCount: c.ratingCount,
    age: caddieAge(c.birthDate),
    handicap: c.handicap,
    trainedAt: c.trainedAt,
  };
}

/** Replace a selected birthDate with the age it gives, for golfer-facing views. */
export function withAgeOnly<T extends { birthDate: string | null }>(
  row: T,
): Omit<T, 'birthDate'> & { age: number | null } {
  const { birthDate, ...rest } = row;
  return { ...rest, age: caddieAge(birthDate) };
}

const profileExists = (cause?: unknown) =>
  new ConflictError('You already have a caddie profile; use PATCH /caddies/me to change it', {
    code: 'caddie_profile_exists',
    cause,
  });

/**
 * Create the caddie profile for a user. A user has at most one
 * (caddies_user_id_unique); a second create, including a concurrent one, is a
 * 409. A golfer profile on the same user is unaffected.
 */
export async function createCaddieProfile(
  db: Db,
  userId: string,
  input: CreateCaddieInput,
): Promise<Caddie> {
  try {
    const [created] = await db
      .insert(caddies)
      .values({ ...input, userId })
      .returning();
    return created!;
  } catch (err) {
    if (isUniqueViolation(err, 'caddies_user_id_unique')) throw profileExists(err);
    throw err;
  }
}

export async function updateCaddieProfile(
  db: Db,
  caddieId: string,
  input: UpdateCaddieInput | OperatorUpdateCaddieInput,
): Promise<Caddie> {
  const [updated] = await db.update(caddies).set(input).where(eq(caddies.id, caddieId)).returning();
  if (!updated) throw new NotFoundError('Caddie profile not found', { code: 'caddie_not_found' });
  return updated;
}

/**
 * A caddie's public profile, or 404. Suspended caddies are hidden from
 * golfers; active and inactive ones are shown.
 */
export async function getPublicCaddie(db: Db, caddieId: string): Promise<PublicCaddie> {
  const caddie = await db.query.caddies.findFirst({ where: eq(caddies.id, caddieId) });
  if (!caddie || caddie.status === 'suspended') {
    throw new NotFoundError('Caddie not found', { code: 'caddie_not_found' });
  }
  return toPublicCaddie(caddie);
}
