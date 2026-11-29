import { createEffect, S } from "envio";
import { trackedSafes } from "./registry.js";
import { BaseError, createPublicClient, defineChain, http, parseAbi } from "viem";

const ERC20_ABI = parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]);

const PERMANENT_FAILURES = new Set([
  "ContractFunctionRevertedError",
  "ContractFunctionZeroDataError",
  "ExecutionRevertedError",
  "RawContractError",
  "AbiDecodingZeroDataError",
  "AbiDecodingDataSizeTooSmallError",
]);

const TRANSPORT_RETRIES = 8;

type AllowanceQuery = {
  token: string;
  owner: string;
  spender: string;
  blockNumber: number;
  blockHash: string;
};

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const clients = new Map<number, ReturnType<typeof createPublicClient>>();

/** ENVIO_RPC_URL_<chainId>, or ENVIO_RPC_URL for mainnet. */
function getClient(chainId: number) {
  const existing = clients.get(chainId);
  if (existing) return existing;
  const url = process.env[`ENVIO_RPC_URL_${chainId}`] ?? (chainId === 1 ? process.env.ENVIO_RPC_URL : undefined);
  if (!url) {
    throw new Error(`ENVIO_RPC_URL_${chainId} is not set. It must be an archive RPC that supports eth_call.`);
  }
  const client = createPublicClient({
    chain: defineChain({
      id: chainId,
      name: `chain-${chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [url] } },
      contracts: { multicall3: { address: MULTICALL3 } },
    }),
    // Reads fired in the same tick for the same block are folded into one
    // Multicall3 eth_call, and separate eth_calls into one JSON-RPC batch.
    // Free RPC tiers often cap the batch size (dRPC: 3).
    batch: { multicall: { wait: 10 } },
    transport: http(url, { batch: { wait: 10, batchSize: Number(process.env.ENVIO_RPC_BATCH_SIZE ?? 100) } }),
  });
  clients.set(chainId, client);
  return client;
}

/**
 * Returns null when the token has no working allowance() (an NFT sharing the
 * approve selector, a self-destructed token): a permanent answer, safe to cache.
 * Transport failures throw instead, so they are never cached as "no allowance".
 */
async function readAllowance(chainId: number, q: AllowanceQuery, warn: (message: string) => void): Promise<bigint | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getClient(chainId).readContract({
        address: q.token as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "allowance",
        args: [q.owner as `0x${string}`, q.spender as `0x${string}`],
        blockNumber: BigInt(q.blockNumber),
      });
    } catch (error) {
      // The call reached the token and the token said no (or returned junk).
      const isContractFailure =
        error instanceof BaseError && error.walk((e) => PERMANENT_FAILURES.has((e as Error).name)) !== null;
      if (isContractFailure) return null;
      // Anything else is the network or the provider. Wait it out (about two
      // minutes in total) before letting the error stop the indexer.
      if (attempt >= TRANSPORT_RETRIES) throw error;
      const reason = error instanceof BaseError ? (error.details ?? error.shortMessage) : String(error);
      warn(`allowance() read failed, retry ${attempt + 1}/${TRANSPORT_RETRIES}: ${reason}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 30_000)));
    }
  }
}

/**
 * Test seam. The test indexer loads handler files in its own module graph, so
 * a test can't swap an export; it sets a fake reader on globalThis instead.
 */
export const FAKE_READER = Symbol.for("safe-approvals-indexer.readAllowance");
type Reader = typeof readAllowance;
const reader = (): Reader => (globalThis as { [FAKE_READER]?: Reader })[FAKE_READER] ?? readAllowance;

/**
 * allowance(owner, spender) as of the END of `blockNumber`.
 *
 * A result for a given block never changes, so it is cached for good:
 * re-syncing the indexer replays from the cache without touching the RPC.
 * The block hash is part of the input, so a block replaced by a reorg is a
 * cache miss and is read again. Identical inputs inside one batch are
 * deduplicated: five transfers of one token in one block cost one read per
 * open spender.
 *
 * null means the token gave no usable answer. That is never cached, so the
 * next signal for the pair tries again.
 */
export const getAllowance = createEffect(
  {
    name: "getAllowance",
    input: {
      token: S.string,
      owner: S.string,
      spender: S.string,
      blockNumber: S.number,
      blockHash: S.string,
    },
    output: S.union([S.bigint, null]),
    cache: true,
    rateLimit: { calls: 50, per: "second" },
  },
  async ({ input, context }) => {
    const amount = await reader()(context.chain.id, input, (message) => context.log.warn(message));
    if (amount === null) context.cache = false;
    return amount;
  },
);

const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const hypersyncUrl = (chainId: number) => process.env[`ENVIO_HYPERSYNC_URL_${chainId}`] ?? `https://${chainId}.hypersync.xyz`;

type HistoryQuery = { owner: string; toBlock: number };
type ApprovedPair = { token: string; spender: string; lastEventAmount: bigint };

/**
 * Every (token, spender) the owner has approved, from genesis through
 * `toBlock`, with the value of the most recent Approval log for each. One
 * HyperSync query filtered server side on topic1 = owner: no RPC, and no need
 * for the indexer itself to have started before those approvals happened.
 */
async function readApprovalHistory(chainId: number, q: HistoryQuery, warn: (message: string) => void): Promise<ApprovedPair[]> {
  const owner = `0x${"0".repeat(24)}${q.owner.slice(2).toLowerCase()}`;
  const pairs = new Map<string, ApprovedPair>();
  let fromBlock = 0;
  for (let attempt = 0; fromBlock <= q.toBlock; ) {
    let page: { next_block: number; data: { logs?: { address: string; topic2: string; topic3?: string; data: string }[] }[] };
    try {
      const response = await fetch(`${hypersyncUrl(chainId)}/query`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ENVIO_API_TOKEN}` },
        body: JSON.stringify({
          from_block: fromBlock,
          to_block: q.toBlock + 1, // exclusive
          logs: [{ topics: [[APPROVAL_TOPIC], [owner]] }],
          field_selection: { log: ["address", "topic2", "topic3", "data"] },
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      page = (await response.json()) as typeof page;
      attempt = 0;
    } catch (error) {
      if (attempt >= TRANSPORT_RETRIES) throw error;
      warn(`approval history query failed, retry ${++attempt}/${TRANSPORT_RETRIES}: ${error}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 30_000)));
      continue;
    }
    // Logs arrive in chain order, so a later one for the same pair wins.
    for (const batch of page.data) {
      for (const log of batch.logs ?? []) {
        // Four topics is ERC-721's Approval(owner, approved, tokenId).
        if (log.topic3 || !log.topic2 || log.data.length < 66) continue;
        const token = log.address.toLowerCase();
        const spender = `0x${log.topic2.slice(26)}`.toLowerCase();
        pairs.set(`${token}-${spender}`, { token, spender, lastEventAmount: BigInt(log.data.slice(0, 66)) });
      }
    }
    if (!page.next_block || page.next_block <= fromBlock) break;
    fromBlock = page.next_block;
  }
  return [...pairs.values()];
}

export const FAKE_HISTORY = Symbol.for("safe-approvals-indexer.readApprovalHistory");
type HistoryReader = typeof readApprovalHistory;
const historyReader = (): HistoryReader =>
  (globalThis as { [FAKE_HISTORY]?: HistoryReader })[FAKE_HISTORY] ?? readApprovalHistory;

/** The owner's full approval history up to a block. Immutable, so cached. */
export const getApprovalHistory = createEffect(
  {
    name: "getApprovalHistory",
    input: { owner: S.string, toBlock: S.number },
    output: S.array(S.schema({ token: S.string, spender: S.string, lastEventAmount: S.bigint })),
    cache: true,
    // Every listed Safe is snapshotted on the first heartbeat, so this is the
    // startup burst: the whole list in a second or two.
    rateLimit: { calls: 100, per: "second" },
  },
  async ({ input, context }) => historyReader()(context.chain.id, input, (message) => context.log.warn(message)),
);

/**
 * The tracked Safe list, as a handler sees it. Not cached by the framework:
 * src/registry.ts keeps its own short-lived copy so additions show up.
 */
export const getSafeList = createEffect(
  { name: "getSafeList", input: S.number, output: S.array(S.string), cache: false, rateLimit: false },
  async ({ context }) => [...(await trackedSafes((message) => context.log.warn(message)))],
);
