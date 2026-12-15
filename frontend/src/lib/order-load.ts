import type { AxiosResponse } from 'axios';
import api from '@/lib/api';

/**
 * BackStreet: GET /orders/:id again when the server answers 502, 503 or 504 (it is
 * restarting for a moment, e.g. right after an update). Waits about 1s, 2s and 4s, so
 * staff see "Failed to load order" only if all four tries fail. Stops at once when the
 * request is aborted (the window was closed).
 *
 * Reading only. Never use this for POST, PUT, PATCH or DELETE: repeating those could
 * make a second order, payment or print.
 */
export const ORDER_LOAD_RETRY_WAITS_MS = [1000, 2000, 4000] as const;
const RETRY_STATUSES = new Set([502, 503, 504]);

function statusOf(error: unknown): number | undefined {
  return (error as { response?: { status?: number } })?.response?.status;
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const e = error as { name?: string; code?: string } | null;
  return e?.name === 'CanceledError' || e?.name === 'AbortError' || e?.code === 'ERR_CANCELED';
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** GET /orders/:id with the retries above. Other errors (404, 403, no network…) fail at once. */
export async function getOrderWithRetry(
  orderId: number | string,
  options: { signal?: AbortSignal; waitsMs?: readonly number[]; get?: (url: string, config: { signal?: AbortSignal }) => Promise<AxiosResponse> } = {},
): Promise<AxiosResponse> {
  const { signal, waitsMs = ORDER_LOAD_RETRY_WAITS_MS } = options;
  const get = options.get ?? ((url, config) => api.get(url, config));
  const url = `/orders/${orderId}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await get(url, { signal });
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      const status = statusOf(error);
      if (status === undefined || !RETRY_STATUSES.has(status) || attempt >= waitsMs.length) throw error;
      await wait(waitsMs[attempt], signal);
    }
  }
}
