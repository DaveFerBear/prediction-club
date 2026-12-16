import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { encodeFunctionData, erc20Abi, erc1155Abi, maxUint256, type Address } from 'viem';
import { createPolymarketPublicClient, getPusdTokenAddress } from './polymarket';

// CTF negative-risk orders still require the Neg Risk Adapter. The two redemption
// adapters only move outcome tokens, so neither receives an ERC-20 allowance.
const spenders = [contracts.exchange, contracts.negRiskExchange, contracts.negRiskAdapter];
const operators = [...spenders, contracts.collateralAdapter, contracts.negRiskCollateralAdapter];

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

export async function readTradingStatus(safe: Address) {
  const pUsd = getPusdTokenAddress();
  if (!pUsd) throw new Error('pUSD trading requires Polygon mainnet');
  const client = createPolymarketPublicClient();
  const [balance, allowances, approvals] = await Promise.all([
    client.readContract({
      address: pUsd,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [safe],
    }),
    Promise.all(
      spenders.map((spender) =>
        client.readContract({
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
