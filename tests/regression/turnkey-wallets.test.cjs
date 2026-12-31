'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { getAddress } = require('viem');

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
Object.assign(process.env, {
  DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/unused',
  TURNKEY_ORGANIZATION_ID: 'parent',
  TURNKEY_API_BASE_URL: 'https://turnkey.invalid',
  TURNKEY_API_PUBLIC_KEY: 'fixture',
  TURNKEY_API_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const {
  createClubWalletForSubOrganization,
  resolveTurnkeyIdentityFromOidcToken,
} = require('@/lib/turnkey-server');

function account(index) {
  return {
    walletId: 'wallet-' + index,
    walletAccountId: 'account-' + index,
    address: '0x' + (0xabcdef + index).toString(16).padStart(40, '0'),
  };
}

function mockTurnkey(t, initialSize, filterResult) {
  const inventory = Array.from({ length: initialSize }, (_, i) => account(i));
  const created = [];
  const lookups = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === 'https://turnkey.invalid/public/v1/query/list_suborgs') {
      return Response.json({ organizationIds: ['agent'] });
    }
    assert.equal(body.organizationId, 'agent');
    if (url === 'https://turnkey.invalid/public/v1/query/list_users') {
      return Response.json({ users: [{ userId: 'owner' }] });
    }
    if (url === 'https://turnkey.invalid/public/v1/submit/create_wallet') {
      created.push(body.parameters.walletName);
      const { walletId, address } = account(inventory.length);
      inventory.push(account(inventory.length));
      const createWalletResult = { walletId, addresses: [getAddress(address)] };
      return Response.json({ activity: { result: { createWalletResult } } });
    }
    assert.equal(url, 'https://turnkey.invalid/public/v1/query/list_wallet_accounts');
    lookups.push(body);
    const page = body.walletId
      ? inventory.filter((a) => a.walletId === body.walletId)
      : inventory.slice(0, 10);
    return Response.json({ accounts: filterResult ? filterResult(page) : page });
  });
  return { created, lookups };
}

test('clubs sharing an ID prefix find their own accounts past the first ten', async (t) => {
  const { created, lookups } = mockTurnkey(t, 24);
  for (const i of [24, 25]) {
    const wallet = await createClubWalletForSubOrganization({
      subOrganizationId: 'agent',
      clubId: 'sameprefix' + i,
    });
    const { walletId, walletAccountId, address } = account(i);
    assert.deepEqual(wallet, { walletId, walletAccountId, walletAddress: address });
  }
  assert.deepEqual(created, ['Club sameprefix24 Wallet', 'Club sameprefix25 Wallet']);
  assert.deepEqual(lookups, [
    { organizationId: 'agent', walletId: 'wallet-24' },
    { organizationId: 'agent', walletId: 'wallet-25' },
  ]);
});

test('a missing, ambiguous or mismatched new account fails without fallback or re-creation', async (t) => {
  for (const [name, change] of [
    ['missing', () => []],
    ['different wallet', ([a]) => [{ ...a, walletId: 'other' }]],
    ['different address', ([a]) => [{ ...a, address: account(0).address }]],
    ['missing account ID', ([a]) => [{ ...a, walletAccountId: '' }]],
    ['ambiguous', ([a]) => [a, { ...a, walletAccountId: 'other' }]],
  ]) {
    await t.test(name, async (t) => {
      const { created, lookups } = mockTurnkey(t, 10, change);
      await assert.rejects(
        createClubWalletForSubOrganization({ subOrganizationId: 'agent', clubId: 'club' }),
        /Unable to verify newly created wallet account/
      );
      assert.equal(created.length, 1);
      assert.equal(lookups.length, 1);
    });
  }
});

test('sign-in uses the default wallet creation receipt without relisting the organization', async (t) => {
  const { created, lookups } = mockTurnkey(t, 0);
  const identity = await resolveTurnkeyIdentityFromOidcToken('fixture');
  assert.equal(identity.walletAddress, getAddress(account(0).address));
  assert.deepEqual(created, ['Default Wallet']);
  assert.deepEqual(lookups, [{ organizationId: 'agent' }]);
});

test('existing sign-in still selects the first account without creating a wallet', async (t) => {
  const { created } = mockTurnkey(t, 24);
  const identity = await resolveTurnkeyIdentityFromOidcToken('fixture');
  assert.equal(identity.walletAddress, account(0).address);
  assert.deepEqual(created, []);
});
