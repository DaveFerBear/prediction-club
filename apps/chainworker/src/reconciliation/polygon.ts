import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  createPublicClient,
  http,
  isAddressEqual,
  maxUint256,
  parseAbi,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type GetBlockParameters,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { polygon } from 'viem/chains';
import { finalizedReceipt, validHash } from '../controllers/finalized-receipt';
import { buyExchanges, buyTopics } from './evidence';

const abi = parseAbi([
  'function getOutcomeSlotCount(bytes32) view returns (uint256)',
  'function payoutDenominator(bytes32) view returns (uint256)',
  'function payoutNumerators(bytes32, uint256) view returns (uint256)',
  'function getCollectionId(bytes32, bytes32, uint256) view returns (bytes32)',
  'function getPositionId(address, bytes32) view returns (uint256)',
  'function wcol() view returns (address)',
]);

// RPC exceptions can include provider URLs and credentials. Expose only
// fixed diagnostic messages to the audit report and command line.
async function read<T>(request: Promise<T>, message: string) {
  try {
    return await request;
  } catch {
    throw new Error(message);
  }
}

function memoize<T>(load: (key: Hex) => Promise<T>) {
  const cache = new Map<Hex, Promise<T>>();
  return (id: string) => {
    if (!validHash(id)) throw new Error('Invalid Polygon identifier');
    const key = id.toLowerCase() as Hex;
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = load(key);
    cache.set(key, pending);
    return pending;
  };
}

export async function createPolygonAudit(url: string) {
  const endpoint = URL.parse(url);
  if (
    !endpoint ||
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash
  )
    throw new Error('Invalid Polygon audit endpoint');
  const client = createPublicClient({
    chain: polygon,
    ccipRead: false,
    transport: http(endpoint.href, {
      methods: {
        include: [
          'eth_chainId',
          'eth_getBlockByNumber',
          'eth_getTransactionReceipt',
          'eth_call',
          'eth_getLogs',
        ],
      },
      fetchOptions: { redirect: 'error', cache: 'no-store' },
      // Cover response body reads too. The transport timeout ends at headers.
      fetchFn: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(8000) }),
      retryCount: 0,
    }),
  });
  const chainId = await read(client.getChainId(), 'Unable to identify Polygon chain');
  if (chainId !== polygon.id) throw new Error('Unexpected audit chain');
  const tip = await read(
    client.getBlock({ blockTag: 'finalized' }),
    'Polygon finality unavailable'
  );
  if (
    !validHash(tip.hash) ||
    tip.number == null ||
    tip.number <= 0n ||
    typeof tip.timestamp !== 'bigint' ||
    tip.timestamp <= 0n
  )
    throw new Error('Invalid finalized Polygon block');

  // Reuse the worker's canonical log and receipt checks, substituting a
  // single frozen finalized tip for the live "finalized" tag.
  const reader = {
    getChainId: async () => chainId,
    getTransactionReceipt: client.getTransactionReceipt,
    getBlock: ((params: GetBlockParameters) => {
      if (params.blockTag === 'finalized') return Promise.resolve(tip);
      if (params.blockNumber == null || params.blockNumber > tip.number)
        throw new Error('Block outside audit snapshot');
      return client.getBlock(params);
    }) as typeof client.getBlock,
  };
  const receiptAtTip = memoize((hash) =>
    read(finalizedReceipt(reader, hash), 'Missing or inconsistent finalized receipt')
  );

  const ctf = { address: contracts.ctf, blockNumber: tip.number, abi } as const;
  let wrapped: Promise<Address> | undefined;
  const outcomes = memoize(async (condition) => {
    const collection = (index: bigint) =>
      client.readContract({
        ...ctf,
        functionName: 'getCollectionId',
        args: [zeroHash, condition, index],
      });
    const [slots, denominator, first, second, left, right] = await Promise.all([
      client.readContract({ ...ctf, functionName: 'getOutcomeSlotCount', args: [condition] }),
      client.readContract({ ...ctf, functionName: 'payoutDenominator', args: [condition] }),
      client.readContract({ ...ctf, functionName: 'payoutNumerators', args: [condition, 0n] }),
      client.readContract({ ...ctf, functionName: 'payoutNumerators', args: [condition, 1n] }),
      collection(1n),
      collection(2n),
    ]);
    if (
      slots !== 2n ||
      denominator === 0n ||
      first + second !== denominator ||
      (first !== 0n && second !== 0n && first !== second) ||
      !validHash(left) ||
      !validHash(right) ||
      left === right
    )
      throw new Error('Ambiguous CTF outcome');

    const positions = (collateral: Address) =>
      Promise.all(
        [left, right].map((collectionId) =>
          client.readContract({
            ...ctf,
            functionName: 'getPositionId',
            args: [collateral, collectionId],
          })
        )
      );
    const standard = await positions(contracts.usdcE);
    let negativeRisk: Promise<bigint[]> | undefined;
    return async (token: bigint) => {
      let ids = standard;
      if (!ids.includes(token)) {
        wrapped ??= client.readContract({
          ...ctf,
          address: contracts.negRiskAdapter,
          functionName: 'wcol',
        });
        const collateral = await wrapped;
        if (isAddressEqual(collateral, zeroAddress)) throw new Error('Invalid neg-risk collateral');
        negativeRisk ??= positions(collateral);
        ids = await negativeRisk;
      }
      if (!ids.includes(token) || ids[0] === ids[1] || ids.includes(0n))
        throw new Error('Unexpected CTF token');
      if (first === second) return 'split' as const;
      return token === ids[first ? 0 : 1] ? ('win' as const) : ('loss' as const);
    };
  });

  // Recover only exact order hashes when old POST responses omitted tx hashes.
  // Start at Polygon's nominal block time and update the estimate using each
  // observed interval. Require an actual block 90–120 s before the order.
  async function findFills(orderId: Hex, orderTimeMs: number) {
    if (!validHash(orderId) || !Number.isSafeInteger(orderTimeMs) || orderTimeMs <= 0)
      throw new Error('Invalid fill search');
    const seconds = BigInt(Math.floor(orderTimeMs / 1000));
    if (seconds > tip.timestamp) throw new Error('Order outside finalized snapshot');
    let start = tip;
    let blocks = 1000n;
    let elapsed = BigInt(polygon.blockTime);
    const target = seconds - 90n;
    for (let i = 0; i < 12; i++) {
      const gap = target - start.timestamp;
      if (gap >= 0n && gap <= 30n) break;
      const height = start.number + ((gap - 15n) * blocks) / elapsed;
      if (height < 0n || height > tip.number) throw new Error('Order time outside chain');
      const probe = await client.getBlock({ blockNumber: height });
      if (probe.number !== height || !validHash(probe.hash) || typeof probe.timestamp !== 'bigint')
        throw new Error('Invalid Polygon block');
      blocks = probe.number - start.number;
      elapsed = probe.timestamp - start.timestamp;
      if (blocks * elapsed <= 0n) throw new Error('Inconsistent Polygon block times');
      start = probe;
    }
    if (start.timestamp > target || target - start.timestamp > 30n)
      throw new Error('Unable to locate order time');
    const end = start.number + 511n < tip.number ? start.number + 511n : tip.number;
    const logs = await client.request({
      method: 'eth_getLogs',
      params: [
        {
          address: buyExchanges,
          topics: [buyTopics, orderId],
          fromBlock: toHex(start.number),
          toBlock: toHex(end),
        },
      ],
    });
    const hashes = new Set<Hex>();
    for (const log of logs) {
      if (
        log.removed ||
        !validHash(log.transactionHash) ||
        !validHash(log.blockHash) ||
        log.blockNumber == null ||
        BigInt(log.blockNumber) < start.number ||
        BigInt(log.blockNumber) > end ||
        !buyExchanges.some((a) => isAddressEqual(a, log.address)) ||
        !log.topics[0] ||
        !buyTopics.includes(log.topics[0]) ||
        log.topics[1]?.toLowerCase() !== orderId.toLowerCase()
      )
        throw new Error('Inconsistent order logs');
      hashes.add(log.transactionHash.toLowerCase() as Hex);
    }
    return [...hashes];
  }

  return {
    block: tip.number,
    async receipt(hash: Hex): Promise<TransactionReceipt> {
      return receiptAtTip(hash);
    },
    async outcome(conditionId: string, tokenId: string): Promise<'win' | 'loss' | 'split'> {
      if (!/^[1-9]\d{0,77}$/.test(tokenId) || BigInt(tokenId) > maxUint256)
        throw new Error('Invalid CTF token ID');
      return read(
        outcomes(conditionId).then((resolve) => resolve(BigInt(tokenId))),
        'No verified Polygon CTF outcome'
      );
    },
    async findFills(orderId: Hex, orderTimeMs: number): Promise<Hex[]> {
      return read(findFills(orderId, orderTimeMs), 'Unable to verify exchange fill logs');
    },
  };
}
