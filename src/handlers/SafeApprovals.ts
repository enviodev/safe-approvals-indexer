import { indexer, type Allowance, type EvmOnEventContext } from "envio";
import type { Hex } from "viem";
import { decodeApprovalCalls } from "../calldata.js";
import { getAllowance, getApprovalHistory, getSafeList } from "../effects.js";
import { markRegistered, registrationBlock, trackedSafes } from "../registry.js";
import { SAFES } from "../safes.js";

// Tokens treat a huge allowance as "infinite" and never draw it down, so
// there is nothing to re-read after a transfer.
const UNLIMITED = 2n ** 255n;
const isOpen = (amount: bigint) => amount > 0n && amount < UNLIMITED;

type Context = EvmOnEventContext;
type Pair = { safe: string; token: string; spender: string };
type Block = { number: number; hash: string };

const allowanceId = (p: Pair) => `${p.safe}-${p.token}-${p.spender}`;
const safeTokenId = (safe: string, token: string) => `${safe}-${token}`;
const lower = (address: string) => address.toLowerCase();

const newSafe = (id: string) => ({
  id,
  transactionCount: 0,
  approvalEventCount: 0,
  snapshotBlock: undefined,
  snapshotPairCount: 0,
});

async function bumpSafe(context: Context, safe: string, field: "transactionCount" | "approvalEventCount") {
  const row = await context.Safe.getOrCreate(newSafe(safe));
  context.Safe.set({ ...row, [field]: row[field] + 1 });
}

/** Keep SafeToken.openSpenders equal to "spenders with a finite, non-zero allowance". */
async function trackOpenSpenders(context: Context, safe: string, token: string, changes: Map<string, bigint>) {
  const id = safeTokenId(safe, token);
  const current = (await context.SafeToken.get(id))?.openSpenders ?? [];
  const next = new Set(current);
  for (const [spender, amount] of changes) {
    if (isOpen(amount)) next.add(spender);
    else next.delete(spender);
  }
  if (next.size !== current.length || current.some((s) => !next.has(s))) {
    context.SafeToken.set({ id, openSpenders: [...next] });
  }
}

/** Read the given spenders' allowances at the end of `block` and store them. */
async function syncFromChain(
  context: Context,
  safe: string,
  token: string,
  spenders: readonly string[],
  block: Block,
  // Set by the history backfill: the last Approval value per spender.
  lastEventAmounts?: Map<string, bigint>,
) {
  // Fired together so the RPC client can fold them into one multicall. In the
  // preload pass this is what warms the effect cache for the whole batch.
  const amounts = await Promise.all(
    spenders.map((spender) =>
      context.effect(getAllowance, { token, owner: safe, spender, blockNumber: block.number, blockHash: block.hash }),
    ),
  );

  const changes = new Map<string, bigint>();
  await Promise.all(
    spenders.map(async (spender, i) => {
      const amount = amounts[i];
      if (amount === undefined) return;
      const id = allowanceId({ safe, token, spender });
      const existing = await context.Allowance.get(id);
      if (amount === null) {
        // The token gave no usable answer. Keep the old amount but say so,
        // and leave the spender open so the next transfer tries again.
        if (existing && !existing.lastReadFailed) context.Allowance.set({ ...existing, lastReadFailed: true });
        return;
      }
      const backfilled = lastEventAmounts?.get(spender);
      // Nothing on chain, nothing indexed and no Approval log: an NFT approve
      // or a failed call.
      if (!existing && amount === 0n && backfilled === undefined) return;
      changes.set(spender, amount);

      const row: Allowance = {
        id,
        safe_id: safe,
        token,
        spender,
        hasApproved: true,
        amount,
        isUnlimited: amount >= UNLIMITED,
        amountSource: "ETH_CALL",
        lastApprovalEventAmount: existing?.lastApprovalEventAmount ?? backfilled,
        correctedByRpc:
          (existing?.correctedByRpc ?? false) || (existing ?? { amount: backfilled ?? amount }).amount !== amount,
        rpcReadCount: (existing?.rpcReadCount ?? 0) + 1,
        lastReadFailed: false,
        updatedAtBlock: block.number,
      };
      context.Allowance.set(row);
    }),
  );
  await trackOpenSpenders(context, safe, token, changes);
}

// 1. Registration. Some Safe on the chain executes every few seconds, and
// each one emits ExecutionSuccess or ExecutionFailure. That stream is the
// heartbeat: on every beat, any Safe the list API names that isn't registered
// yet is registered. So a Safe added to the API is tracked within a block or
// two, whether or not it is active itself.
const EXECUTION_EVENTS = ["ExecutionSuccess", "ExecutionSuccessV141", "ExecutionFailure", "ExecutionFailureV141"] as const;

for (const event of EXECUTION_EVENTS) {
  indexer.contractRegister({ contract: "TrackedSafe", event, wildcard: true }, async ({ event, context }) => {
    const chainId = context.chain.id;
    for (const safe of await trackedSafes((message) => context.log.warn(message))) {
      // Re-adding a registered address is a no-op, and doing it on every beat
      // means a registration undone by a reorg is simply made again.
      context.chain.TrackedSafe.add(safe as `0x${string}`);
      if (registrationBlock(chainId, safe) === undefined) markRegistered(chainId, safe, event.block.number);
    }
  });
}

// Safes whose snapshot is old enough that no reorg can undo it. Saves a
// database read per tracked Safe on every heartbeat.
const settledSnapshots = new Set<string>();
const preloadedSnapshots = new Set<string>();
const REORG_SAFE_DEPTH = 200;

/**
 * Backfill, once per Safe, as soon as it is registered.
 *
 * HyperSync returns every (token, spender) the Safe has ever approved, however
 * long ago. Each pair is then read from the chain once, at this block. From
 * here the event handlers keep the amounts correct, so the Safe's historical
 * transfers never need replaying. Not found: approvals on tokens that emit no
 * Approval log.
 */
async function snapshotApprovals(context: Context, safe: string, block: Block) {
  const settledKey = `${context.chain.id}-${safe}`;
  if (settledSnapshots.has(settledKey)) return;
  const row = await context.Safe.get(safe);
  if (row?.snapshotBlock !== undefined) {
    if (!context.isPreload && block.number - row.snapshotBlock > REORG_SAFE_DEPTH) settledSnapshots.add(settledKey);
    return;
  }
  // The preload pass runs a whole batch in parallel before any Safe row is
  // written, so every heartbeat in the batch would start its own backfill.
  // Warm the cache for the first one only.
  if (context.isPreload) {
    if (preloadedSnapshots.has(settledKey)) return;
    preloadedSnapshots.add(settledKey);
  }
  const pairs = await context.effect(getApprovalHistory, { owner: safe, toBlock: block.number });

  const byToken = new Map<string, Map<string, bigint>>();
  for (const pair of pairs) {
    const spenders = byToken.get(pair.token) ?? new Map();
    byToken.set(pair.token, spenders.set(pair.spender, pair.lastEventAmount));
  }
  await Promise.all(
    [...byToken].map(([token, spenders]) => syncFromChain(context, safe, token, [...spenders.keys()], block, spenders)),
  );
  context.Safe.set({ ...(row ?? newSafe(safe)), snapshotBlock: block.number, snapshotPairCount: pairs.length });
}

type SafeTx = {
  hash: string;
  safe: string;
  executor: string;
  input: Hex;
  reverted: boolean;
  executionFailed: boolean;
  block: Block;
  timestamp: number;
};

/**
 * Record a Safe transaction and the approvals in its calldata: approve,
 * increaseAllowance and decreaseAllowance, directly or inside a MultiSend.
 * This catches approvals on tokens that emit no Approval log, and ties each
 * approval to the Safe transaction that made it.
 */
async function recordSafeTransaction(context: Context, tx: SafeTx, decodable: boolean) {
  const calls = decodable ? decodeApprovalCalls(tx.input) : [];
  context.SafeTransaction.set({
    id: tx.hash,
    safe_id: tx.safe,
    executor: tx.executor,
    selector: tx.input.slice(0, 10),
    reverted: tx.reverted,
    executionFailed: tx.executionFailed,
    blockNumber: tx.block.number,
    timestamp: tx.timestamp,
    approvalCallCount: calls.length,
  });
  calls.forEach((call, i) =>
    context.ApprovalCall.set({ id: `${tx.hash}-${i}`, transaction_id: tx.hash, safe_id: tx.safe, ...call }),
  );
  await bumpSafe(context, tx.safe, "transactionCount");

  if (tx.reverted || tx.executionFailed || calls.length === 0) return;
  // The calldata names exactly which (token, spender) pairs to check, so
  // this is one read per approval the Safe makes and none otherwise.
  const spendersByToken = new Map<string, Set<string>>();
  for (const call of calls) {
    const spenders = spendersByToken.get(call.token) ?? new Set();
    spendersByToken.set(call.token, spenders.add(call.spender));
  }
  for (const [token, spenders] of spendersByToken) {
    await syncFromChain(context, tx.safe, token, [...spenders], tx.block);
  }
}

// 2. The same heartbeat, as a handler. It snapshots any registered Safe that
// has no snapshot yet, then records the execution if it belongs to a tracked
// Safe. Executions of every other Safe on the chain end here.
for (const event of EXECUTION_EVENTS) {
  indexer.onEvent(
    {
      contract: "TrackedSafe",
      event,
      wildcard: true,
      fields: { transaction: ["hash", "from", "to", "input"], block: ["timestamp", "hash"] },
    },
    async ({ event: log, context }) => {
      const block = { number: log.block.number, hash: log.block.hash };
      const safes = await context.effect(getSafeList, block.number);
      await Promise.all(
        safes
          // Not before the block its events start arriving from.
          .filter((safe) => (registrationBlock(context.chain.id, safe) ?? 0) <= block.number)
          .map((safe) => snapshotApprovals(context, safe, block)),
      );

      const safe = lower(log.srcAddress);
      if (!safes.includes(safe)) return;
      const { transaction } = log;
      await recordSafeTransaction(
        context,
        {
          hash: transaction.hash,
          safe,
          executor: transaction.from ? lower(transaction.from) : "",
          input: transaction.input,
          reverted: false,
          executionFailed: event.startsWith("ExecutionFailure"),
          block,
          timestamp: log.block.timestamp,
        },
        // The calldata is this Safe's own execTransaction only when the
        // transaction was sent straight to it, not via a relayer or module.
        transaction.to !== undefined && lower(transaction.to) === safe,
      );
    },
  );
}

// 3. Transactions that reverted outright. They emit no event at all, so only
// indexer.onTransaction sees them. Its filter is static (it can't follow
// runtime registrations), so this covers the seed list in src/safes.ts.
indexer.onTransaction(
  {
    name: "RevertedSafeTransactions",
    where: () => ({ transaction: { to: SAFES, status: [0] } }),
    fields: { transaction: ["hash", "from", "to", "input"], block: ["timestamp", "hash"] },
  },
  async ({ transaction, context }) => {
    if (!transaction.to) return;
    await recordSafeTransaction(
      context,
      {
        hash: transaction.hash,
        safe: lower(transaction.to),
        executor: transaction.from ? lower(transaction.from) : "",
        input: transaction.input,
        reverted: true,
        executionFailed: false,
        block: { number: transaction.block.number, hash: transaction.block.hash },
        timestamp: transaction.block.timestamp,
      },
      true,
    );
  },
);

// 4. Approval logs where the owner is a tracked Safe. No RPC call: the log
// carries the new allowance. Also covers approvals that never appear as a
// transaction to the Safe (modules, ERC-4337, a parent Safe, permit).
indexer.onEvent(
  {
    contract: "TrackedSafe",
    event: "Approval",
    wildcard: true,
    // Follows the registered set: no restart when a Safe is added.
    where: ({ chain }) => ({ params: { owner: chain.TrackedSafe.addresses } }),
  },
  async ({ event, context }) => {
    const pair = { safe: lower(event.params.owner), token: lower(event.srcAddress), spender: lower(event.params.spender) };
    const amount = event.params.value;
    const id = allowanceId(pair);
    const existing = await context.Allowance.get(id);

    context.Allowance.set({
      id,
      safe_id: pair.safe,
      token: pair.token,
      spender: pair.spender,
      hasApproved: true,
      amount,
      isUnlimited: amount >= UNLIMITED,
      amountSource: "APPROVAL_EVENT",
      lastApprovalEventAmount: amount,
      correctedByRpc: existing?.correctedByRpc ?? false,
      rpcReadCount: existing?.rpcReadCount ?? 0,
      lastReadFailed: false,
      updatedAtBlock: event.block.number,
    });
    await trackOpenSpenders(context, pair.safe, pair.token, new Map([[pair.spender, amount]]));
    await bumpSafe(context, pair.safe, "approvalEventCount");
  },
);

// 5. Transfers out of a tracked Safe: the only signal that an allowance may
// have been spent. Most tokens emit no Approval on transferFrom, and the
// Transfer log names the Safe as `from` but not the spender that moved the
// funds, so the amount can't be subtracted from any one allowance. Instead,
// re-read the allowances that could have changed: the open ones for this Safe
// and token. A Safe with no finite allowance on the token costs zero RPC calls.
indexer.onEvent(
  {
    contract: "TrackedSafe",
    event: "Transfer",
    wildcard: true,
    where: ({ chain }) => ({ params: { from: chain.TrackedSafe.addresses } }),
    fields: { block: ["hash"] },
  },
  async ({ event, context }) => {
    if (event.params.value === 0n) return;
    const safe = lower(event.params.from);
    const token = lower(event.srcAddress);
    const tracked = await context.SafeToken.get(safeTokenId(safe, token));
    if (!tracked || tracked.openSpenders.length === 0) return;
    await syncFromChain(context, safe, token, tracked.openSpenders, { number: event.block.number, hash: event.block.hash });
  },
);
