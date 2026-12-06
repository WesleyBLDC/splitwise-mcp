import type { SplitwiseClient } from '../client.js';

/**
 * A per-client, time-boxed cache for Splitwise reference data (categories,
 * currencies): one fetch per client per `ttlMs`, shared by concurrent callers.
 * Keyed by client because a hosted server has one per user. A failed fetch is
 * evicted at once, so an outage is never cached as the answer.
 */
export function perClientCache<T>(ttlMs: number, load: (client: SplitwiseClient) => Promise<T>) {
  let entries = new WeakMap<SplitwiseClient, { at: number; value: Promise<T> }>();
  return {
    get(client: SplitwiseClient): Promise<T> {
      const hit = entries.get(client);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      const value = load(client);
      value.catch(() => entries.delete(client));
      entries.set(client, { at: Date.now(), value });
      return value;
    },
    /** Forget every entry (tests). */
    clear(): void {
      entries = new WeakMap();
    },
  };
}
