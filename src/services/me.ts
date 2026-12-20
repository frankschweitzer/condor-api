import type { Db } from '../db/client.js';
import type { Caddie, Club, User } from '../db/zod.js';
import type { AuthContext, Role } from '../middleware/auth.js';
import { toOwnCaddie, type OwnCaddie } from './caddies.js';
import { golferView, type GolferView } from './golfers.js';

/**
 * Body of GET /me. Every profile key is always present and null when the caller
 * doesn't hold that role, so clients can branch on `roles` or on the keys.
 * One person can be a golfer and a caddie at once; a club login has only `club`.
 *
 * Each profile is built by its own view function, so a ticket that enriches a
 * profile (e.g. caddie affiliations in BE-11) changes only that one function.
 */
export interface MeResponse {
  user: Pick<User, 'id' | 'email' | 'phone' | 'createdAt' | 'updatedAt'>;
  /** Sorted. A role per profile, plus `operator` from the Firebase custom claim. */
  roles: Role[];
  golfer: GolferView | null;
  caddie: CaddieView | null;
  club: ClubView | null;
}

// The caddie's own profile: as stored plus age (BE-27). The club profile is
// returned as stored.
export type CaddieView = OwnCaddie;
export type ClubView = Club;
const caddieView = async (_db: Db, caddie: Caddie): Promise<CaddieView> => toOwnCaddie(caddie);
const clubView = async (_db: Db, club: Club): Promise<ClubView> => club;

export async function buildMe(db: Db, auth: AuthContext): Promise<MeResponse> {
  const { id, email, phone, createdAt, updatedAt } = auth.user;
  const [golfer, caddie, club] = await Promise.all([
    auth.golfer && golferView(db, auth.golfer),
    auth.caddie && caddieView(db, auth.caddie),
    auth.club && clubView(db, auth.club),
  ]);
  return {
    user: { id, email, phone, createdAt, updatedAt },
    roles: [...auth.roles].sort(),
    golfer,
    caddie,
    club,
  };
}
