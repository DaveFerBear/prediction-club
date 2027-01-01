'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { clubSetupStatus } = require('@/lib/club-setup');
const { predictionLabel } = require('@/lib/prediction-labels');
const { predictionCopy } = require('@/lib/prediction-copy');

const ready = {
  id: 'wallet',
  provisioningStatus: 'READY',
  walletAddress: '0x' + '12'.repeat(20),
  automationReady: true,
  pUsdBalance: '1369862',
  balance: '1390275',
};

test('unavailable, disabled and provisioning wallets never request fresh trading permission', () => {
  for (const [status, state] of [
    ['loading', { wallet: null, isLoading: true }],
    ['unavailable', { wallet: null, error: new Error('wallet read failed') }],
    ['unavailable', { wallet: ready, error: new Error('stale data') }],
    ['disabled', { wallet: { ...ready, isDisabled: true } }],
    ['provisioning', { wallet: null, isInitializing: true }],
    ['provisioning', { wallet: { provisioningStatus: 'PROVISIONING' } }],
    ['unavailable', { wallet: { ...ready, walletAddress: null } }],
  ])
    assert.equal(clubSetupStatus(state, true), status);
  for (const pUsdBalance of [undefined, null, '', 'bad', '-1', '1.3']) {
    const wallet = { ...ready, automationReady: false, pUsdBalance };
    assert.equal(clubSetupStatus({ wallet }, true), 'unavailable');
  }
});

test('approval, setup retry and funding prompts respect the trading switch and the pUSD threshold', () => {
  assert.equal(clubSetupStatus({ wallet: null }, true), 'approval');
  assert.equal(clubSetupStatus({ wallet: { ...ready, automationReady: false } }, true), 'approval');
  assert.equal(
    clubSetupStatus({ wallet: null, initError: new Error('initialization failed') }, true),
    'retry'
  );
  assert.equal(clubSetupStatus({ wallet: { provisioningStatus: 'FAILED' } }, true), 'retry');
  for (const wallet of [
    null,
    ready,
    { ...ready, automationReady: false },
    { provisioningStatus: 'FAILED' },
  ])
    assert.equal(clubSetupStatus({ wallet }, false), 'paused');

  // The mixed ledger is above the minimum, but only pUSD counts for new orders.
  assert.equal(clubSetupStatus({ wallet: { ...ready, pUsdBalance: '999999' } }, true), 'fund');
  assert.equal(clubSetupStatus({ wallet: { ...ready, pUsdBalance: '1000000' } }, true), 'ready');
});

test('pending orders, pending results and cancelled orders have distinct labels', () => {
  const round = { marketEndAt: '2026-01-01T00:00:00.000Z' };
  const now = Date.parse(round.marketEndAt);
  const label = (status, when = now) => predictionLabel({ ...round, status }, when).text;
  assert.equal(label('PENDING'), 'Order pending');
  assert.equal(label('COMMITTED', now - 1), 'Live');
  assert.equal(label('COMMITTED'), 'Awaiting result');
  assert.equal(label('CANCELLED'), 'Cancelled');
  assert.equal(label('UNKNOWN'), 'Status unavailable');
});

test('resolved losses and unknown results never promise a payout', () => {
  const label = (status, outcome) =>
    predictionLabel({ status, outcome, targetOutcome: ' Yes ' }).text;
  assert.equal(label('RESOLVED', 'yes'), 'Won · payout pending');
  assert.equal(label('RESOLVED', 'No'), 'Lost · settlement pending');
  assert.equal(label('RESOLVED', null), 'Settlement pending');
  assert.equal(label('SETTLED', 'YES'), 'Won');
  assert.equal(label('SETTLED', 'no'), 'Lost');
  assert.equal(label('SETTLED', null), 'Settled');
});

test('the question only drops a suffix that repeats the club pick', () => {
  const pick = { marketTitle: 'Will it rain? — No', targetOutcome: 'No', outcome: null };
  assert.equal(predictionCopy(pick).question, 'Will it rain?');
  assert.equal(predictionCopy(pick).answer, 'No.');
  assert.equal(predictionCopy({ ...pick, targetOutcome: 'Yes' }).question, pick.marketTitle);
});

test('equal settlements have a neutral label and value either outcome at half a unit per share', () => {
  const { computeClubPerformanceFromRounds } = require('@/lib/performance');
  const now = new Date('2026-02-16T23:58:13.000Z');
  for (const targetOutcome of ['Yes', 'No']) {
    const predictionRound = {
      createdAt: now,
      marketTitle: 'Club pick',
      outcome: '50/50',
      status: 'RESOLVED',
      targetOutcome,
    };
    assert.equal(predictionLabel(predictionRound).text, '50/50 split · payout pending');
    const settled = predictionLabel({ ...predictionRound, status: 'SETTLED' });
    assert.equal(settled.text, '50/50 split');
    assert.equal(settled.variant, 'secondary');
    assert.match(predictionCopy(predictionRound).explanation, /0\.50 pUSD/);
    const { unrealizedPnl, simpleReturn } = computeClubPerformanceFromRounds([], 30, now, {
      members: [{ predictionRound, commitAmount: '1000000', orderPrice: '0.25' }],
      prices: new Map(),
    });
    // Four shares settling at 0.50 yield a 1 pUSD gain on 1 pUSD staked.
    assert.equal(unrealizedPnl, '1000000');
    assert.equal(simpleReturn, 1);
  }
});

test('half-point totals explain the club pick separately from the actual result', () => {
  const pick = { marketTitle: 'A vs. B: O/U 4.5', targetOutcome: 'Under', outcome: 'Over' };
  const display = predictionCopy(pick);
  assert.equal(display.question, 'Will A and B score 5 or more combined?');
  assert.equal(display.answer, 'No. 4 or fewer.');
  assert.match(display.explanation, /5 or more.*Over 4\.5/);
  assert.equal(predictionCopy({ ...pick, outcome: null }).explanation, null);
  assert.equal(predictionCopy({ ...pick, targetOutcome: 'Over' }).answer, 'Yes. 5 or more.');
  for (const marketTitle of ['A vs. B: O/U 4', 'A vs. B: Corners: O/U 4.5', 'Spread: A (-2.5)']) {
    assert.equal(predictionCopy({ ...pick, marketTitle }).question, marketTitle);
  }
});

// tsx runs these components with the classic JSX runtime in Node.
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { AppSessionContext } = require('@/hooks/use-app-session');
const { ClubTreasuryCard } = require('@/components/club/ClubTreasuryCard');
const account = { authenticated: true, user: { id: 'viewer' } };

test('fan club avatars cover the active roster and ordinary clubs retain their initials', () => {
  const { loadRoster, FAN_ROSTER } = require('@prediction-club/shared/predictions');
  const { ClubIcon, clubAvatarUrl } = require('@/components/club-icon');
  for (const { clubSlug } of loadRoster(FAN_ROSTER).clubs) {
    assert.match(
      clubAvatarUrl(clubSlug),
      /^https:\/\/pbs\.twimg\.com\/profile_images\/\d+\/[\w-]+_200x200\.(png|jpe?g)$/,
      clubSlug
    );
  }
  assert.equal(clubAvatarUrl('constructor'), null);
  assert.equal(clubAvatarUrl('weekend-watch'), null);
  const fallback = renderToStaticMarkup(
    React.createElement(ClubIcon, { name: 'Weekend Watch', slug: 'weekend-watch' })
  );
  assert.match(fallback, />WW</);
});

test('changing AI configuration leaves the same club card and byline unchanged', () => {
  const { ClubCard } = require('@/components/club-card');
  const { ClubHeroPanel } = require('@/components/club/ClubHeroPanel');
  const club = {
    name: 'Weekend Watch',
    slug: 'weekend-watch',
    isPublic: true,
    activeCommittedVolume: '0',
    _count: { members: 3, predictionRounds: 5 },
  };
  for (const component of [ClubCard, ClubHeroPanel]) {
    const render = (aiModel) =>
      renderToStaticMarkup(React.createElement(component, { club: { ...club, aiModel } }));
    assert.equal(render('GPT-5'), render(null));
    assert.doesNotMatch(render('GPT-5'), /AI enabled|GPT-5/);
  }
});

test('automatic trading consent discloses AI picks when configured and keeps spending terms visible', () => {
  const { ClubMemberActions } = require('@/components/club/ClubMemberActions');
  for (const status of ['approval', 'retry']) {
    const render = (aiModel) =>
      renderToStaticMarkup(
        React.createElement(ClubMemberActions, {
          slug: 'fixture',
          aiModel,
          isAdmin: false,
          setup: { status, wallet: null, redemption: {} },
        })
      );
    assert.match(
      render('GPT-5'),
      /admins or AI \(GPT-5\).*automatically.*unlimited permission.*Allow trading/
    );
    assert.doesNotMatch(render(null), /\bAI\b|GPT-5/);
  }
});

test('pick cards keep reasoning visible, financial details expandable and pending payouts explicit', () => {
  const { PredictionRoundListItem } = require('@/components/club/PredictionRoundListItem');
  const render = (status) =>
    renderToStaticMarkup(
      React.createElement(
        AppSessionContext.Provider,
        { value: account },
        React.createElement(PredictionRoundListItem, {
          round: {
            marketTitle: 'Will it rain?',
            marketSlug: 'rain',
            targetOutcome: 'Yes',
            outcome: 'Yes',
            commentary:
              '### Agent Commentary\n\nHeavy clouds.\n\n- Query: weather\n- Model: sample',
            createdAt: '2026-01-02',
            status,
            stakeTotal: '1000000',
            totalCommit: '1000000',
            totalPnl: '500000',
            _count: { members: 1 },
          },
        })
      )
    );
  const markup = render('SETTLED');
  assert.match(
    markup,
    /Correct.*Will it rain\?.*Yes\..*Heavy clouds\..*<details.*Total stake \$1\.00.*Model: sample/
  );
  assert.doesNotMatch(markup, /Agent Commentary/);
  assert.match(render('RESOLVED'), /Won · payout pending/);
});

function treasury(status, wallet = ready, approved = false) {
  return renderToStaticMarkup(
    React.createElement(
      AppSessionContext.Provider,
      { value: account },
      React.createElement(ClubTreasuryCard, {
        slug: 'fixture',
        setup: { status, wallet, redemption: { approved } },
      })
    )
  );
}

test('treasury keeps withdrawal and refresh available when new orders pause, and separates holdings from the recorded balance', () => {
  for (const status of ['ready', 'fund', 'approval', 'paused']) {
    const markup = treasury(status);
    assert.match(markup, /1\.369862 pUSD/);
    assert.match(
      markup,
      /<details\b[^>]*>.*?Club balance including older USDC\.e funds · \$1\.39.*?<\/details>/
    );
    assert.doesNotMatch(markup, /ledger/i);
    assert.doesNotMatch(markup, /Available|Withdrawals open soon/);
    assert.match(markup, />Withdraw<\/button>/);
    assert.match(markup, />Refresh<\/button>/);
    assert.equal(markup.includes('>Add money</button>'), status === 'ready');
  }
  const disabled = treasury('disabled', { ...ready, isDisabled: true });
  assert.doesNotMatch(disabled, />Withdraw<\/button>|>Add money<\/button>/);
});

test('payout consent shows the lasting scope before the action and preserves verification failures', () => {
  for (const adapter of ['standard', 'negative-risk']) {
    const wallet = {
      ...ready,
      redemptionApproval: { title: 'Club pick', roundId: 'round', adapter },
    };
    const markup = treasury('approval', wallet);
    const visible = markup.replace(/<details.*?<\/details>/g, '');
    assert.ok(visible.includes(`${adapter} redemption adapter`));
    assert.match(
      visible,
      /move all outcome tokens .*until you revoke permission.*Approve redemption/
    );
    assert.match(visible, /doesn’t allow pUSD spending/);
    assert.match(treasury('paused', wallet, true), /Waiting for settlement/);
  }
  const unavailable = treasury('unavailable', { ...ready, redemptionApproval: 'unavailable' });
  assert.match(unavailable, /Refresh to try again/);
  assert.doesNotMatch(unavailable, /Approve redemption|1\.369862/);
});

test('the header and account show the same balance with open stakes kept separate', () => {
  const { SWRConfig } = require('swr');
  const { Header } = require('@/components/header');
  const { AccountBalances } = require('@/components/account-balances');
  const wallet = {
    ...ready,
    club: { slug: 'active', name: 'Active club' },
    inPredictions: '2000000',
  };
  const fallback = {
    '/api/user/balance': { success: true, data: { balance: ready.balance, history: [] } },
    '/api/profile/wallets': {
      success: true,
      data: {
        inPredictions: wallet.inPredictions,
        wallets: [
          wallet,
          { ...wallet, id: 'former', club: null, balance: '0', inPredictions: null },
        ],
      },
    },
  };
  const render = (view) =>
    renderToStaticMarkup(
      React.createElement(
        AppSessionContext.Provider,
        { value: account },
        React.createElement(
          SWRConfig,
          { value: { fallback, revalidateOnMount: false } },
          React.createElement(view)
        )
      )
    );
  const header = render(Header);
  const profile = render(AccountBalances);
  for (const view of [header, profile]) {
    assert.match(view, />Balance<.*?\$1\.39</);
    assert.doesNotMatch(view, /ledger|\$3\.39/i);
  }
  assert.match(profile, />In predictions<.*?\$2\.00</);
  assert.match(profile, /\$2\.00 in predictions/);
  assert.equal(profile.match(/aria-label="Available to withdraw from /g)?.length, 1);
  assert.match(profile, /Membership inactive/);
});
