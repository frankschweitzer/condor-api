import { describe, expect, it } from 'vitest';
import {
  coversInterval,
  expandWindow,
  fromLocalParts,
  localWeekday,
  parseRRule,
  RRuleError,
  toLocalParts,
  windowsCover,
  type AvailabilityWindow,
} from '../src/services/recurrence.js';

const NY = 'America/New_York';
const d = (iso: string) => new Date(iso);
const iso = (occ: { startAt: Date; endAt: Date }[]) =>
  occ.map((o) => [o.startAt.toISOString(), o.endAt.toISOString()]);

/** Saturdays 7am–1pm New York time, first occurrence Sat 6 Mar 2027 (EST, UTC-5). */
const saturdays: AvailabilityWindow = {
  startAt: d('2027-03-06T12:00:00Z'),
  endAt: d('2027-03-06T18:00:00Z'),
  recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
};

describe('expandWindow: Saturdays 7am–1pm across DST (acceptance)', () => {
  it('March 2027 (DST starts Sun 14 Mar): 7am local is 12:00Z, then 11:00Z', () => {
    const occ = expandWindow(saturdays, NY, d('2027-03-01T05:00:00Z'), d('2027-04-01T04:00:00Z'));
    expect(iso(occ)).toEqual([
      ['2027-03-06T12:00:00.000Z', '2027-03-06T18:00:00.000Z'],
      ['2027-03-13T12:00:00.000Z', '2027-03-13T18:00:00.000Z'],
      ['2027-03-20T11:00:00.000Z', '2027-03-20T17:00:00.000Z'],
      ['2027-03-27T11:00:00.000Z', '2027-03-27T17:00:00.000Z'],
    ]);
    for (const o of occ) {
      expect(toLocalParts(o.startAt, NY)).toMatchObject({ hour: 7, minute: 0 });
      expect(toLocalParts(o.endAt, NY)).toMatchObject({ hour: 13, minute: 0 });
      expect(localWeekday(o.startAt, NY)).toBe('SA');
    }
  });

  it('November 2027 (DST ends Sun 7 Nov): 11:00Z, then 12:00Z', () => {
    const occ = expandWindow(saturdays, NY, d('2027-11-01T04:00:00Z'), d('2027-12-01T05:00:00Z'));
    expect(iso(occ).map(([s]) => s)).toEqual([
      '2027-11-06T11:00:00.000Z',
      '2027-11-13T12:00:00.000Z',
      '2027-11-20T12:00:00.000Z',
      '2027-11-27T12:00:00.000Z',
    ]);
  });

  it('London keeps 7am local across its own DST date (Sun 28 Mar 2027)', () => {
    const london: AvailabilityWindow = {
      startAt: d('2027-03-20T07:00:00Z'), // 7am GMT
      endAt: d('2027-03-20T13:00:00Z'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA',
    };
    const occ = expandWindow(
      london,
      'Europe/London',
      d('2027-03-15T00:00:00Z'),
      d('2027-04-10T00:00:00Z'),
    );
    expect(iso(occ).map(([s]) => s)).toEqual([
      '2027-03-20T07:00:00.000Z',
      '2027-03-27T07:00:00.000Z',
      '2027-04-03T06:00:00.000Z', // 7am BST
    ]);
  });
});

describe('expandWindow: rule parts', () => {
  const base = { startAt: d('2027-01-02T12:00:00Z'), endAt: d('2027-01-02T16:00:00Z') }; // Sat 7am EST
  const jan = [d('2027-01-01T05:00:00Z'), d('2027-02-01T05:00:00Z')] as const;
  const starts = (rule: string, from = jan[0], to = jan[1]) =>
    expandWindow({ ...base, recurrenceRule: rule }, NY, from, to).map((o) =>
      o.startAt.toISOString().slice(0, 10),
    );

  it('WEEKLY without BYDAY repeats on DTSTART’s weekday', () => {
    expect(starts('FREQ=WEEKLY')).toEqual([
      '2027-01-02',
      '2027-01-09',
      '2027-01-16',
      '2027-01-23',
      '2027-01-30',
    ]);
  });

  it('several BYDAY days, INTERVAL=2 (every other week, weeks start Monday)', () => {
    expect(starts('FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU')).toEqual([
      '2027-01-02',
      '2027-01-03',
      '2027-01-16',
      '2027-01-17',
      '2027-01-30',
      '2027-01-31',
    ]);
  });

  it('WKST changes which days share a week for INTERVAL > 1', () => {
    // With weeks starting Sunday, Sun 3 Jan begins the *next* week, which is skipped.
    expect(starts('FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU;WKST=SU')).toEqual([
      '2027-01-02',
      '2027-01-10',
      '2027-01-16',
      '2027-01-24',
      '2027-01-30',
    ]);
  });

  it('DAILY, with INTERVAL and a BYDAY filter', () => {
    expect(starts('FREQ=DAILY;COUNT=4')).toEqual([
      '2027-01-02',
      '2027-01-03',
      '2027-01-04',
      '2027-01-05',
    ]);
    expect(starts('FREQ=DAILY;INTERVAL=3;UNTIL=20270112')).toEqual([
      '2027-01-02',
      '2027-01-05',
      '2027-01-08',
      '2027-01-11',
    ]);
    expect(starts('FREQ=DAILY;BYDAY=SA,TU;COUNT=3')).toEqual([
      '2027-01-02',
      '2027-01-05',
      '2027-01-09',
    ]);
  });

  it('COUNT counts from DTSTART even when the range starts later', () => {
    expect(starts('FREQ=WEEKLY;COUNT=3', d('2027-01-10T00:00:00Z'))).toEqual(['2027-01-16']);
  });

  it('UNTIL is inclusive: UTC date-time against the start, date against the local date', () => {
    expect(starts('FREQ=WEEKLY;UNTIL=20270116T120000Z')).toEqual([
      '2027-01-02',
      '2027-01-09',
      '2027-01-16',
    ]);
    expect(starts('FREQ=WEEKLY;UNTIL=20270116T115959Z')).toEqual(['2027-01-02', '2027-01-09']);
    expect(starts('FREQ=WEEKLY;UNTIL=20270116')).toEqual([
      '2027-01-02',
      '2027-01-09',
      '2027-01-16',
    ]);
  });

  it('nothing before DTSTART, and occurrences straddling the range edges are included', () => {
    expect(starts('FREQ=DAILY', d('2026-12-01T00:00:00Z'), d('2027-01-02T12:00:00Z'))).toEqual([]);
    // Range 08:00–08:30 local on 9 Jan sits inside that day's 7–11am occurrence.
    expect(starts('FREQ=WEEKLY', d('2027-01-09T13:00:00Z'), d('2027-01-09T13:30:00Z'))).toEqual([
      '2027-01-09',
    ]);
  });

  it('skipping ahead years later gives the same answer as walking from DTSTART', () => {
    const rule = 'FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SA';
    const from = d('2031-06-01T00:00:00Z');
    const to = d('2031-08-01T00:00:00Z');
    const fast = expandWindow({ ...base, recurrenceRule: rule }, NY, from, to);
    // COUNT forces a walk from DTSTART; make it large enough to reach 2031.
    const walked = expandWindow({ ...base, recurrenceRule: `${rule};COUNT=1000` }, NY, from, to);
    expect(fast.length).toBeGreaterThan(0);
    expect(iso(fast)).toEqual(iso(walked));
    for (const o of fast) expect(toLocalParts(o.startAt, NY)).toMatchObject({ hour: 7 });
  });

  it('a one-off window is its own single occurrence, if it overlaps', () => {
    const w = { ...base, recurrenceRule: null };
    expect(iso(expandWindow(w, NY, ...jan))).toEqual([
      ['2027-01-02T12:00:00.000Z', '2027-01-02T16:00:00.000Z'],
    ]);
    expect(expandWindow(w, NY, d('2027-01-02T16:00:00Z'), d('2027-01-03T00:00:00Z'))).toEqual([]);
  });
});

describe('fromLocalParts: DST edge cases (RFC 5545 rules)', () => {
  it('a time in the spring-forward gap moves forward by the gap (02:30 → 03:30 EDT)', () => {
    const t = fromLocalParts({ year: 2027, month: 3, day: 14, hour: 2, minute: 30, second: 0 }, NY);
    expect(t.toISOString()).toBe('2027-03-14T07:30:00.000Z');
  });

  it('an ambiguous fall-back time takes the earlier instant (01:30 EDT)', () => {
    const t = fromLocalParts({ year: 2027, month: 11, day: 7, hour: 1, minute: 30, second: 0 }, NY);
    expect(t.toISOString()).toBe('2027-11-07T05:30:00.000Z');
  });

  it('round-trips ordinary times in several zones', () => {
    for (const tz of [NY, 'Europe/London', 'Australia/Sydney', 'Asia/Kolkata', 'UTC']) {
      const at = d('2027-07-04T15:45:00Z');
      expect(fromLocalParts(toLocalParts(at, tz), tz).toISOString()).toBe(at.toISOString());
    }
  });
});

describe('parseRRule', () => {
  it('parses the supported subset', () => {
    expect(parseRRule('FREQ=WEEKLY;BYDAY=SU,SA;INTERVAL=2;UNTIL=20270401T000000Z')).toEqual({
      freq: 'WEEKLY',
      interval: 2,
      byDay: ['SA', 'SU'],
      until: { kind: 'datetime', at: d('2027-04-01T00:00:00Z') },
      count: null,
      wkst: 'MO',
    });
  });

  it.each([
    ['FREQ=MONTHLY', /DAILY and FREQ=WEEKLY/],
    ['BYDAY=SA;FREQ=WEEKLY', /start with FREQ/],
    ['FREQ=WEEKLY;BYDAY=1SA', /no ordinals/],
    ['FREQ=WEEKLY;BYDAY=SA,SA', /repeats/],
    ['FREQ=WEEKLY;BYMONTH=3', /BYMONTH is not supported/],
    ['FREQ=WEEKLY;COUNT=2;UNTIL=20270101', /not both/],
    ['FREQ=WEEKLY;COUNT=0', /between 1 and 1000/],
    ['FREQ=WEEKLY;INTERVAL=53', /between 1 and 52/],
    ['FREQ=WEEKLY;UNTIL=20270230', /real date/],
    ['FREQ=WEEKLY;UNTIL=20270101T250000Z', /real date-time/],
    ['FREQ=WEEKLY;UNTIL=20270101T000000', /UTC date-time/],
    ['FREQ=WEEKLY;INTERVAL=2;INTERVAL=3', /more than once/],
  ])('rejects %s', (rule, message) => {
    expect(() => parseRRule(rule)).toThrow(RRuleError);
    expect(() => parseRRule(rule)).toThrow(message);
  });
});

describe('coversInterval / windowsCover (availability rule 2)', () => {
  const occ = (s: string, e: string) => ({ startAt: d(s), endAt: d(e) });

  it('needs the whole interval covered; touching occurrences join up', () => {
    const a = occ('2027-01-02T12:00:00Z', '2027-01-02T15:00:00Z');
    const b = occ('2027-01-02T15:00:00Z', '2027-01-02T19:00:00Z');
    const start = d('2027-01-02T13:00:00Z');
    const end = d('2027-01-02T17:30:00Z');
    expect(coversInterval([b, a], start, end)).toBe(true);
    expect(coversInterval([a], start, end)).toBe(false);
    expect(
      coversInterval([a, occ('2027-01-02T15:01:00Z', '2027-01-02T19:00:00Z')], start, end),
    ).toBe(false);
    expect(coversInterval([], start, end)).toBe(false);
  });

  it('a recurring Saturday window covers a tee time plus round length after DST', () => {
    // 8:00am EDT tee time on Sat 20 Mar, 270-minute round: 12:00Z–16:30Z, inside 11:00Z–17:00Z.
    const tee = d('2027-03-20T12:00:00Z');
    const end = new Date(tee.getTime() + 270 * 60_000);
    expect(windowsCover([saturdays], NY, tee, end)).toBe(true);
    // An 11am tee time runs past 1pm local.
    const late = d('2027-03-20T15:00:00Z');
    expect(windowsCover([saturdays], NY, late, new Date(late.getTime() + 270 * 60_000))).toBe(
      false,
    );
    // Not on a Sunday.
    const sunday = d('2027-03-21T12:00:00Z');
    expect(windowsCover([saturdays], NY, sunday, new Date(sunday.getTime() + 60_000))).toBe(false);
  });
});
