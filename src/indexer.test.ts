import { beforeEach, describe, expect, it } from "vitest";
import { createTestIndexer } from "envio";
import { encodeFunctionData, encodePacked, parseAbi, type Hex } from "viem";
import { decodeApprovalCalls } from "./calldata.js";
import { FAKE_HISTORY, FAKE_READER } from "./effects.js";
import { SAFES } from "./safes.js";

// Use the seed list in src/safes.ts, not whatever API a local .env points at.
process.env.ENVIO_SAFES_API_URL = "";

// The indexer reports every address in lowercase (address_format in config.yaml).
const SAFE = SAFES[0].toLowerCase() as Hex;
const IDLE_SAFE = SAFES[1].toLowerCase() as Hex;
const SPENDER = "0x1111111254eeb25477b68fb85ed929f73a960582";
const OTHER_SPENDER = "0xdef1c0ded9bec7f1a1670819833240f027b25eff";
const RECIPIENT = "0x00000000000000000000000000000000000000aa";
const EXECUTOR = "0x00000000000000000000000000000000000000bb";
const UNLISTED_SAFE = "0x00000000000000000000000000000000000000cc";
const MULTISEND = "0x38869bf66a61cf6bdb996a6ae40d5853fd43b526";
const ZERO = "0x0000000000000000000000000000000000000000";
// Simulated blocks must be at or after start_block in config.yaml.
const B = 27_000_000;

const abi = parseAbi([
  "function approve(address spender, uint256 value)",
  "function transfer(address to, uint256 value)",
  "function multiSend(bytes transactions)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
]);
const approve = (spender: Hex, value: bigint) => encodeFunctionData({ abi, functionName: "approve", args: [spender, value] });
const exec = (to: Hex, data: Hex, operation = 0) =>
  encodeFunctionData({ abi, functionName: "execTransaction", args: [to, 0n, data, operation, 0n, 0n, 0n, ZERO, ZERO, "0x"] });
const multiSend = (calls: { to: Hex; data: Hex }[]) =>
  encodeFunctionData({
    abi,
    functionName: "multiSend",
    args: [
      encodePacked(
        calls.flatMap(() => ["uint8", "address", "uint256", "uint256", "bytes"]),
        calls.flatMap((c) => [0, c.to, 0n, BigInt((c.data.length - 2) / 2), c.data]),
      ),
    ],
  });

// A fake chain: allowance per "token-spender", and a log of every RPC read.
let onChain: Record<string, bigint | null>;
let reads: string[];
// What HyperSync would return as each Safe's past approvals.
let history: Record<string, { token: string; spender: string; lastEventAmount: bigint }[]>;
// The effect cache is module-level and outlives a test, so every test uses
// its own token address.
let tokenSeq = 0;
const nextToken = () => `0x${(++tokenSeq).toString(16).padStart(40, "c")}` as Hex;

beforeEach(() => {
  onChain = {};
  reads = [];
  history = {};
  (globalThis as Record<symbol, unknown>)[FAKE_HISTORY] = async (_chainId: number, q: { owner: string }) => history[q.owner] ?? [];
  (globalThis as Record<symbol, unknown>)[FAKE_READER] = async (_chainId: number, q: { token: string; spender: string; blockNumber: number }) => {
    reads.push(`${q.spender}@${q.blockNumber}`);
    const amount = onChain[`${q.token}-${q.spender}`];
    return amount === undefined ? 0n : amount;
  };
});

const approval = (token: Hex, spender: Hex, value: bigint, block: number) => ({
  contract: "TrackedSafe" as const,
  event: "Approval" as const,
  srcAddress: token,
  params: { owner: SAFE, spender, value },
  block: { number: B + block, hash: `0x${(B + block).toString(16).padStart(64, "0")}` as Hex },
});
const transferOut = (token: Hex, value: bigint, block: number) => ({
  contract: "TrackedSafe" as const,
  event: "Transfer" as const,
  srcAddress: token,
  params: { from: SAFE, to: RECIPIENT, value },
  block: { number: B + block, hash: `0x${(B + block).toString(16).padStart(64, "0")}` as Hex },
});

let txSeq = 0;
const execution = (
  input: Hex,
  block: number,
  event: "ExecutionSuccess" | "ExecutionFailure" | "ExecutionSuccessV141" = "ExecutionSuccess",
  safe: Hex = SAFE,
) => ({
  contract: "TrackedSafe" as const,
  event,
  srcAddress: safe,
  params: { txHash: `0x${"00".repeat(32)}` as Hex, payment: 0n },
  block: { number: B + block, timestamp: 1_700_000_000 + block, hash: `0x${(B + block).toString(16).padStart(64, "0")}` as Hex },
  transaction: { hash: `0x${(++txSeq).toString(16).padStart(64, "0")}` as Hex, from: EXECUTOR, to: safe, input },
});
// A Safe is registered at its first execution, so each scenario starts with one.
const firstExecution = () => execution("0x", 1);

describe("allowance tracking", () => {
  it("takes the amount from the Approval event without an RPC call", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    await indexer.process({ chains: { 1: { simulate: [firstExecution(), approval(token, SPENDER, 1000n, 10)] } } });

    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({
      hasApproved: true,
      amount: 1000n,
      amountSource: "APPROVAL_EVENT",
      correctedByRpc: false,
    });
    expect(reads).toEqual([]);
  });

  it("re-reads only the open allowances when the Safe's tokens move", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    // The spender pulled 400 with transferFrom. The token emitted no Approval.
    onChain[`${token}-${SPENDER}`] = 600n;

    await indexer.process({
      chains: { 1: { simulate: [firstExecution(), approval(token, SPENDER, 1000n, 10), transferOut(token, 400n, 11)] } },
    });

    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({
      amount: 600n,
      lastApprovalEventAmount: 1000n, // what an events-only indexer still shows
      amountSource: "ETH_CALL",
      correctedByRpc: true,
      rpcReadCount: 1,
    });
    expect(reads).toEqual([`${SPENDER}@${B + 11}`]);
  });

  it("makes no RPC call for a transfer when nothing finite is approved", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    await indexer.process({
      chains: {
        1: {
          simulate: [
            firstExecution(),
            transferOut(token, 5n, 10), // never approved
            approval(token, SPENDER, 2n ** 256n - 1n, 11), // unlimited
            transferOut(token, 5n, 12),
            approval(token, OTHER_SPENDER, 50n, 13),
            approval(token, OTHER_SPENDER, 0n, 14), // revoked
            transferOut(token, 5n, 15),
          ],
        },
      },
    });

    expect(reads).toEqual([]);
    expect((await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).isUnlimited).toBe(true);
  });

  it("stops re-reading an allowance once it is fully spent", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    onChain[`${token}-${SPENDER}`] = 0n;
    await indexer.process({
      chains: {
        1: {
          simulate: [firstExecution(), approval(token, SPENDER, 100n, 10), transferOut(token, 100n, 11), transferOut(token, 7n, 12)],
        },
      },
    });

    expect((await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).amount).toBe(0n);
    expect(reads).toEqual([`${SPENDER}@${B + 11}`]);
  });
});

describe("Safe transactions", () => {
  it("finds an approval in calldata that emitted no event, and reads it", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    onChain[`${token}-${SPENDER}`] = 250n;

    await indexer.process({ chains: { 1: { simulate: [execution(exec(token, approve(SPENDER, 250n)), 20)] } } });

    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({
      amount: 250n,
      amountSource: "ETH_CALL",
      lastApprovalEventAmount: undefined,
    });
    const [tx] = await indexer.SafeTransaction.getAll();
    expect(tx).toMatchObject({ safe_id: SAFE, executor: EXECUTOR, selector: "0x6a761202", reverted: false, approvalCallCount: 1 });
    expect(await indexer.ApprovalCall.getAll()).toMatchObject([{ token, spender: SPENDER, method: "approve", value: 250n }]);
  });

  it("records a failed execution without an RPC call", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    await indexer.process({
      chains: { 1: { simulate: [execution(exec(token, approve(SPENDER, 9n)), 21, "ExecutionFailure")] } },
    });

    const [tx] = await indexer.SafeTransaction.getAll();
    expect(tx).toMatchObject({ reverted: false, executionFailed: true, approvalCallCount: 1 });
    expect(await indexer.Allowance.getAll()).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("records a reverted transaction to a seed Safe from onTransaction", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    await indexer.process({
      chains: {
        1: {
          simulate: [
            {
              transaction: { hash: `0x${"ab".repeat(32)}`, from: EXECUTOR, to: SAFE, input: exec(token, approve(SPENDER, 9n)), status: 0 },
              block: { number: B + 22, timestamp: 1_700_000_022, hash: `0x${"22".repeat(32)}` },
            },
          ],
        },
      },
    });

    const [tx] = await indexer.SafeTransaction.getAll();
    expect(tx).toMatchObject({ reverted: true, executionFailed: false, approvalCallCount: 1 });
    expect(reads).toEqual([]);
  });

  it("ignores an approve on a contract with no allowance() (an NFT)", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    onChain[`${token}-${SPENDER}`] = null;
    await indexer.process({ chains: { 1: { simulate: [execution(exec(token, approve(SPENDER, 42n)), 23)] } } });
    expect(await indexer.Allowance.getAll()).toEqual([]);
  });
});

describe("registration", () => {
  it("registers every listed Safe when any Safe on the chain executes", async () => {
    const indexer = createTestIndexer();
    // The executing Safe is not on the list. It is only the heartbeat.
    await indexer.process({ chains: { 1: { simulate: [execution("0x", 30, "ExecutionSuccessV141", UNLISTED_SAFE)] } } });

    expect(indexer.chains[1].TrackedSafe.addresses).toHaveLength(SAFES.length);
    expect(indexer.chains[1].TrackedSafe.addresses).toContain(IDLE_SAFE);
    expect(indexer.chains[1].TrackedSafe.addresses).not.toContain(UNLISTED_SAFE);
    expect(await indexer.SafeTransaction.getAll()).toEqual([]);
  });

  it("snapshots a Safe that never executes itself", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    history[IDLE_SAFE] = [{ token, spender: SPENDER, lastEventAmount: 500n }];
    onChain[`${token}-${SPENDER}`] = 120n;

    await indexer.process({ chains: { 1: { simulate: [execution("0x", 31, "ExecutionSuccess", UNLISTED_SAFE)] } } });

    expect(await indexer.Safe.getOrThrow(IDLE_SAFE)).toMatchObject({ snapshotBlock: B + 31, snapshotPairCount: 1, transactionCount: 0 });
    expect(await indexer.Allowance.getOrThrow(`${IDLE_SAFE}-${token}-${SPENDER}`)).toMatchObject({
      amount: 120n,
      lastApprovalEventAmount: 500n,
    });
  });
});

describe("failed reads", () => {
  it("keeps the old amount and flags the row when the token gives no answer", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    onChain[`${token}-${SPENDER}`] = null;
    await indexer.process({
      chains: { 1: { simulate: [firstExecution(), approval(token, SPENDER, 1000n, 50), transferOut(token, 400n, 51)] } },
    });
    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({ amount: 1000n, lastReadFailed: true });

    // Not cached: the next transfer reads again and recovers.
    onChain[`${token}-${SPENDER}`] = 600n;
    await indexer.process({ chains: { 1: { simulate: [transferOut(token, 1n, 52)] } } });
    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({ amount: 600n, lastReadFailed: false });
  });
});

describe("history backfill", () => {
  it("snapshots a Safe's past approvals once, one read per pair", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    // Approved long before the indexer's start block. 400 of the 1000 has
    // since been spent, and the second approval was used up entirely.
    history[SAFE] = [
      { token, spender: SPENDER, lastEventAmount: 1000n },
      { token, spender: OTHER_SPENDER, lastEventAmount: 50n },
    ];
    onChain[`${token}-${SPENDER}`] = 600n;
    onChain[`${token}-${OTHER_SPENDER}`] = 0n;

    await indexer.process({ chains: { 1: { simulate: [execution("0x", 40), execution("0x", 41)] } } });

    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).toMatchObject({
      hasApproved: true,
      amount: 600n,
      lastApprovalEventAmount: 1000n,
      correctedByRpc: true,
    });
    expect(await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${OTHER_SPENDER}`)).toMatchObject({
      hasApproved: true,
      amount: 0n,
      lastApprovalEventAmount: 50n,
    });
    expect(await indexer.Safe.getOrThrow(SAFE)).toMatchObject({ snapshotBlock: B + 40, snapshotPairCount: 2 });
    // Read once each, at the first execution only.
    expect(reads.sort()).toEqual([`${SPENDER}@${B + 40}`, `${OTHER_SPENDER}@${B + 40}`].sort());
  });

  it("keeps a backfilled allowance current afterwards", async () => {
    const indexer = createTestIndexer();
    const token = nextToken();
    history[SAFE] = [{ token, spender: SPENDER, lastEventAmount: 1000n }];
    onChain[`${token}-${SPENDER}`] = 600n;
    await indexer.process({ chains: { 1: { simulate: [execution("0x", 42)] } } });

    onChain[`${token}-${SPENDER}`] = 100n;
    await indexer.process({ chains: { 1: { simulate: [transferOut(token, 500n, 43)] } } });

    expect((await indexer.Allowance.getOrThrow(`${SAFE}-${token}-${SPENDER}`)).amount).toBe(100n);
    expect(reads).toEqual([`${SPENDER}@${B + 42}`, `${SPENDER}@${B + 43}`]);
  });
});

describe("decodeApprovalCalls", () => {
  it("unpacks approvals from a MultiSend batch and skips the other calls", () => {
    const tokenA = nextToken();
    const tokenB = nextToken();
    const batch = multiSend([
      { to: tokenA, data: approve(SPENDER, 1n) },
      { to: tokenA, data: encodeFunctionData({ abi, functionName: "transfer", args: [RECIPIENT, 5n] }) },
      { to: tokenB, data: approve(OTHER_SPENDER, 2n) },
    ]);
    expect(decodeApprovalCalls(exec(MULTISEND, batch, 1))).toMatchObject([
      { token: tokenA, spender: SPENDER, method: "approve", value: 1n },
      { token: tokenB, spender: OTHER_SPENDER, method: "approve", value: 2n },
    ]);
  });

  it("returns nothing for calldata it doesn't understand", () => {
    expect(decodeApprovalCalls("0x")).toEqual([]);
    expect(decodeApprovalCalls("0x6a761202deadbeef")).toEqual([]);
  });
});
