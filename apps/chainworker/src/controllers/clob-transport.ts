import { ApiError, type ClobClient } from '@polymarket/clob-client-v2';
import type { CtfMarket } from './ctf-market';

type RequestOptions = {
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  data?: unknown;
};

// The pinned SDK (1.3.2) provides no transport option. Keep its signing,
// request construction and pagination, replacing only this client's HTTP
// methods. Do not change global Axios defaults or follow a signed redirect.
export function restrictClobTransport(client: ClobClient, scheduledMarket?: CtfMarket): ClobClient {
  const host = new URL(client.host);
  if (
    host.protocol !== 'https:' ||
    host.username ||
    host.password ||
    host.search ||
    host.hash ||
    !['get', 'post', 'del'].every((key) => typeof Reflect.get(client, key) === 'function')
  )
    throw new Error('Unsupported CLOB client or endpoint');

  const request =
    (method: 'GET' | 'POST') =>
    async (endpoint: string, options: RequestOptions = {}) => {
      const url = new URL(endpoint);
      if (
        url.origin !== host.origin ||
        url.username ||
        url.password ||
        url.hash ||
        (method === 'POST' && endpoint !== client.host + '/order')
      )
        throw new Error('Unexpected CLOB endpoint');
      for (const [key, value] of Object.entries(options.params ?? {})) {
        if (value == null) continue;
        if (typeof value !== 'string' && typeof value !== 'number')
          throw new Error('Unsupported CLOB parameter');
        url.searchParams.set(key, String(value));
      }
      const response = await fetch(url, {
        method,
        headers: {
          ...options.headers,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: method === 'POST' ? JSON.stringify(options.data) : undefined,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const raw = await response.text();
      let data;
      try {
        data = raw ? JSON.parse(raw) : undefined;
      } catch {
        throw new ApiError('Invalid CLOB response', response.status);
      }
      if (!response.ok || data?.error) {
        // Only the actual HTTP status can prove a pre-match rejection.
        throw new ApiError(
          typeof data?.error === 'string' ? data.error : 'CLOB request failed',
          response.status,
          data
        );
      }
      // The SDK consumes asks without checking the book's identity. V1
      // books may omit version. V2 books must explicitly identify themselves.
      if (scheduledMarket && endpoint === client.host + '/book') {
        if (
          data?.asset_id !== options.params?.token_id ||
          data?.market?.toLowerCase() !== scheduledMarket.conditionId.toLowerCase() ||
          data?.neg_risk !== scheduledMarket.negRisk ||
          (data?.version ?? 'v1') !== scheduledMarket.protocol
        ) {
          throw new Error('CLOB book does not match scheduled market');
        }
      }
      return data;
    };
  Object.defineProperties(client, {
    get: { value: request('GET') },
    post: { value: request('POST') },
    del: {
      value: async () => {
        throw new Error('CLOB deletions disabled');
      },
    },
  });
  return client;
}
