/** The node-postgres error behind a failed query (Drizzle wraps it in `.cause`). */
export interface PgError {
  code: string;
  constraint?: string;
}

export function pgErrorOf(err: unknown): PgError | undefined {
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return e as PgError;
  }
  return undefined;
}

/** SQLSTATE 23P01 from bookings_no_caddie_overlap (migration 0004): the caddie is already held. */
export function isCaddieDoubleBooked(err: unknown): boolean {
  const pg = pgErrorOf(err);
  return pg?.code === '23P01' && pg.constraint === 'bookings_no_caddie_overlap';
}

/** SQLSTATE 23514 from clubs_last_tee_not_before_first (BE-28): the club's last tee is before its first. */
export function isTeeTimesInverted(err: unknown): boolean {
  const pg = pgErrorOf(err);
  return pg?.code === '23514' && pg.constraint === 'clubs_last_tee_not_before_first';
}

/** SQLSTATE 23505 (unique_violation), optionally on one named constraint. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const pg = pgErrorOf(err);
  return pg?.code === '23505' && (constraint === undefined || pg.constraint === constraint);
}
