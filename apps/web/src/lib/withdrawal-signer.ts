import { p256 } from '@noble/curves/p256';
import { bytesToHex, getAddress, stringToHex, type Hex } from 'viem';
import { connectWallet, switchToPolygon } from './deposit-transfer';
import { withdrawalNonce, withdrawalPayload, type WithdrawalPlan } from './withdrawal';

export async function receivingWallet(primary: string | null) {
  const { from, provider } = await connectWallet();
  if (primary && from.toLowerCase() !== primary.toLowerCase())
    throw new Error('Connect your primary withdrawal wallet.');
  await switchToPolygon(provider);
  return { provider, destination: getAddress(from) };
}

export async function confirmReceivingWallet(plan: WithdrawalPlan) {
  const { provider, destination } = await receivingWallet(plan.destination);
  const { message, identity, signing } = withdrawalPayload(plan);
  const signature = await provider.request({
    method: 'personal_sign',
    params: [stringToHex(message), destination],
  });
  if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature))
    throw new Error('The receiving wallet did not confirm the withdrawal.');

  // Create just two stamps in this browser. No private key or reusable
  // Turnkey credential is sent to Prediction Club or saved to local storage.
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKey = bytesToHex(p256.ProjectivePoint.fromHex(raw).toRawBytes(true)).slice(2);
  async function stamp(body: object) {
    const payload = new TextEncoder().encode(JSON.stringify(body));
    const compact = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      payload
    );
    return p256.Signature.fromCompact(new Uint8Array(compact)).normalizeS().toDERHex();
  }
  return {
    nonce: withdrawalNonce(publicKey),
    proof: {
      publicKey,
      identitySignature: await stamp(identity),
      signingSignature: await stamp(signing),
      destinationSignature: signature as Hex,
    },
  };
}
