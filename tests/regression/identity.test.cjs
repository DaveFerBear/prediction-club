'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { db, request } = require('./fixtures.cjs');
const { POST } = require('@/app/api/auth/turnkey/login/route');
const { getOrCreateUserFromTurnkeyIdentity } = require('@/lib/auth');
const { verifyGoogleIdentity } = require('@/lib/turnkey-auth');
const { generateKeyPair, SignJWT } = require('jose');

test('sign-in never issues sessions for a supplied identity or unsigned Google claims', async () => {
  for (const body of [
    { turnkeySubOrgId: 'org-admin', turnkeyEndUserId: 'end-admin' },
    { oidcToken: 'x.y.z' },
  ]) {
    const response = await POST(request(null, 'POST', body));
    assert.ok([400, 401].includes(response.status));
    assert.equal(response.headers.has('set-cookie'), false);
  }
});

test('sign-in cannot assign roles and preserves the stored role during identity updates', async () => {
  const response = await POST(request(null, 'POST', { oidcToken: 'x.y.z', role: 'ADMIN' }));
  assert.equal(response.status, 400);
  assert.equal(response.headers.has('set-cookie'), false);

  const identity = { turnkeySubOrgId: 'org-new', turnkeyEndUserId: 'end-new' };
  const user = await getOrCreateUserFromTurnkeyIdentity(identity);
  assert.equal(user.role, 'USER');
  await db.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } });
  const updated = await getOrCreateUserFromTurnkeyIdentity({
    ...identity,
    email: 'new@example.org',
  });
  assert.equal(updated.id, user.id);
  assert.equal(updated.email, 'new@example.org');
  assert.equal(updated.role, 'ADMIN');
});

test('Google identity requires issuer, audience, expiry, verified email and the signing nonce', async () => {
  const keys = await generateKeyPair('RS256');
  const client = 'fixture.apps.googleusercontent.com';
  const token = (overrides) =>
    new SignJWT({
      sub: '123',
      email: 'alice@example.org',
      email_verified: true,
      nonce: 'abc',
      iss: 'https://accounts.google.com',
      aud: client,
      exp: Math.floor(Date.now() / 1000) + 60,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .sign(keys.privateKey);
  const check = async (overrides) =>
    verifyGoogleIdentity(await token(overrides), 'abc', client, async () => keys.publicKey);
  assert.equal((await check({})).sub, '123');
  for (const bad of [
    { exp: 1 },
    { iss: 'http://localhost' },
    { aud: 'another-app' },
    { email_verified: false },
    { nonce: 'bad' },
  ]) {
    await assert.rejects(check(bad));
  }
});
