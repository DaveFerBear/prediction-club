import { createPublicClient, http, type Address } from 'viem';
import { polygon, polygonAmoy } from 'viem/chains';
import { POLYMARKET_CONTRACTS } from '@prediction-club/shared/polymarket-contracts';

export const POLYMARKET_CHAIN_ID = Number(process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID || 137);
export const POLYMARKET_CLOB_URL = 'https://clob.polymarket.com';

// Legacy USDC.e and V1 spender overrides must never redirect a pUSD transfer or approval.
export function getPusdTokenAddress(chainId = POLYMARKET_CHAIN_ID): Address | null {
  return chainId === polygon.id ? POLYMARKET_CONTRACTS.pUsd : null;
}

export function createPolymarketPublicClient(chainId = POLYMARKET_CHAIN_ID) {
  if (chainId === polygon.id) {
    const rpcUrl = process.env.POLYGON_RPC_URL || process.env.NEXT_PUBLIC_POLYGON_RPC_URL;
    return createPublicClient({
      chain: polygon,
      batch: { multicall: true },
      transport: rpcUrl ? http(rpcUrl) : http(),
    });
  }

  if (chainId === polygonAmoy.id) {
    const rpcUrl = process.env.AMOY_RPC_URL || process.env.NEXT_PUBLIC_AMOY_RPC_URL;
    return createPublicClient({
      chain: polygonAmoy,
      transport: rpcUrl ? http(rpcUrl) : http(),
    });
  }

  throw new Error(`Unsupported chain id ${chainId}`);
}

export function getTargetChainHex(chainId = POLYMARKET_CHAIN_ID): `0x${string}` {
  return `0x${chainId.toString(16)}` as `0x${string}`;
}

export function getExplorerTxUrl(txHash: string, chainId = POLYMARKET_CHAIN_ID): string {
  if (chainId === 137) {
    return `https://polygonscan.com/tx/${txHash}`;
  }
  if (chainId === 80002) {
    return `https://amoy.polygonscan.com/tx/${txHash}`;
  }
  return `https://polygonscan.com/tx/${txHash}`;
}
