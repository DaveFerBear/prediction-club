import { isAddressEqual, parseAbi, type Address, type PublicClient, type Transport } from 'viem';
import { polygon } from 'viem/chains';

const abi = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

// The factory-derived address alone cannot detect subsequent owner changes.
export async function assertSafeOwner(
  client: Pick<PublicClient<Transport, typeof polygon>, 'readContract'>,
  safe: Address,
  expectedOwner: Address
): Promise<void> {
  const [owners, threshold] = await Promise.all([
    client.readContract({ address: safe, abi, functionName: 'getOwners' }),
    client.readContract({ address: safe, abi, functionName: 'getThreshold' }),
  ]);
  if (owners.length !== 1 || !isAddressEqual(owners[0], expectedOwner) || threshold !== 1n)
    throw new Error('Unexpected Safe wallet owner or threshold');
}
