import assert from 'node:assert/strict';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import { entitlementEndsAt } from '../services/premium.ts';
import { signAuthToken, verifyAuthToken } from '../utils/jwt.ts';

process.env.JWT_SECRET = 'test-secret';

test('only tokens we signed are accepted', () => {
  assert.equal(verifyAuthToken(signAuthToken('u1', 'a@example.com'))?.userId, 'u1');
  assert.equal(verifyAuthToken('u1'), null, 'a bare user id');
  assert.equal(verifyAuthToken(jwt.sign({ userId: 'u1' }, 'other-secret')), null, 'wrong secret');
  assert.equal(
    verifyAuthToken(jwt.sign({ userId: 'u1' }, '', { algorithm: 'none' })),
    null,
    'unsigned'
  );
});

test('an expired token we signed still works, so nobody is signed out', () => {
  const expired = jwt.sign({ userId: 'u1' }, 'test-secret', { expiresIn: -60 });
  assert.equal(verifyAuthToken(expired)?.userId, 'u1');
});

test('entitlement end date covers lifetime, expired and grace periods', () => {
  const past = '2020-01-01T00:00:00Z';
  const future = '2099-01-01T00:00:00Z';
  assert.equal(entitlementEndsAt(undefined), 0);
  assert.equal(entitlementEndsAt({ expires_date: null }), Infinity);
  assert.equal(entitlementEndsAt({ expires_date: past }), Date.parse(past));
  assert.equal(
    entitlementEndsAt({ expires_date: past, grace_period_expires_date: future }),
    Date.parse(future)
  );
  assert.equal(entitlementEndsAt({ expires_date: 'nonsense' }), 0);
});
