import type { Club } from '../db/zod.js';
import { toLocalParts } from './recurrence.js';

// A club's bookable tee times (BE-28): first tee, then every interval up to
// the last tee, by the club's wall clock, the same every day. The last tee
// need not land on the interval; the final slot is the last one at or before
// it. Pure functions; unit-tested in test/tee-times.test.ts.

export type TeeTimeRules = Pick<Club, 'firstTeeMinutes' | 'lastTeeMinutes' | 'teeIntervalMinutes'>;

const MINUTE_MS = 60_000;

/** Every slot of a day, in minutes after local midnight. */
export function teeSlotMinutes(rules: TeeTimeRules): number[] {
  const out: number[] = [];
  for (let m = rules.firstTeeMinutes; m <= rules.lastTeeMinutes; m += rules.teeIntervalMinutes) {
    out.push(m);
  }
  return out;
}

/**
 * Is this instant exactly on one of the club's slots? Reads the wall clock in
 * the club's timezone, so 8:00 AM stays 8:00 AM across DST changes.
 */
export function isOfferedTeeTime(teeTime: Date, club: TeeTimeRules & Pick<Club, 'timezone'>) {
  if (teeTime.getTime() % MINUTE_MS !== 0) return false;
  const { hour, minute } = toLocalParts(teeTime, club.timezone);
  const m = hour * 60 + minute;
  return (
    m >= club.firstTeeMinutes &&
    m <= club.lastTeeMinutes &&
    (m - club.firstTeeMinutes) % club.teeIntervalMinutes === 0
  );
}
