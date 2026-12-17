'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createECDH } = require('node:crypto');
const { p256 } = require('@noble/curves/p256');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');
const { parseSignature, recoverMessageAddress, hexToString } = require('viem');
const { deriveSafe } = require('@polymarket/builder-relayer-client/dist/builder/derive');
const { getContractConfig } = require('@polymarket/builder-relayer-client/dist/config');
const {
  buildSafeTransactionRequest,
} = require('@polymarket/builder-relayer-client/dist/builder/safe');

const backend = createECDH('prime256v1');
backend.generateKeys();
Object.assign(process.env, {
  TURNKEY_ORGANIZATION_ID: 'fixture',
  TURNKEY_API_BASE_URL: 'https://turnkey.invalid',
  TURNKEY_API_PUBLIC_KEY: backend.getPublicKey('hex', 'compressed'),
  TURNKEY_API_PRIVATE_KEY: backend.getPrivateKey('hex'),
  POLYMARKET_RELAYER_URL: 'https://relay.invalid',
  POLY_BUILDER_API_KEY: 'fixture',
  POLY_BUILDER_PASSPHRASE: 'test',
  POLY_BUILDER_SECRET: Buffer.alloc(32, 8).toString('base64'),
});
require('./fixtures.cjs');
const { withdrawalNonce, withdrawalPayload } = require('@/lib/withdrawal');
const { confirmReceivingWallet } = require('@/lib/withdrawal-signer');
const { prepareRelay } = require('@/lib/withdrawal-relay');
const identityFile = require.resolve('@/lib/turnkey-auth');
const actual = require(identityFile);
let expectedNonce;
require.cache[identityFile].exports = {
  ...actual,
  verifyGoogleIdentity: async (token, nonce) => {
    assert.equal(token, 'fixture');
    assert.equal(nonce, expectedNonce);
  },
};
delete require.cache[require.resolve('@/lib/turnkey-server')];
const { signInteractiveWithdrawal } = require('@/lib/turnkey-server');
require.cache[identityFile].exports = actual;

const owner = privateKeyToAccount(generatePrivateKey());
const receiver = privateKeyToAccount(generatePrivateKey());
const contracts = getContractConfig(137).SafeContracts;
const plan = {
  walletId: 'test',
  safe: deriveSafe(owner.address, contracts.SafeFactory),
  owner: owner.address,
  organizationId: 'org-admin',
  asset: 'pUSD',
  amount: '1369862',
  destination: receiver.address,
  nonce: '8',
  timestampMs: String(Date.now()),
};
const digest = (text) => createHash('sha256').update(text, 'utf8').digest();

test('interactive withdrawal binds browser, recipient, authenticated Turnkey user and Safe signature', async (t) => {
  assert.equal(
    withdrawalNonce('03' + '01'.repeat(32)),
    '02b1b4332e82828e8492fc6544758a2e12737c3bb760c9c02e60d77dae058c88'
  );
  let account = receiver.address;
  global.window = {
    ethereum: {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts') return [account];
        if (method === 'eth_chainId') return '0x89';
        assert.equal(method, 'personal_sign');
        assert.equal(params[1], receiver.address);
        return receiver.signMessage({ message: hexToString(params[0]) });
      },
    },
  };
  const { nonce, proof } = await confirmReceivingWallet(plan);
  const signed = { ...proof, oidcToken: 'fixture' };
  expectedNonce = digest(proof.publicKey).toString('hex');
  assert.equal(nonce, expectedNonce);
  assert.notEqual(proof.publicKey, process.env.TURNKEY_API_PUBLIC_KEY);
  const { message, id } = withdrawalPayload(plan);
  assert.equal(
    await recoverMessageAddress({ message, signature: proof.destinationSignature }),
    receiver.address
  );
  account = owner.address;
  await assert.rejects(confirmReceivingWallet(plan), /primary/);
  let signs = 0;
  t.mock.method(global, 'fetch', async (url, init) => {
    const { publicKey, signature } = JSON.parse(
      Buffer.from(init.headers['X-Stamp'], 'base64url').toString()
    );
    if (!p256.verify(signature, digest(init.body), publicKey, { lowS: false }))
      return new Response('', { status: 401 });
    const activity = { status: 'ACTIVITY_STATUS_COMPLETED', organizationId: 'org-admin' };
    if (url.endsWith('/oauth_login')) {
      assert.equal(publicKey, process.env.TURNKEY_API_PUBLIC_KEY);
      assert.equal(JSON.parse(init.body).parameters.publicKey, proof.publicKey);
      return Response.json({ activity });
    }
    assert.equal(publicKey, proof.publicKey);
    if (url.endsWith('/whoami'))
      return Response.json({ organizationId: 'org-admin', userId: 'end-admin' });
    assert.equal(url, 'https://turnkey.invalid/public/v1/submit/sign_raw_payload');
    signs++;
    const body = JSON.parse(init.body);
    assert.equal(body.parameters.signWith, owner.address);
    const sig = await owner.sign({ hash: '0x' + body.parameters.payload });
    const { r, s, yParity } = parseSignature(sig);
    return Response.json({
      activity: { ...activity, result: { signRawPayloadResult: { r, s, v: String(yParity) } } },
    });
  });
  await assert.rejects(signInteractiveWithdrawal(plan, signed, 'other'), /identity/);
  await assert.rejects(
    signInteractiveWithdrawal({ ...plan, amount: '1369863' }, signed, 'end-admin')
  );
  assert.equal(signs, 0);
  const signature = await signInteractiveWithdrawal(plan, signed, 'end-admin');
  assert.equal(await recoverMessageAddress({ message: { raw: id }, signature }), owner.address);
  assert.equal(signs, 1);
});

test('withdrawal relay matches pinned Safe SDK for pUSD and legacy USDC.e without requesting another signature', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (const asset of ['pUSD', 'USDC.e']) {
    const intent = { ...plan, asset };
    const { id, to, data } = withdrawalPayload(intent);
    const signMessage = async (hash) => owner.signMessage({ message: { raw: hash } });
    const sdk = await buildSafeTransactionRequest(
      { signMessage },
      {
        chainId: 137,
        nonce: intent.nonce,
        from: intent.owner,
        transactions: [{ operation: 0, value: '0', to, data }],
      },
      contracts,
      'withdrawal:' + id
    );
    let sent;
    global.fetch = async (url, init) => {
      assert.equal(String(url), 'https://relay.invalid/submit');
      sent = JSON.parse(init.body);
      return Response.json({ transactionID: 'test' });
    };
    const submit = await prepareRelay(intent, await signMessage(id));
    assert.equal(sent, undefined);
    assert.equal(await submit(), 'test');
    assert.deepEqual(sent, sdk);
  }
});
