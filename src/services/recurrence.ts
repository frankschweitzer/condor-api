// Recurring availability windows (BE-15): a small RFC 5545 RRULE subset,
// expanded in a club's IANA timezone so "Saturdays 7am–1pm" stays 7am local
// across DST changes. Pure functions only (no database); unit-tested in
// test/recurrence.test.ts.
//
// Supported RRULE parts:
//   FREQ=DAILY|WEEKLY   (required, first)
//   INTERVAL=1..52      (default 1)
//   BYDAY=MO,TU,...     (plain weekdays, no ordinals like 1MO)
//   UNTIL=YYYYMMDD | YYYYMMDDTHHMMSSZ   (inclusive; date form = club-local date)
//   COUNT=1..1000       (not with UNTIL)
//   WKST=MO..SU         (week start for WEEKLY with INTERVAL > 1; default MO)
// Anything else (MONTHLY/YEARLY, BYMONTH, BYSETPOS, ...) is rejected rather
// than half-supported.
//
// Semantics: DTSTART is the window's start_at, read as a wall-clock time in the
// club's timezone. Each occurrence starts at that wall-clock time on every day
// the rule matches and lasts (end_at - start_at) of elapsed time. A wall-clock
// time that doesn't exist (spring-forward gap) uses the offset from before the
// gap, so 02:30 becomes 03:30; an ambiguous one (fall-back) takes the earlier
// instant. Both are RFC 5545's rules.

const DAY_MS = 86_400_000;
export const MAX_RRULE_INTERVAL = 52;
export const MAX_RRULE_COUNT = 1000;

export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface RRule {
  freq: 'DAILY' | 'WEEKLY';
  interval: number;
  /** Weekdays the rule fires on; null = DTSTART's weekday (WEEKLY) / every day (DAILY). */
  byDay: Weekday[] | null;
  /** Inclusive end, as a UTC instant ('datetime') or a club-local calendar date ('date'). */
  until: { kind: 'datetime'; at: Date } | { kind: 'date'; day: number } | null;
  count: number | null;
  wkst: Weekday;
}

export class RRuleError extends Error {}

const intIn = (key: string, value: string, min: number, max: number) => {
  if (!/^\d+$/.test(value)) throw new RRuleError(`${key} must be a whole number`);
  const n = Number(value);
  if (n < min || n > max) throw new RRuleError(`${key} must be between ${min} and ${max}`);
  return n;
};

const weekday = (key: string, value: string): Weekday => {
  if (!(WEEKDAYS as readonly string[]).includes(value)) {
    throw new RRuleError(`${key} must be weekday codes like MO,SA (no ordinals)`);
  }
  return value as Weekday;
};

function parseUntil(value: string): RRule['until'] {
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (m) {
    const day = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) / DAY_MS;
    if (dayToParts(day).month !== +m[2]!) throw new RRuleError('UNTIL is not a real date');
    return { kind: 'date', day };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (m) {
    const at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
    const roundTrip = at.toISOString().replace(/[-:]|\.\d{3}/g, '');
    if (roundTrip !== value) {
      throw new RRuleError('UNTIL is not a real date-time');
    }
    return { kind: 'datetime', at };
  }
  throw new RRuleError('UNTIL must be YYYYMMDD or a UTC date-time like 20270401T000000Z');
}

/** Parse an RRULE body (no "RRULE:" prefix, no DTSTART). Throws RRuleError. */
export function parseRRule(text: string): RRule {
  const parts = text.split(';');
  const seen = new Map<string, string>();
  for (const part of parts) {
    const eq = part.indexOf('=');
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (eq <= 0 || value === '') throw new RRuleError(`Malformed RRULE part "${part}"`);
    if (seen.has(key)) throw new RRuleError(`${key} appears more than once`);
    seen.set(key, value);
  }

  const freq = seen.get('FREQ');
  if (parts[0]?.startsWith('FREQ=') !== true) throw new RRuleError('RRULE must start with FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY') {
    throw new RRuleError('Only FREQ=DAILY and FREQ=WEEKLY are supported');
  }
  const rule: RRule = { freq, interval: 1, byDay: null, until: null, count: null, wkst: 'MO' };

  for (const [key, value] of seen) {
    switch (key) {
      case 'FREQ':
        break;
      case 'INTERVAL':
        rule.interval = intIn(key, value, 1, MAX_RRULE_INTERVAL);
        break;
      case 'COUNT':
        rule.count = intIn(key, value, 1, MAX_RRULE_COUNT);
        break;
      case 'UNTIL':
        rule.until = parseUntil(value);
        break;
      case 'WKST':
        rule.wkst = weekday(key, value);
        break;
      case 'BYDAY': {
        const days = value.split(',').map((d) => weekday(key, d));
        if (new Set(days).size !== days.length) throw new RRuleError('BYDAY repeats a weekday');
        rule.byDay = WEEKDAYS.filter((d) => days.includes(d)); // canonical order
        break;
      }
      default:
        throw new RRuleError(`${key} is not supported (use FREQ, INTERVAL, BYDAY, UNTIL, COUNT)`);
    }
  }
  if (rule.count !== null && rule.until !== null) {
    throw new RRuleError('Use UNTIL or COUNT, not both');
  }
  return rule;
}

// ---- Timezone arithmetic (Intl only, no tz library) ----

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock time of an instant in a timezone. */
export function toLocalParts(at: Date, timeZone: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(at)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year!,
    month: out.month!,
    day: out.day!,
    hour: out.hour!,
    minute: out.minute!,
    second: out.second!,
  };
}

const partsToMs = (p: LocalParts) =>
  Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);

/** The timezone's UTC offset at an instant, in ms (local - UTC). Whole seconds only. */
function offsetAt(ms: number, timeZone: string): number {
  const floored = Math.floor(ms / 1000) * 1000;
  return partsToMs(toLocalParts(new Date(floored), timeZone)) - floored;
}

/**
 * The instant a wall-clock time happens in a timezone. Gap (spring forward):
 * uses the offset from before the gap, so 02:30 → 03:30. Overlap (fall back):
 * the earlier of the two instants.
 */
export function fromLocalParts(p: LocalParts, timeZone: string): Date {
  const wall = partsToMs(p);
  // Offsets a day either side: assumes at most one transition within ±24h.
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const valid = [wall - before, wall - after].filter(
    (t) => partsToMs(toLocalParts(new Date(t), timeZone)) === wall,
  );
  return new Date(valid.length > 0 ? Math.min(...valid) : wall - before);
}

/** Days since 1970-01-01 for a calendar date, and back. */
const partsToDay = (p: Pick<LocalParts, 'year' | 'month' | 'day'>) =>
  Date.UTC(p.year, p.month - 1, p.day) / DAY_MS;
function dayToParts(day: number) {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
/** 0 = Monday … 6 = Sunday (1970-01-01 was a Thursday). */
const weekdayIndex = (day: number) => (((day + 3) % 7) + 7) % 7;

// ---- Expansion ----

export interface AvailabilityWindow {
  startAt: Date;
  endAt: Date;
  /** RRULE body, or null for a one-off window. */
  recurrenceRule: string | null;
}

export interface Occurrence {
  startAt: Date;
  endAt: Date;
}

/** Guard against pathological rules; far above anything a valid rule needs. */
const MAX_STEPS = 50_000;

/**
 * Occurrences of a window that overlap [from, to), in start order. One-off
 * windows yield at most one. `timeZone` is the club's IANA zone.
 */
export function expandWindow(
  window: AvailabilityWindow,
  timeZone: string,
  from: Date,
  to: Date,
): Occurrence[] {
  const durationMs = window.endAt.getTime() - window.startAt.getTime();
  const overlaps = (s: number) => s < to.getTime() && s + durationMs > from.getTime();
  const occurrence = (s: number) => ({ startAt: new Date(s), endAt: new Date(s + durationMs) });

  if (window.recurrenceRule === null) {
    return overlaps(window.startAt.getTime()) ? [occurrence(window.startAt.getTime())] : [];
  }

  const rule = parseRRule(window.recurrenceRule);
  const dtstart = toLocalParts(window.startAt, timeZone);
  const dtDay = partsToDay(dtstart);
  const byDay = new Set(
    (rule.byDay ?? (rule.freq === 'WEEKLY' ? [WEEKDAYS[weekdayIndex(dtDay)]!] : WEEKDAYS)).map(
      (d) => WEEKDAYS.indexOf(d),
    ),
  );
  const wkst = WEEKDAYS.indexOf(rule.wkst);
  const weekStart = (day: number) => day - ((weekdayIndex(day) - wkst + 7) % 7);
  const dtWeek = weekStart(dtDay);

  const matches = (day: number) => {
    if (day < dtDay || !byDay.has(weekdayIndex(day))) return false;
    if (rule.freq === 'DAILY') return (day - dtDay) % rule.interval === 0;
    return ((weekStart(day) - dtWeek) / 7) % rule.interval === 0;
  };

  // Last local day an overlapping occurrence could start on (+1 for offsets).
  const lastDay = partsToDay(toLocalParts(to, timeZone)) + 1;
  // Without COUNT, skip straight to the period that can first overlap `from`.
  // With COUNT, occurrences must be counted from DTSTART.
  let day = dtDay;
  if (rule.count === null) {
    const firstDay = partsToDay(toLocalParts(new Date(from.getTime() - durationMs), timeZone)) - 1;
    if (firstDay > day) {
      const period = rule.freq === 'DAILY' ? rule.interval : 7 * rule.interval;
      const base = rule.freq === 'DAILY' ? dtDay : dtWeek;
      day = Math.max(dtDay, base + Math.floor((firstDay - base) / period) * period);
    }
  }

  const out: Occurrence[] = [];
  let count = 0;
  for (let steps = 0; day <= lastDay && steps < MAX_STEPS; day++, steps++) {
    if (!matches(day)) continue;
    if (rule.until?.kind === 'date' && day > rule.until.day) break;
    const start = fromLocalParts({ ...dtstart, ...dayToParts(day) }, timeZone).getTime();
    if (rule.until?.kind === 'datetime' && start > rule.until.at.getTime()) break;
    if (rule.count !== null && ++count > rule.count) break;
    if (overlaps(start)) out.push(occurrence(start));
  }
  return out;
}

/**
 * Does the union of these occurrences cover [start, end) without a gap?
 * Touching occurrences (one ends as the next starts) count as continuous.
 */
export function coversInterval(occurrences: Occurrence[], start: Date, end: Date): boolean {
  let reached = start.getTime();
  const sorted = [...occurrences].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  for (const o of sorted) {
    if (o.startAt.getTime() > reached) break;
    reached = Math.max(reached, o.endAt.getTime());
    if (reached >= end.getTime()) return true;
  }
  return reached >= end.getTime();
}

/**
 * Availability rule 2 for one caddie at one club: do their windows there
 * (one-off and recurring, merged) cover the whole of [start, end)?
 * `windows` should all belong to that caddie and club; `timeZone` is the club's.
 */
export function windowsCover(
  windows: AvailabilityWindow[],
  timeZone: string,
  start: Date,
  end: Date,
): boolean {
  return coversInterval(
    windows.flatMap((w) => expandWindow(w, timeZone, start, end)),
    start,
    end,
  );
}

/** Weekday code of an instant's local date in a timezone. */
export function localWeekday(at: Date, timeZone: string): Weekday {
  return WEEKDAYS[weekdayIndex(partsToDay(toLocalParts(at, timeZone)))]!;
}
