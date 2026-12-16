import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  zeroHash,
  type Address,
  type TransactionReceipt,
} from 'viem';
import { assertCtfCondition } from './ctf-market';

const redemptionAbi = parseAbi([
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
]);

// Both adapters wrap the underlying USDC.e into pUSD, including for legacy CTF shares.
// https://docs.polymarket.com/trading/positions/manage
export function ctfRedemption(conditionId: string, negRisk: boolean) {
  assertCtfCondition(conditionId);
  return {
    to: negRisk ? contracts.negRiskCollateralAdapter : contracts.collateralAdapter,
    value: '0',
    data: encodeFunctionData({
      abi: redemptionAbi,
      functionName: 'redeemPositions',
      args: [contracts.pUsd, zeroHash, conditionId, [1n, 2n]],
    }),
  };
}

export function redeemedPusd(
  receipt: Pick<TransactionReceipt, 'status' | 'logs'>,
  safe: Address,
  positionBalance: bigint
): bigint {
  if (receipt.status !== 'success') throw new Error('CTF redemption reverted');
  // A Safe transaction can report success while the inner call failed. Count
  // only pUSD paid to this Safe in this transaction, never concurrent deposits.
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.pUsd)),
    args: { to: safe },
  });
  const amount = transfers.reduce((sum, event) => sum + event.args.value, 0n);
  if (amount <= 0n || amount !== positionBalance) {
    throw new Error('Unexpected pUSD redemption amount, review receipt before retrying');
  }
  return amount;
}
