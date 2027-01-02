import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { toHex, type Hex, type TransactionReceipt } from 'viem';
import { audit, type ChainReader, type Position } from '../reconciliation/audit';
import { readSnapshot } from '../reconciliation/reader';

const safe = toHex(13, { size: 20 });
const word = (n: number) => toHex(n, { size: 32 });
const digest = (n: number) => n.toString(16).padStart(32, '0');
const commit = { kind: 'COMMIT', amount: '-1000000', asset: 'pUSD', safe, tx: null } as const;

function member(id: number, overrides: Partial<Position> = {}): Position {
  return {
    club: 'alpha',
    round: digest(id),
    ref: digest(100 + id),
    orphan: false,
    status: 'SETTLED',
    closed: true,
    stake: '1000000',
    condition: word(id),
    token: String(id),
    cost: '1000000',
    pnl: '-1000000',
    payout: '0',
    redeemed: '0',
    orderId: word(100 + id),
    orderStatus: 'MATCHED',
    matched: '2.0000',
    taking: '2000000',
    timeMs: '1751200000000',
    buyHashes: [word(200 + id)],
    payoutHash: null,
    entries: [commit],
    ...overrides,
  };
}

function win(id: number, overrides: Partial<Position> = {}): Position {
  const payoutHash = word(300 + id);
  return member(id, {
    payoutHash,
    payout: '1900000',
    redeemed: '1900000',
    pnl: '900000',
    entries: [commit, { ...commit, kind: 'PAYOUT', amount: '1900000', tx: payoutHash }],
    ...overrides,
  });
}

const chain: ChainReader = {
  receipt: async (transactionHash) =>
    ({ transactionHash, blockNumber: BigInt(transactionHash) }) as TransactionReceipt,
  outcome: async () => 'loss',
  findFills: async () => [],
};
const winning: ChainReader = { ...chain, outcome: async () => 'win' };
const checks = {
  buy: (_receipts: TransactionReceipt[], { orderId }: { orderId: string | null }) => ({
    orderId: (orderId?.toLowerCase() ?? word(101)) as Hex,
    cost: 1_009_999n,
    shares: 2_000_000n,
    grossShares: 2_000_000n,
  }),
  payout: () => 2_000_000n,
};

test('audit keeps club deltas, stored P&L, signed ledger and verified cohort separate', async () => {
  const rows = [
    win(1, { status: 'RESOLVED', pnl: '920000', redeemed: '1800000', stake: '900000' }),
    member(2, { buyHashes: null, entries: [{ ...commit, amount: '-900000' }] }),
    member(3, {
      club: 'beta',
      entries: [
        { ...commit, amount: '-1200000' },
        { ...commit, kind: 'ADJUSTMENT', amount: '200000' },
      ],
    }),
  ];
  const {
    clubs: [alpha, beta],
    exceptions,
  } = await audit(
    rows,
    {
      ...chain,
      outcome: async (_, token) => (token === '1' ? 'win' : 'loss'),
    },
    checks
  );
  assert.equal(alpha.recordedPnl, '-0.1');
  assert.equal(alpha.storedMinusRecorded, '0.02');
  assert.equal(alpha.ledgerMinusRecorded, '0.1');
  assert.equal(alpha.verifiedMembers, 1);
  assert.equal(alpha.unresolvedMembers, 1);
  assert.equal(alpha.recordedOnVerified, '0.9');
  assert.equal(alpha.verifiedPnl, '0.990001');
  assert.equal(alpha.verifiedDelta, '0.090001');
  assert.equal(alpha.verifiedCostEffect, '-0.009999');
  assert.equal(alpha.verifiedPayoutEffect, '0.1');
  assert.equal(alpha.changedMembers, 1);
  assert.equal(alpha.stakeMismatches, 1);
  assert.equal(alpha.issues.redeemed_vs_payout, 1);
  assert.equal(alpha.issues.missing_buy_reference, 1);
  assert.equal(beta.ledgerMinusRecorded, '0');
  assert.equal(beta.recordedPnl, '-1');
  assert.equal(beta.verifiedDelta, '-0.009999');
  assert.equal(beta.costEffectOnPnl, '-0.009999');
  assert.equal(exceptions[1].pnlDelta, null);
  assert.ok(!JSON.stringify(exceptions).includes(safe));
  assert.ok(!JSON.stringify(exceptions).includes(word(201)));
});

test('split payouts reconcile only with a receipt for half the verified net shares', async () => {
  const split: ChainReader = { ...chain, outcome: async () => 'split' };
  const {
    clubs: [club],
  } = await audit([win(1), member(2), win(3)], split, {
    buy: (receipts, order) => ({
      ...checks.buy(receipts, order),
      shares: 1_999_999n,
    }),
    payout: (_, expected) =>
      expected.tokenId === '1' && expected.splitShares === 1_999_999n ? 999_999n : 2_000_000n,
  });
  assert.equal(club.verifiedMembers, 1);
  assert.equal(club.verifiedPnl, '-0.01');
  assert.equal(club.issues.split_without_receipt, 1);
  assert.equal(club.issues.swept_quantity_mismatch, 1);
  assert.equal(club.issues.payout_vs_chain, 1);
});

test('unverified winnings, failed lookups or a swept quantity never become zero profit', async () => {
  const rows = [
    win(1, { payoutHash: null, entries: [commit] }),
    win(2, { payoutHash: word(111) }),
    win(3),
    win(4),
    win(5),
  ];
  const {
    clubs: [club],
    exceptions,
  } = await audit(
    rows,
    {
      ...winning,
      outcome: async (_, token) => {
        if (token === '5') throw new Error('secret');
        return 'win';
      },
      receipt: async (hash) => {
        if (hash === word(304)) throw new Error('private URL');
        return chain.receipt(hash);
      },
    },
    { ...checks, payout: () => 4_000_000n }
  );
  assert.equal(club.verifiedPnl, null);
  assert.equal(club.verifiedDelta, null);
  assert.equal(club.verifiedCosts, 5);
  assert.equal(club.costEffectOnPnl, '-0.049995');
  for (const key of [
    'win_without_receipt',
    'conflicting_payout_reference',
    'swept_quantity_mismatch',
    'payout_receipt_unavailable',
    'outcome_unverified',
  ])
    assert.equal(club.issues[key], 1, key);
  assert.ok(exceptions.every((e) => e.pnlDelta === null));
  assert.doesNotMatch(JSON.stringify(exceptions), /secret|private URL/);
});

test('post-lookup hashes and decoded order IDs cannot be counted in two clubs', async () => {
  for (const buyHashes of [null, [word(202)]]) {
    const { clubs } = await audit(
      [member(1, { orderId: null }), member(2, { club: 'beta', orderId: word(101), buyHashes })],
      { ...chain, findFills: async () => [word(201)] },
      checks
    );
    for (const club of clubs) {
      assert.equal(club.verifiedMembers, 0);
      assert.equal(club.costEffectOnPnl, null);
      assert.equal(club.issues.reused_order, 1);
      if (!buyHashes) assert.equal(club.issues.reused_buy_receipt, 1);
    }
  }
});

test('a payout before the final fill cannot verify the position, even for identical shares', async () => {
  const {
    clubs: [club],
  } = await audit([win(1, { buyHashes: [word(200), word(400)] })], winning, checks);
  assert.equal(club.verifiedMembers, 0);
  assert.equal(club.issues.payout_not_after_buy, 1);
});

test('unsupported asset units are never silently added into a ledger total', async () => {
  const {
    clubs: [club],
  } = await audit(
    [member(1), member(2, { entries: [{ ...commit, asset: 'unknown' }] })],
    chain,
    checks
  );
  assert.equal(club.verifiedMembers, 1);
  assert.equal(club.ledgerMinusRecorded, null);
  assert.equal(club.issues.unknown_collateral, 1);
});

test('missing quantities, conflicting fills and wallet mismatches block cost verification', async () => {
  const {
    clubs: [club],
  } = await audit(
    [
      member(1, { taking: '5' }),
      member(2, { taking: null, matched: null }),
      member(3, {
        entries: [
          commit,
          { ...commit, kind: 'ADJUSTMENT', amount: '1', safe: toHex(9, { size: 20 }) },
        ],
      }),
      member(4, { buyHashes: ['untrusted'] }),
      member(5, { entries: [commit, commit] }),
    ],
    chain,
    checks
  );
  assert.equal(club.verifiedDelta, null);
  assert.equal(club.issues.incomplete_fill_evidence, 2);
  assert.equal(club.issues.wallet_mismatch, 2);
  assert.equal(club.issues.invalid_buy_reference, 1);
  assert.equal(club.issues.invalid_commit, 1);
});

test('one receipt or unallocated legacy shares cannot justify overlapping wins', async () => {
  const first = win(1);
  const {
    clubs: [club],
  } = await audit(
    [
      first,
      win(2, { payoutHash: first.payoutHash, entries: first.entries }),
      win(3),
      member(4, { token: '3', closed: false, status: 'COMMITTED' }),
    ],
    winning,
    checks
  );
  assert.equal(club.issues.reused_payout_receipt, 2);
  assert.equal(club.issues.overlapping_claim, 1);
  assert.equal(club.openMembers, 1);
  assert.equal(club.verifiedMembers, 0);
});

test('open, cancelled, released, orphan and empty records stay outside realized P&L', async () => {
  const {
    clubs: [club],
    exceptions,
  } = await audit(
    [
      member(1, { closed: false, status: 'PENDING', cost: '0', stake: '0', entries: [] }),
      member(2, { closed: false, status: 'CANCELLED' }),
      member(3, {
        orderStatus: 'RELEASED',
        stake: '0',
        cost: '0',
        entries: [commit, { ...commit, kind: 'ADJUSTMENT', amount: '1000000' }],
      }),
      member(4, {
        orphan: true,
        closed: false,
        status: null,
        round: null,
        cost: null,
        payout: null,
        pnl: null,
        redeemed: null,
        entries: [{ ...commit, kind: 'PAYOUT', amount: '30000' }],
      }),
      member(5, { ref: null, entries: [], stake: '0' }),
    ],
    chain,
    checks
  );
  assert.equal(club.settledMembers, 0);
  assert.equal(club.openMembers, 1);
  assert.equal(club.recordedPnl, '0');
  assert.equal(club.verifiedDelta, null);
  assert.equal(club.emptyRounds, 1);
  assert.equal(club.unmatchedLedgerGroups, 1);
  assert.equal(club.unmatchedLedgerNet, '0.03');
  assert.equal(club.excludedWithBalance, 1);
  assert.equal(club.excludedLedgerNet, '-1');
  assert.ok(exceptions.some((i) => i.issues.includes('unmatched_ledger')));
  assert.ok(exceptions.some((i) => i.issues.includes('excluded_ledger_balance')));
});

test('audit preserves bigint precision and handles legacy gross and net share amounts', async () => {
  const cost = '9007199254740993000001';
  const {
    clubs: [club],
  } = await audit(
    [
      member(1, {
        cost,
        stake: cost,
        pnl: '-' + cost,
        entries: [{ ...commit, amount: '-' + cost, asset: 'USDC.e' }],
        taking: '1.95',
      }),
    ],
    chain,
    {
      ...checks,
      buy: () => ({
        orderId: word(101),
        cost: BigInt(cost) - 1n,
        grossShares: 2_000_000n,
        shares: 1_950_000n,
      }),
    }
  );
  assert.equal(club.recordedPnl, '-9007199254740993.000001');
  assert.equal(club.verifiedDelta, '0.000001');
});

test('reader accepts only a complete consistent snapshot across ordered SELECT pages', async () => {
  const meta = { fingerprint: digest(1), total: '501', readAt: new Date().toISOString() };
  const first = Array(500).fill(meta);
  const read = (sql: string) => {
    assert.match(sql, /^WITH ledger AS/);
    assert.doesNotMatch(
      sql,
      /;|\b(INSERT|UPDATE|DELETE|CREATE|DROP|GRANT|ALTER|LOCK|TRUNCATE|CALL)\b/i
    );
    assert.match(sql, /ORDER BY club, round, ref\s+LIMIT 500 OFFSET (0|500)$/);
    return sql.endsWith('OFFSET 0') ? first : [meta];
  };
  assert.equal(readSnapshot(read).rows.length, 501);
  assert.throws(
    () =>
      readSnapshot((sql) =>
        sql.endsWith('OFFSET 0') ? first : [{ ...meta, fingerprint: digest(2) }]
      ),
    /changed/
  );
  assert.throws(() => readSnapshot(() => []), /truncated/);
  assert.throws(() => readSnapshot(() => [{}]), /metadata/);
  assert.throws(
    () =>
      readSnapshot(() => [
        { ...meta, total: '1' },
        { ...meta, total: '1' },
      ]),
    /Incomplete/
  );
  await assert.rejects(audit([member(1), member(1)], chain, checks), /Duplicate/);
  await assert.rejects(audit([member(1, { cost: '1.2' })], chain, checks), /Invalid round/);
});

test('audit CLI refuses apply flags and cannot fall back to an application connection', () => {
  for (const args of [['--apply'], []]) {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve(__dirname, '../scripts/reconcile-pnl.ts'), ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          DATABASE_READONLY_URL: '',
          DATABASE_URL: 'postgres://owner:private-key@invalid.example/db',
        },
      }
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(
      result.stderr,
      args.length ? /Only a read-only audit/ : /Missing DATABASE_READONLY_URL/
    );
    assert.doesNotMatch(result.stderr, /private-key/);
  }
});
