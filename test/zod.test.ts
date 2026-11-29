import { describe, expect, it } from 'vitest';
import {
  caddieAffiliationInsertSchema,
  caddieAffiliationUpdateSchema,
  caddieInsertSchema,
  clubInsertSchema,
  clubMembershipInsertSchema,
  clubMembershipUpdateSchema,
  clubUpdateSchema,
  golferInsertSchema,
  serverOwned,
  userInsertSchema,
} from '../src/db/zod.js';

const uuid = '3f1e7a52-8a7b-4c33-9a43-5d6b1c2e9f10';

const club = {
  userId: uuid,
  name: 'Pine Valley',
  address: '1 East Atlantic Ave',
  zipcode: '08021',
  timezone: 'America/New_York',
};

describe('drizzle-zod schemas', () => {
  it('accepts a valid club and leaves defaults to the database', () => {
    const parsed = clubInsertSchema.parse(club);
    expect(parsed).toEqual(club);
  });

  it('rejects an invalid timezone, ZIP code and logo URL', () => {
    const result = clubInsertSchema.safeParse({
      ...club,
      timezone: 'Mars/Olympus',
      zipcode: 'abc',
      logoUrl: 'ftp://x',
    });
    expect(result.success).toBe(false);
    const paths = result.error!.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['timezone', 'zipcode', 'logoUrl']));
  });

  it('allows partial club updates but still validates them', () => {
    expect(clubUpdateSchema.parse({ defaultRoundMinutes: 240 })).toEqual({
      defaultRoundMinutes: 240,
    });
    expect(clubUpdateSchema.safeParse({ caddieResponseWindowMinutes: 0 }).success).toBe(false);
    expect(clubUpdateSchema.parse({ maxLoopsPerCaddiePerDay: null })).toEqual({
      maxLoopsPerCaddiePerDay: null,
    });
  });

  it('validates golfer handicap to one decimal within range', () => {
    const golfer = { userId: uuid, name: 'Ada', zipcode: '94110' };
    expect(golferInsertSchema.parse({ ...golfer, handicap: -2.3 }).handicap).toBe(-2.3);
    expect(golferInsertSchema.parse({ ...golfer, handicap: null }).handicap).toBeNull();
    expect(golferInsertSchema.safeParse({ ...golfer, handicap: 55 }).success).toBe(false);
    expect(golferInsertSchema.safeParse({ ...golfer, handicap: 1.25 }).success).toBe(false);
  });

  it('validates caddie status and experience', () => {
    const caddie = { userId: uuid, name: 'Sam' };
    expect(caddieInsertSchema.parse({ ...caddie, status: 'inactive' }).status).toBe('inactive');
    expect(caddieInsertSchema.safeParse({ ...caddie, status: 'retired' }).success).toBe(false);
    expect(caddieInsertSchema.safeParse({ ...caddie, yearsExperience: -1 }).success).toBe(false);
  });

  it('validates user email and phone, and requires firebase_uid', () => {
    expect(userInsertSchema.safeParse({ firebaseUid: 'abc', email: 'a@b.co' }).success).toBe(true);
    expect(userInsertSchema.safeParse({ firebaseUid: 'abc', email: 'nope' }).success).toBe(false);
    expect(userInsertSchema.safeParse({ email: 'a@b.co' }).success).toBe(false);
    expect(userInsertSchema.safeParse({ firebaseUid: 'abc', phone: '+14155550123' }).success).toBe(
      true,
    );
    expect(userInsertSchema.safeParse({ firebaseUid: 'abc', phone: '555-1234' }).success).toBe(
      false,
    );
  });

  it('can strip server-owned columns for request bodies', () => {
    const body = golferInsertSchema.omit(serverOwned);
    expect(Object.keys(body.shape)).not.toContain('id');
    expect(Object.keys(body.shape)).not.toContain('createdAt');
  });
});

describe('membership and affiliation schemas', () => {
  it('validates club memberships', () => {
    const m = { golferId: uuid, clubId: uuid };
    expect(clubMembershipInsertSchema.parse(m)).toEqual(m);
    expect(clubMembershipInsertSchema.parse({ ...m, role: 'guest', memberNumber: ' 42 ' })).toEqual(
      { ...m, role: 'guest', memberNumber: '42' },
    );
    expect(clubMembershipInsertSchema.safeParse({ ...m, role: 'owner' }).success).toBe(false);
    expect(clubMembershipInsertSchema.safeParse({ ...m, status: 'approved' }).success).toBe(false);
    expect(clubMembershipInsertSchema.safeParse({ ...m, memberNumber: '  ' }).success).toBe(false);
    expect(clubMembershipInsertSchema.safeParse({ golferId: uuid }).success).toBe(false);
    expect(clubMembershipUpdateSchema.parse({ status: 'revoked' })).toEqual({ status: 'revoked' });
  });

  it('validates caddie affiliations', () => {
    const a = { caddieId: uuid, clubId: uuid, suggestedRateCents: 12500 };
    expect(caddieAffiliationInsertSchema.parse(a)).toEqual(a);
    expect(caddieAffiliationInsertSchema.safeParse({ ...a, suggestedRateCents: -1 }).success).toBe(
      false,
    );
    expect(caddieAffiliationInsertSchema.safeParse({ ...a, suggestedRateCents: 1.5 }).success).toBe(
      false,
    );
    // Rate is optional: a caddie can apply first and set it later.
    expect(caddieAffiliationInsertSchema.parse({ caddieId: uuid, clubId: uuid })).toEqual({
      caddieId: uuid,
      clubId: uuid,
    });
    expect(caddieAffiliationUpdateSchema.parse({ suggestedRateCents: null })).toEqual({
      suggestedRateCents: null,
    });
    expect(caddieAffiliationInsertSchema.safeParse({ ...a, status: 'active' }).success).toBe(false);
    expect(caddieAffiliationUpdateSchema.parse({ status: 'approved', level: 'honor' })).toEqual({
      status: 'approved',
      level: 'honor',
    });
    expect(caddieAffiliationUpdateSchema.safeParse({ loopsCompleted: -1 }).success).toBe(false);
  });
});
