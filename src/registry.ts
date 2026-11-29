import { SAFES } from "./safes.js";

/**
 * Which Safes to track, from an external API.
 *
 * ENVIO_SAFES_API_URL must return a JSON array of addresses, or
 * `{ "safes": [...] }`. It is re-fetched at most every ENVIO_SAFES_API_TTL_MS
 * (default 15s), so a Safe added to the API is picked up by the running
 * indexer within seconds. Without the variable, the seed list in src/safes.ts
 * is used. The same list applies to every chain in config.yaml.
 */
const url = process.env.ENVIO_SAFES_API_URL;
const ttlMs = Number(process.env.ENVIO_SAFES_API_TTL_MS ?? 15_000);

let tracked: string[] = SAFES.map((a) => a.toLowerCase());
let fetchedAt = 0;
let refreshing: Promise<void> | undefined;

async function refresh(warn: (message: string) => void) {
  try {
    const response = await fetch(url!, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as string[] | { safes: string[] };
    const list = Array.isArray(body) ? body : body.safes;
    tracked = [...new Set(list.map((a) => a.toLowerCase()))];
    fetchedAt = Date.now();
  } catch (error) {
    // No list at all is fatal: indexing the wrong set silently would be worse.
    if (fetchedAt === 0) throw new Error(`Could not load the Safe list from ${url}: ${error}`);
    // Later failures keep indexing on the last known list.
    warn(`Safe list refresh failed, using the previous list: ${error}`);
    fetchedAt = Date.now();
  }
}

/** The tracked Safes, lowercase. */
export async function trackedSafes(warn: (message: string) => void): Promise<readonly string[]> {
  if (url && Date.now() - fetchedAt > ttlMs) {
    refreshing ??= refresh(warn).finally(() => (refreshing = undefined));
    await refreshing;
  }
  return tracked;
}

/**
 * The block each Safe was registered at, per chain, as seen by this process.
 * A Safe's history snapshot waits for this block so that it is never taken
 * before the Safe's events start arriving. Empty after a restart, which only
 * means "registered earlier".
 */
const registeredAt = new Map<string, number>();
const key = (chainId: number, safe: string) => `${chainId}-${safe}`;

export const registrationBlock = (chainId: number, safe: string) => registeredAt.get(key(chainId, safe));
export const markRegistered = (chainId: number, safe: string, block: number) => registeredAt.set(key(chainId, safe), block);
