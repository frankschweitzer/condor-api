import { and, desc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { isUniqueViolation } from '../db/errors.js';
import { bookings, caddies, golfers, reviews } from '../db/schema/index.js';
import { reviewInsertSchema, type Review } from '../db/zod.js';
import { AppError, ConflictError, NotFoundError } from '../http/errors.js';
import { fetchLimit, pageQuery, toPage, type Page } from '../http/pagination.js';

// Reviews (BE-22). After a `completed` round the booking's golfer may rate the
// caddie and its caddie may rate the golfer: one review per side per booking,
// enforced by reviews_booking_author_unique (a duplicate is a 409).
//
// A golfer's review of the caddie also refreshes caddies.rating_avg /
// rating_count in the same transaction. The caddie row is locked first and the
// aggregate recomputed from the reviews themselves, so concurrent reviews of
// one caddie serialize on that lock and each recount sees every committed
// review. (An incremental `avg = (avg * n + r) / (n + 1)` would also be
// race-safe, but rating_avg is numeric(3,2), so it would drift by a rounding
// error per review.)

/** Max length of a review's comment (the reviewInsertSchema bound). */
export const MAX_REVIEW_COMMENT = 2000;

// ---- Request schemas ----

/** Body of POST /bookings/{id}/reviews. Author and booking come from the caller and URL. */
export const createReviewInput = reviewInsertSchema
  .pick({ rating: true, comment: true })
  .extend({
    rating: z.number().int().min(1).max(5),
    // Blank comments are stored as null rather than ''.
    comment: z
      .string()
      .trim()
      .max(MAX_REVIEW_COMMENT)
      .nullish()
      .transform((s) => (s ? s : null)),
  })
  .strict();
export type CreateReviewInput = z.output<typeof createReviewInput>;

/** Query of GET /caddies/{id}/reviews. */
export const listReviewsQuery = pageQuery;
export type ListReviewsQuery = z.output<typeof listReviewsQuery>;

// ---- Views ----

/** What POST returns: the stored review. */
export type ReviewView = Pick<
  Review,
  'id' | 'bookingId' | 'author' | 'rating' | 'comment' | 'createdAt'
>;

/**
 * A caddie's review as anyone signed in sees it. The reviewer is shown by
 * golfer profile only (name, photo); contact details live on users and are
 * never joined in.
 */
export interface CaddieReviewView {
  id: string;
  rating: number;
  comment: string | null;
  createdAt: Date;
  reviewer: { id: string; name: string; photoUrl: string | null };
}

// ---- Create ----

/** The caller's golfer and caddie profiles (either may be null). */
export interface ReviewerProfiles {
  golferId: string | null;
  caddieId: string | null;
}

const bookingNotFound = () => new NotFoundError('Booking not found', { code: 'booking_not_found' });

/**
 * POST /bookings/{id}/reviews. The caller's side is whichever participant
 * they are: the booking's golfer reviews the caddie, its caddie reviews the
 * golfer (cannot_book_self guarantees no one is both). Refusals, in order:
 *   404 `booking_not_found`: no such booking, or the caller isn't its golfer
 *       or caddie (clubs and strangers alike; ids can't be probed);
 *   409 `booking_not_completed` {status}: the round hasn't been completed;
 *   409 `review_exists`: this side already reviewed this booking.
 */
export async function createReview(
  db: Db,
  reviewer: ReviewerProfiles,
  bookingId: string,
  input: CreateReviewInput,
): Promise<ReviewView> {
  const sides = [
    reviewer.golferId ? eq(bookings.golferId, reviewer.golferId) : undefined,
    reviewer.caddieId ? eq(bookings.caddieId, reviewer.caddieId) : undefined,
  ].filter((s) => s !== undefined);
  if (!sides.length) throw bookingNotFound();

  const [booking] = await db
    .select({
      id: bookings.id,
      golferId: bookings.golferId,
      caddieId: bookings.caddieId,
      status: bookings.status,
    })
    .from(bookings)
    .where(and(eq(bookings.id, bookingId), or(...sides)));
  if (!booking) throw bookingNotFound();
  // Only `completed` is terminal-with-a-round; status never leaves it, so this
  // check can't race with a transition.
  if (booking.status !== 'completed') {
    throw new AppError(409, 'booking_not_completed', 'Only a completed booking can be reviewed', {
      details: { status: booking.status },
    });
  }
  const author = booking.golferId === reviewer.golferId ? 'golfer' : 'caddie';

  try {
    return await db.transaction(async (tx) => {
      if (author === 'golfer') {
        // Serializes reviews of this caddie until commit (see top of file).
        await tx.execute(
          sql`select 1 from ${caddies} where ${caddies.id} = ${booking.caddieId} for update`,
        );
      }
      const [review] = await tx
        .insert(reviews)
        .values({ bookingId: booking.id, author, rating: input.rating, comment: input.comment })
        .returning({
          id: reviews.id,
          bookingId: reviews.bookingId,
          author: reviews.author,
          rating: reviews.rating,
          comment: reviews.comment,
          createdAt: reviews.createdAt,
        });
      if (author === 'golfer') await refreshCaddieRating(tx, booking.caddieId);
      return review!;
    });
  } catch (err) {
    if (isUniqueViolation(err, 'reviews_booking_author_unique')) {
      throw new ConflictError('You have already reviewed this booking', {
        code: 'review_exists',
        cause: err,
      });
    }
    throw err;
  }
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Recompute rating_count / rating_avg from the golfers' reviews of this caddie. */
async function refreshCaddieRating(tx: Tx, caddieId: string): Promise<void> {
  const stats = tx
    .select({
      count: sql<number>`count(*)::int`.as('count'),
      avg: sql<string>`coalesce(round(avg(${reviews.rating}), 2), 0)`.as('avg'),
    })
    .from(reviews)
    .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
    .where(and(eq(bookings.caddieId, caddieId), eq(reviews.author, 'golfer')))
    .as('stats');
  await tx
    .update(caddies)
    .set({ ratingCount: sql`${stats.count}`, ratingAvg: sql`${stats.avg}` })
    .from(stats)
    .where(eq(caddies.id, caddieId));
}

// ---- Read ----

/**
 * GET /caddies/{id}/reviews: golfers' reviews of the caddie, newest first.
 * 404 `caddie_not_found` for a missing or suspended caddie (as GET /caddies/{id}).
 */
export async function listCaddieReviews(
  db: Db,
  caddieId: string,
  q: ListReviewsQuery,
): Promise<Page<CaddieReviewView>> {
  const caddie = await db.query.caddies.findFirst({
    where: eq(caddies.id, caddieId),
    columns: { status: true },
  });
  if (!caddie || caddie.status === 'suspended') {
    throw new NotFoundError('Caddie not found', { code: 'caddie_not_found' });
  }
  const rows = await db
    .select({
      id: reviews.id,
      rating: reviews.rating,
      comment: reviews.comment,
      createdAt: reviews.createdAt,
      reviewer: { id: golfers.id, name: golfers.name, photoUrl: golfers.photoUrl },
    })
    .from(reviews)
    .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
    .innerJoin(golfers, eq(golfers.id, bookings.golferId))
    .where(and(eq(bookings.caddieId, caddieId), eq(reviews.author, 'golfer')))
    .orderBy(desc(reviews.createdAt), desc(reviews.id))
    .limit(fetchLimit(q))
    .offset(q.offset);
  return toPage(rows, q);
}
