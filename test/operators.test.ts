import { beforeEach, describe, expect, it } from 'vitest';
import { setOperator } from '../src/services/operators.js';
import { fakeAuthAdmin } from './helpers/auth.js';

let fake: ReturnType<typeof fakeAuthAdmin>;

beforeEach(() => {
  fake = fakeAuthAdmin();
  fake.accounts.set('u1', { uid: 'u1', email: 'ops@condor.test', customClaims: { beta: true } });
});

describe('setOperator (npm run grant-operator)', () => {
  it('grants role: operator and keeps other claims', async () => {
    const result = await setOperator(fake.admin, ' OPS@condor.test ', true);
    expect(result).toEqual({ uid: 'u1', claims: { beta: true, role: 'operator' }, changed: true });
    expect(fake.accounts.get('u1')!.customClaims).toEqual({ beta: true, role: 'operator' });
  });

  it('is a no-op when already granted', async () => {
    await setOperator(fake.admin, 'ops@condor.test', true);
    fake.failNext.setCustomClaims = new Error('should not be called');
    const again = await setOperator(fake.admin, 'ops@condor.test', true);
    expect(again.changed).toBe(false);
  });

  it('revokes, keeping other claims', async () => {
    await setOperator(fake.admin, 'ops@condor.test', true);
    const result = await setOperator(fake.admin, 'ops@condor.test', false);
    expect(result.changed).toBe(true);
    expect(fake.accounts.get('u1')!.customClaims).toEqual({ beta: true });
  });

  it('404 for an unknown email', async () => {
    await expect(setOperator(fake.admin, 'nobody@condor.test', true)).rejects.toMatchObject({
      status: 404,
      code: 'user_not_found',
    });
  });

  it('refuses to make a club login an operator', async () => {
    fake.accounts.set('club_abc', { uid: 'club_abc', email: 'club@x.test', customClaims: {} });
    await expect(setOperator(fake.admin, 'club@x.test', true)).rejects.toMatchObject({
      status: 409,
      code: 'club_login',
    });
  });

  it('refuses to overwrite a different role claim', async () => {
    fake.accounts.set('u2', { uid: 'u2', email: 'x@condor.test', customClaims: { role: 'staff' } });
    await expect(setOperator(fake.admin, 'x@condor.test', true)).rejects.toMatchObject({
      code: 'role_conflict',
    });
  });
});
