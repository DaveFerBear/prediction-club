import { SignatureTypeV2 } from '@polymarket/clob-client-v2';
import {
  POLYMARKET_CONTRACTS as contracts,
  v2OutcomeIndex,
} from '@prediction-club/shared/polymarket-contracts';
import { utils } from 'ethers';
import { zeroHash, type Address } from 'viem';
import { polygon } from 'viem/chains';
import { BelowMinimumBuyError } from './ctf-order';

export type BuyAuthorization = {
  safe: Address;
  tokenId: string;
  budget: bigint;
  negRisk: boolean;
} & ({ protocol?: 'v1' } | { protocol: 'v2'; conditionId: string });

type TypedDataDomain = {
  name?: string;
  version?: string;
  chainId?: number;
  verifyingContract?: string;
  salt?: string;
};

const orderType =
  'Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)';

// Never pass a digest selected by the exchange or an arbitrary typed message
// to a delegated signer. Protocol V2 uses the same order structure but a
// different verifying contract and domain version, even for negative risk.
export function authorizedBuyDigest(
  buy: BuyAuthorization,
  owner: string,
  builderCode: string | undefined,
  domain: TypedDataDomain,
  types: Record<string, Array<{ name: string; type: string }>>,
  value: Record<string, unknown>
) {
  const protocol = buy.protocol ?? 'v1';
  const exchange =
    protocol === 'v2'
      ? contracts.exchangeV3
      : buy.negRisk
        ? contracts.negRiskExchange
        : contracts.exchange;
  if (
    (protocol !== 'v1' && protocol !== 'v2') ||
    (buy.protocol === 'v2' && v2OutcomeIndex(buy.conditionId, buy.tokenId) === null) ||
    domain.name !== 'Polymarket CTF Exchange' ||
    domain.version !== (protocol === 'v2' ? '3' : '2') ||
    domain.chainId !== polygon.id ||
    Object.keys(domain).length !== 4 ||
    domain.verifyingContract?.toLowerCase() !== exchange.toLowerCase() ||
    utils._TypedDataEncoder.from(types).encodeType('Order') !== orderType ||
    value.side !== 0 ||
    value.signatureType !== SignatureTypeV2.POLY_GNOSIS_SAFE ||
    value.tokenId !== buy.tokenId ||
    value.metadata !== zeroHash ||
    value.builder !== (builderCode || zeroHash) ||
    typeof value.maker !== 'string' ||
    value.maker.toLowerCase() !== buy.safe.toLowerCase() ||
    typeof value.signer !== 'string' ||
    value.signer.toLowerCase() !== owner.toLowerCase() ||
    typeof value.makerAmount !== 'string' ||
    !/^\d+$/.test(value.makerAmount) ||
    BigInt(value.makerAmount) > buy.budget ||
    typeof value.takerAmount !== 'string' ||
    !/^\d+$/.test(value.takerAmount) ||
    BigInt(value.takerAmount) <= BigInt(value.makerAmount)
  )
    throw new Error('Refusing to sign an unauthorized order');
  if (BigInt(value.makerAmount) < 1_000_000n) throw new BelowMinimumBuyError();
  return utils._TypedDataEncoder.hash(domain, types, value);
}
