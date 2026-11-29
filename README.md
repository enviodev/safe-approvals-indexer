# Safe approvals indexer

A [HyperIndex](https://docs.envio.dev) example that answers one question for a set of Safes on Ethereum mainnet: what has each Safe approved, and how much is left?

Events tell the indexer when something might have changed. The chain tells it the amount.

Built on `envio@3.19.0`, the first release with `indexer.onTransaction`.

## The problem

`Approval(owner, spender, value)` tells you an allowance was set. It rarely tells you when it was spent:

- Most tokens (OpenZeppelin v5, USDT, USDC, WETH) emit no `Approval` when `transferFrom` draws an allowance down.
- The `Transfer` that does fire names the Safe as `from`, but not the spender that moved the funds. With two open allowances on one token there is no way to know which one to reduce, or whether the Safe simply sent the tokens itself.

An indexer that only reads events therefore overstates allowances. The only source of truth is `allowance(owner, spender)` on the token, and calling that on every block for every pair is expensive.

### One allowance, step by step

A Safe approves a router for 1,000 USDC, and the two ledgers drift apart:

| Step | Log emitted | Events-only indexer | On chain | What this indexer does | RPC |
| --- | --- | --- | --- | --- | --- |
| Safe approves the router for 1,000 | `Approval(Safe, Router, 1000)` | 1,000 | 1,000 | Stores the value from the log and marks the router as an open spender | 0 |
| Router pulls 400 with `transferFrom` | `Transfer(Safe, Pool, 400)`, no `Approval` | 1,000 | 600 | A transfer left the Safe and one allowance is open, so it reads `allowance(Safe, Router)` at this block | 1 |
| Safe pays a contributor 50 itself | `Transfer(Safe, Contributor, 50)` | 1,000 | 600 | The log looks the same as the last one, so it reads again and finds no change. That is the price of being right | 1 |
| Router pulls the remaining 600 | `Transfer(Safe, Pool, 600)`, no `Approval` | 1,000 | 0 | The read returns zero and the router leaves the open list | 1 |
| Safe sends another 200 | `Transfer(Safe, Vendor, 200)` | 1,000 | 0 | Nothing is open for this Safe and token, so the transfer is ignored | 0 |

Three reads in total, and the events-only figure ends 1,000 too high.

### What a run finds

From a local run on 29 Nov 2026, partway through a sync, with 65 Safes registered:

| | Count |
| --- | --- |
| Past approval pairs found by the HyperSync backfill | 1,864 |
| Allowances tracked | 1,891 |
| Allowances where the last `Approval` event overstates the chain | 810 (43%) |
| `allowance()` reads made | 2,588 |

## The approach

Use events and transactions to decide **when** to ask, and the chain to answer.

```mermaid
flowchart LR
  HS["HyperSync<br/>logs and transactions, filtered server side<br/>plus the one-off history backfill"] --> H
  API["Safe list API<br/>which Safes to track, polled every 15s"] --> H
  RPC["Archive RPC<br/>allowance(owner, spender) only, cached"] --> H
  H["HyperIndex handlers<br/>decide when a read is needed"] --> A["Allowance"]
  H --> T["SafeTransaction, ApprovalCall"]
  A --> G["GraphQL API"]
  T --> G
```

| Signal | What the handler does | RPC cost |
| --- | --- | --- |
| A tracked Safe executes (`ExecutionSuccess` / `ExecutionFailure`) | Decodes `execTransaction` and MultiSend calldata for approve, increaseAllowance and decreaseAllowance, and confirms each on chain | One read per approval call, otherwise none |
| `Approval` with a tracked Safe as owner (wildcard, any token) | Sets the amount straight from the log | None |
| `Transfer` out of a tracked Safe (wildcard, any token) | Re-reads only the allowances still **open** for that Safe and token | One read per open allowance, usually zero |
| A transaction to a seed Safe reverts (`indexer.onTransaction`, `status: [0]`) | Records the attempt and any approvals in its calldata. A revert emits no event, so nothing else can see it | None |
| A Safe is seen for the first time | One HyperSync query for its whole approval history, then one read per pair found | One read per past pair, once |

### When a transfer costs nothing

"Open" means finite and non-zero. The `SafeToken` entity keeps the list of open spenders per Safe and token. A transfer out of the Safe only re-reads that list, and for most transfers it is empty:

| State of the allowance | Why | RPC |
| --- | --- | --- |
| Never approved | No spender has an allowance on this token | 0 |
| Revoked or fully spent | The allowance is zero. It leaves the list the moment that is known | 0 |
| Unlimited (`>= 2^255`) | Tokens do not draw these down | 0 |
| Finite and non-zero | Could have been spent by this transfer, so it is read at this block | 1 |

The reads go through the [Effect API](https://docs.envio.dev/docs/HyperIndex/effect-api) (`src/effects.ts`). The block number is part of the effect input, so a result never changes and is cached permanently: a re-sync replays from the cache without touching the RPC. Reads for the same block are folded into one Multicall3 `eth_call`.

All filtering on the Safe addresses happens server side in HyperSync. The indexer never sees the rest of the chain's transfers.

### Adding Safes on the fly, from an API

The set of Safes is not in `config.yaml`. It comes from an external API (`ENVIO_SAFES_API_URL`, a JSON array of addresses) and can grow while the indexer runs, with no restart:

1. Every Safe on the chain emits `ExecutionSuccess` or `ExecutionFailure` when it executes. A wildcard `indexer.contractRegister` runs on all of them (about 5,000 a day on mainnet) and asks `src/registry.ts` whether the emitting Safe is on the list. The list is cached and re-fetched every 15 seconds.
2. A listed Safe is registered with `context.chain.TrackedSafe.add(address)`.
3. The `Approval` and `Transfer` filters are written against `chain.TrackedSafe.addresses`, so they follow the registered set.

So a Safe added to the API is tracked from its next execution, including everything else in that block. Its past approvals are then backfilled (next section), and from there it behaves like every other tracked Safe.

### History backfill from HyperSync

The first time a Safe is seen, `snapshotApprovals` brings in everything it approved before that block:

1. One HyperSync query (`getApprovalHistory` effect) for every `Approval` log with the Safe as owner, from genesis. That returns every token and spender it has ever approved. No RPC.
2. One `allowance()` read per pair, at that block, folded into a few multicalls.

From there the handlers keep the amounts current, so the Safe's historical transfers are never replayed. This also means `start_block` does not limit what you know about a Safe: its full approval history arrives at its first execution, wherever the indexer started. The config starts about three days back for that reason, so a first sync takes minutes.

`pnpm safes-api` runs a local stand-in for the API, seeded with the 100 Safes in `src/safes.ts`:

```bash
curl -X POST localhost:4010/safes -H 'content-type: application/json' \
  -d '{"address": "0x29065a4c1f2f20d1e263930088890d6f49fe715a"}'
```

Two consequences to know about:

- **Tracking starts at the next execution, not the moment you add it.** The list is checked as blocks are fetched, and the indexer fetches ahead of what it has processed.
- **Not replayable.** What gets registered depends on what the API said at the time. A re-sync registers every listed Safe from its first execution in the range, which is more complete than the original run, not identical to it.

### Calldata and `onTransaction`

Events only exist for calls that chose to log. The execution handler reads the transaction's calldata, decodes `execTransaction` (and `MultiSend` batches inside it) and finds every `approve`, `increaseAllowance` and `decreaseAllowance` the Safe was asked to make. That adds approvals on tokens that emit no `Approval` log, and the Safe transaction behind each approval: who executed it, when, and whether the inner call failed. Calldata states intent, not outcome, so each one is confirmed with an `allowance()` read rather than trusting the argument.

A transaction that reverts outright emits nothing, so only `indexer.onTransaction` can see it. Its filter is static in `envio@3.19.0` (it cannot follow runtime registrations), so reverted attempts are recorded for the seed list in `src/safes.ts` only.

Approvals made without a direct transaction to the Safe (modules, ERC-4337, a parent Safe) are still caught by the `Approval` event handler.

## Layout

```
config.yaml                     one TrackedSafe contract, no addresses
schema.graphql                  Safe, Allowance, SafeToken, SafeTransaction, ApprovalCall
src/safes.ts                    seed list of 100 Safe addresses
src/registry.ts                 the Safe list, fetched from the API and cached
scripts/safes-api.mjs           local stand-in for that API
src/effects.ts                  getAllowance (RPC) and getApprovalHistory (HyperSync) effects
src/calldata.ts                 execTransaction / MultiSend decoding
src/handlers/SafeApprovals.ts   registration and the handlers
src/indexer.test.ts             tests with simulated events, transactions and a fake RPC
```

## Run

Needs Node 22.15+ and Docker.

```bash
pnpm install
cp .env.example .env   # add your ENVIO_API_TOKEN and an archive RPC
pnpm safes-api         # optional: local Safe list API on :4010
pnpm dev               # GraphQL at http://localhost:8080, password `testing`
pnpm test
```

`ENVIO_RPC_URL` must be an archive node that supports `eth_call`. It is only used for allowance reads; events and transactions come from HyperSync.

## Queries

Allowances where the chain disagreed with the events:

```graphql
{
  Allowance(where: { correctedByRpc: { _eq: true } }) {
    safe_id
    token
    spender
    amount                   # on chain
    lastApprovalEventAmount  # what the last Approval log said
    rpcReadCount
  }
}
```

Safe transactions that made approvals:

```graphql
{
  SafeTransaction(where: { approvalCallCount: { _gt: 0 } }, order_by: { blockNumber: desc }) {
    id
    safe_id
    executor
    reverted
    approvalCalls { token spender method value }
  }
}
```

## Limits

- **Tokens that emit no `Approval` log are missed by the history backfill.** They appear once the Safe approves them again in a transaction the indexer can decode.
- **Amounts are end-of-block.** `eth_call` reads state after the whole block, so an allowance set and spent twice within one block shows the final value only.
- **A spend with no `Transfer` out of the Safe is missed** until the next signal. Standard tokens always emit one. A token that moves balances silently would need a periodic `onBlock` sweep of open allowances.
- **Reverted transactions are recorded for the seed list only.** Transaction filters are static in `envio@3.19.0` and cannot follow Safes added later.
- **Permit2 and similar routers** hold one token allowance and keep their own per-spender allowances internally. Those live in Permit2's events, not the token's, and are not indexed here.
- **A Safe that never executes is never registered.** Registration is triggered by the Safe's own execution events (v1.3.0 and later). A Safe that only ever acts through modules would need a different trigger.
