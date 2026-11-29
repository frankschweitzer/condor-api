import { describe, expect, it } from 'vitest';
import {
  caddieInsertSchema,
  clubInsertSchema,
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
