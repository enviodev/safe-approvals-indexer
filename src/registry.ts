import { SAFES } from "./safes.js";

/**
 * Which Safes to track, from an external API.
 *
 * ENVIO_SAFES_API_URL must return a JSON array of addresses, or
 * `{ "safes": [...] }`. It is re-fetched at most every ENVIO_SAFES_API_TTL_MS
 * (default 15s), so a Safe added to the API is picked up by the running
 * indexer at its next execution. Without the variable, the seed list in
 * src/safes.ts is used.
 */
const url = process.env.ENVIO_SAFES_API_URL;
const ttlMs = Number(process.env.ENVIO_SAFES_API_TTL_MS ?? 15_000);

let tracked: Set<string> = new Set(SAFES.map((a) => a.toLowerCase()));
let fetchedAt = 0;
let refreshing: Promise<void> | undefined;

async function refresh(warn: (message: string) => void) {
  try {
    const response = await fetch(url!, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as string[] | { safes: string[] };
    const list = Array.isArray(body) ? body : body.safes;
    tracked = new Set(list.map((a) => a.toLowerCase()));
    fetchedAt = Date.now();
  } catch (error) {
    // Keep indexing on the last known list rather than stopping.
    if (fetchedAt === 0) throw new Error(`Could not load the Safe list from ${url}: ${error}`);
    warn(`Safe list refresh failed, using the previous list: ${error}`);
    fetchedAt = Date.now();
  }
}

export async function isTracked(address: string, warn: (message: string) => void): Promise<boolean> {
  if (url && Date.now() - fetchedAt > ttlMs) {
    refreshing ??= refresh(warn).finally(() => (refreshing = undefined));
    await refreshing;
  }
  return tracked.has(address.toLowerCase());
}
