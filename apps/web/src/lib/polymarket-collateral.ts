import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { encodeFunctionData, erc20Abi, erc1155Abi, maxUint256, type Address } from 'viem';
import { createPolymarketPublicClient, getPusdTokenAddress } from './polymarket';

// CTF negative-risk orders still require the Neg Risk Adapter. The two redemption
// adapters only move outcome tokens, so neither receives an ERC-20 allowance.
const spenders = Object.freeze([
  contracts.exchange,
  contracts.negRiskExchange,
  contracts.negRiskAdapter,
]);
const operators = Object.freeze([
  ...spenders,
  contracts.collateralAdapter,
  contracts.negRiskCollateralAdapter,
]);
export { spenders as tradingSpenders, operators as tradingOperators };

export function tradingStatus(balance: bigint, allowances: bigint[], approvals: boolean[]) {
  if (allowances.length !== spenders.length || approvals.length !== operators.length) {
    throw new Error('Incomplete Polymarket approval check');
  }
  const missingSpenders = spenders.filter((_, i) => allowances[i] !== maxUint256);
  const missingOperators = operators.filter((_, i) => !approvals[i]);
  return {
    balance,
    ready: missingSpenders.length === 0 && missingOperators.length === 0,
    missingSpenders,
    missingOperators,
  };
}

export async function readTradingStatus(
  safe: Address,
  client = createPolymarketPublicClient(),
  blockNumber?: bigint
) {
  const pUsd = getPusdTokenAddress();
  if (!pUsd) throw new Error('pUSD trading requires Polygon mainnet');
  const [balance, allowances, approvals] = await Promise.all([
    client.readContract({
      blockNumber,
      address: pUsd,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [safe],
    }),
    Promise.all(
      spenders.map((spender) =>
        client.readContract({
          blockNumber,
          address: pUsd,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [safe, spender],
        })
      )
    ),
    Promise.all(
      operators.map((operator) =>
        client.readContract({
          blockNumber,
          address: contracts.ctf,
          abi: erc1155Abi,
          functionName: 'isApprovedForAll',
          args: [safe, operator],
        })
      )
    ),
  ]);
  return tradingStatus(balance, allowances, approvals);
}

export function buildApprovalTransactions(status: ReturnType<typeof tradingStatus>) {
  return [
    ...status.missingSpenders.map((target) => ({
      to: contracts.pUsd,
      value: '0',
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [target, maxUint256],
      }),
    })),
    ...status.missingOperators.map((target) => ({
      to: contracts.ctf,
      value: '0',
      data: encodeFunctionData({
        abi: erc1155Abi,
        functionName: 'setApprovalForAll',
        args: [target, true],
      }),
    })),
  ];
}

// Protocol V2 BUYs use pUSD on ExchangeV3. Only the Router needs to move
// positions for redemption. No SELL, split or third-party auto-redeemer grants.
export async function readV2TradingStatus(
  safe: Address,
  client = createPolymarketPublicClient(),
  blockNumber?: bigint
) {
  const token = { address: contracts.pUsd, abi: erc20Abi, blockNumber } as const;
  const [balance, allowance, redeem] = await Promise.all([
    client.readContract({ ...token, functionName: 'balanceOf', args: [safe] }),
    client.readContract({
      ...token,
      functionName: 'allowance',
      args: [safe, contracts.exchangeV3],
    }),
    client.readContract({
      address: contracts.positionManager,
      abi: erc1155Abi,
      blockNumber,
      functionName: 'isApprovedForAll',
      args: [safe, contracts.router],
    }),
  ]);
  return {
    balance,
    allowance,
    redeem,
    ready: allowance >= 1_100_000n && redeem,
    missingSpenders: allowance === maxUint256 ? [] : [contracts.exchangeV3],
    missingOperators: redeem ? [] : [contracts.router],
  };
}

export function v2ApprovalTransactions(allowance: bigint, redeem: boolean) {
  return [
    ...(allowance === maxUint256
      ? []
      : [
          {
            to: contracts.pUsd,
            value: '0',
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [contracts.exchangeV3, maxUint256],
            }),
          },
        ]),
    ...(redeem
      ? []
      : [
          {
            to: contracts.positionManager,
            value: '0',
            data: encodeFunctionData({
              abi: erc1155Abi,
              functionName: 'setApprovalForAll',
              args: [contracts.router, true],
            }),
          },
        ]),
  ];
}
