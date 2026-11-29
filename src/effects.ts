import { createEffect, S } from "envio";
import { BaseError, createPublicClient, getAddress, http, parseAbi } from "viem";
import { mainnet } from "viem/chains";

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
};

let client: ReturnType<typeof createPublicClient> | undefined;

function getClient() {
  if (client) return client;
  const url = process.env.ENVIO_RPC_URL;
  if (!url) {
    throw new Error("ENVIO_RPC_URL is not set. It must be an archive RPC that supports eth_call.");
  }
  client = createPublicClient({
    chain: mainnet,
    // Reads fired in the same tick for the same block are folded into one
    // Multicall3 eth_call, and separate eth_calls into one JSON-RPC batch.
    // Free RPC tiers often cap the batch size (dRPC: 3).
    batch: { multicall: { wait: 10 } },
    transport: http(url, { batch: { wait: 10, batchSize: Number(process.env.ENVIO_RPC_BATCH_SIZE ?? 100) } }),
  });
  return client;
}

/**
 * Returns null when the token has no working allowance() (an NFT sharing the
 * approve selector, a self-destructed token): a permanent answer, safe to cache.
 * Transport failures throw instead, so they are never cached as "no allowance".
 */
async function readAllowance(q: AllowanceQuery, warn: (message: string) => void): Promise<bigint | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getClient().readContract({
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
 * The block number is part of the input, so the result is immutable and
 * cached for good: re-syncing the indexer replays from the cache without
 * touching the RPC. Identical inputs inside one batch are also deduplicated,
 * so five transfers of one token in one block cost one read per open spender.
 */
export const getAllowance = createEffect(
  {
    name: "getAllowance",
    input: {
      token: S.string,
      owner: S.string,
      spender: S.string,
      blockNumber: S.number,
    },
    output: S.union([S.bigint, null]),
    cache: true,
    rateLimit: { calls: 50, per: "second" },
  },
  async ({ input, context }) => reader()(input, (message) => context.log.warn(message)),
);

const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const hypersyncUrl = process.env.ENVIO_HYPERSYNC_URL ?? "https://1.hypersync.xyz";

type HistoryQuery = { owner: string; toBlock: number };
type ApprovedPair = { token: string; spender: string; lastEventAmount: bigint };

/**
 * Every (token, spender) the owner has approved, from genesis through
 * `toBlock`, with the value of the most recent Approval log for each. One
 * HyperSync query filtered server side on topic1 = owner: no RPC, and no need
 * for the indexer itself to have started before those approvals happened.
 */
async function readApprovalHistory(q: HistoryQuery, warn: (message: string) => void): Promise<ApprovedPair[]> {
  const owner = `0x${"0".repeat(24)}${q.owner.slice(2).toLowerCase()}`;
  const pairs = new Map<string, ApprovedPair>();
  let fromBlock = 0;
  for (let attempt = 0; fromBlock <= q.toBlock; ) {
    let page: { next_block: number; data: { logs?: { address: string; topic2: string; topic3?: string; data: string }[] }[] };
    try {
      const response = await fetch(`${hypersyncUrl}/query`, {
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
        const token = getAddress(log.address);
        const spender = getAddress(`0x${log.topic2.slice(26)}`);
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
    rateLimit: { calls: 5, per: "second" },
  },
  async ({ input, context }) => historyReader()(input, (message) => context.log.warn(message)),
);
