import { createHash, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 16 * 1024;

export function predictorAuth(
  header: string | null
): 'authorized' | 'unauthorized' | 'unconfigured' {
  const expected = process.env.PREDICTOR_SERVICE_TOKEN_SHA256;
  if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) return 'unconfigured';
  const bearer = /^Bearer ([!-~]{32,512})$/i.exec(header ?? '');
  if (!bearer) return 'unauthorized';

  const actual = createHash('sha256').update(bearer[1]).digest();
  return timingSafeEqual(actual, Buffer.from(expected, 'hex')) ? 'authorized' : 'unauthorized';
}

// Do not trust Content-Length alone. A request can be chunked or misreport its size.
export async function readPredictionBody(
  request: Request,
  maxBytes = MAX_BODY_BYTES
): Promise<unknown> {
  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' || !request.body) return null;
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return null;

  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
