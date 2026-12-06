# Effect Services, EIP-6963 Discovery and v1.1 Channels

Stax models every system primitive and third-party extension as a typed Effect 4 `Context.Service` discovered through a generalized EIP-6963 `ServiceRegistry`, keeping Web and Desktop frontend code 100% shared via pure dependency injection.

```mermaid
flowchart LR
  Host["@stax/host Pure-DI UI\n(Zero node:* / bun:*)"]
  Reg["ServiceRegistry\n(Generalized EIP-6963 RDNS)"]

  subgraph CoreServices["Core System Services (@stax/services + @stax/node)"]
    Wallet["WalletService\nsh.tevm.stax.wallet\nIsolated Keys + Sim Guard"]
    WalletApp["WalletApp\nsh.tevm.stax.wallet-app\nSwappable UI Only"]
    Node["StaxNode\nsh.tevm.stax.node\nFork-Isolated Router"]
    Explorer["ExplorerService\nsh.tevm.stax.explorer\nL1-L4 Local-First"]
    Vfs["VfsService\nsh.tevm.stax.vfs\nCoW Overlay + Snapshots"]
    Sync["SyncService\nsh.tevm.stax.sync\n(cursor, generation) Fence"]
  end

  subgraph Channels["v1.1 State Channel Seams"]
    Journal["JournalStore\nEIP-712 Hash-Chained Log"]
    Settle["SettlementAdapter\nDirectTx | ChannelEscrow | ChannelZk"]
  end

  Host --> Reg
  Reg --> Wallet
  Reg --> WalletApp
  Reg --> Node
  Reg --> Explorer
  Reg --> Vfs
  Reg --> Sync
  WalletApp -. "Approves via host strip" .-> Wallet
  Node -- "SimulationReceipt" --> Wallet
  Sync --> Journal
  Journal --> Settle
```

## 1. Generalized EIP-6963 `ServiceRegistry`

Ethereum's EIP-6963 established clean reverse-DNS announcement for wallets. `@stax/services` generalizes that pattern to every system and user service through `ServiceRegistry`:

- Every provider registers an immutable `ServiceDescriptor` containing `{ info: { uuid, name, icon, rdns }, version, capabilities }` alongside its Effect service implementation.
- `announce(descriptor, provider)` returns a deterministic `unsubscribe()` cleanup that emits a `Revoked` event.
- `subscribe(listener)` immediately replays all active providers (`Announced`) and streams future lifecycle events.
- `findByRdns(rdns)` resolves the active provider for any reverse-DNS identifier.

```ts
import { Effect } from "effect"
import {
  ServiceRegistry,
  ServiceRegistryMemory,
  intersectCapabilities,
  requireCapability
} from "@stax/services"

const discoverWallet = Effect.gen(function* () {
  const registry = yield* ServiceRegistry
  const unsubscribe = yield* registry.announce(
    {
      info: {
        uuid: "8a2f7e4b-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
        name: "Stax Keychain Wallet",
        icon: "data:image/svg+xml,<svg/>",
        rdns: "sh.tevm.stax.wallet"
      },
      version: "0.1.0",
      capabilities: ["wallet:read", "wallet:sign"]
    },
    { kind: "wallet-provider" }
  )

  const wallet = yield* registry.findByRdns("sh.tevm.stax.wallet")
  const granted = intersectCapabilities(["wallet:read", "wallet:sign"], ["wallet:read"])
  yield* requireCapability(granted, "wallet:read")
  unsubscribe()
  return wallet?.descriptor.info.name
}).pipe(Effect.provide(ServiceRegistryMemory))
```

## 2. `WalletService` vs `WalletApp` Key Isolation

Stax draws a hard security boundary between signing keys and wallet UI:

| Component | Default RDNS | Responsibility | Isolation Rule |
| --- | --- | --- | --- |
| `WalletService` | `sh.tevm.stax.wallet` | Holds encrypted keys inside OS Keychain or an isolated Bun signer closure | Raw key material never enters any WebView, renderer, or app sandbox |
| `WalletApp` | `sh.tevm.stax.wallet-app` | Normal Stax UI app for inspecting balances, activity, and signing approvals | Swappable for any third-party wallet UI without migrating keys |

### Canonical Tx Envelope Binding and Simulation-Before-Sign

`WalletService.signTransaction` unconditionally refuses signing unless all five checks pass:
1. `trigger` must be `"user"`. Any `"agent"` trigger fails with `PersonOnlyViolationError`.
2. A `SimulationReceipt` from `StaxNode.simulateBeforeSign` must be attached (`verifierTag === "zevm-local-fork"`).
3. `simulation.succeeded` must be `true`. Reverted simulations cannot be signed.
4. `nowMs <= simulation.expiresAtMs` and `simulation.chainId === tx.chainId`.
5. `simulation.txDigest` must equal `computeTxDigest(tx)` over the canonical JSON envelope (`chainId`, lowercased `from`/`to`/`data`, `valueWei`, `nonce`, `gasLimit`).

```ts
import { Effect } from "effect"
import { StaxNode, StaxNodeLayer } from "@stax/node"
import { WalletService, WalletServiceMemory } from "@stax/services"

const signOnBase = Effect.gen(function* () {
  const node = yield* StaxNode
  const wallet = yield* WalletService
  const from = yield* wallet.getAccount()

  const tx = {
    chainId: 8453,
    from,
    to: "0x2222222222222222222222222222222222222222",
    data: "0x",
    valueWei: 1_000_000_000_000_000n,
    nonce: 0,
    gasLimit: 21_000n
  }

  const simulation = yield* node.simulateBeforeSign(tx)
  return yield* wallet.signTransaction({ tx, simulation, trigger: "user" })
})
```

## 3. Unified Node, Simulator Studio v2 and Local-First Explorer

`@stax/node` combines `@tevm/effect` (`BaseCommon`) and `voltaire-effect` (`Address`) behind `StaxNode` with three operating modes (`trusted_local`, `trusted_fork`, `light_client`).

`routeNodeRead(request, state)` enforces fork isolation as a pure function (proved in `formal/StaxFormal/NodeRouter.lean`):
- `address_history` always routes to `minimal_indexer`, never raw block scans.
- In `trusted_fork` mode, `mutable_account` reads and `block_by_number` above `forkBlockNumber` never leak to `upstream_rpc`.
- `EpochStateCache` keeps finalized `immutable_bytecode` across `advanceEpoch()` calls while wiping mutable balances and nonces atomically.

For pre-sign inspection and debugging, `@stax/node` and `@stax/services` power **Transaction Simulator Studio v2** (`apps/host/src/simulator-view.ts`):
- **`trace-simulator.ts` (`buildFullSimulationTrace`):** Produces `FullSimulationTrace` payloads with net asset flows (`TraceTokenChange`), nested EVM call frames (`TraceCallFrame`), storage slot diffs (`TraceStorageSlotDiff`), decoded logs (`TraceDecodedLog`), suggested fixes, and what-if state/bytecode overrides (`SimulationOverrides`).
- **`abi-inspector.ts`:** Auto-decodes and encodes Solidity calldata (`computeSelector`, `computeEventTopic`, `deriveMappingSlot`) and extracts function selectors and events directly from bytecode via Voltaire WhatsABI.
- **`token-registry.ts` (`@stax/services`):** Resolves Base token metadata (`listIndexedTokens`, `resolveIndexedToken`, `resolveIndexedContract`) with explicit token-list provenance.
- **Host Simulator Studio v2 (`apps/host`):** Renders a result-first 2-pane Studio featuring an icicle gas flamebar (largest-remainder 100% rounding), EVM call waterfall with inline frame inspector, storage slot diffs, run-to-run diff ghosts, keyboard shortcuts, and one-click `cast call` reproduction.

`ExplorerService` exposes a 4-tier local-first read cascade:
- `l1_memory_lru`: In-memory hot cache for finalized blocks and headers.
- `l2_local_fork`: Active local ZEVM fork state.
- `l3_minimal_indexer`: Address transaction activity and rolling-window tip index.
- `l4_upstream_rpc`: Final fallback hydrated back into `l1_memory_lru` on read.

## 4. VFS and OPFS/SQLite Sync Fencing

`VfsService` (`makeCowVfs`) provides Copy-on-Write filesystem overlays with `snapshot()`, `revert(snapshotId)`, and `forkOverlay()`, rejecting path traversal (`..` or null bytes) with `VfsError`.

`SyncService` drives local-first projections through a single pure reducer `applyFencedEvent(state, event, projector)` guarded by `(cursor, generation)` fencing tokens:
- Any event with `event.generation < state.generation` fails with `SyncFencingError`.
- Within the current generation, `event.cursor` must equal `state.cursor + 1`.
- Advancing `generation` requires strictly monotonic cursor progress so chain reorgs or journal rewinds trigger explicit reconciliation instead of silent drift.

On `stack.tevm.sh`, the `SyncRoom` Durable Object (`infra/src/worker.ts`) runs this exact `SyncService` and returns HTTP 409 on stale or out-of-order frames.

## 5. v1.1 State Channel Seams (`JournalStore` and `SettlementAdapter`)

Multi-party state channels launch in v1.1 using clean-room Voltaire cryptography (never `go-nitro`). To guarantee zero rewrite between v1 and v1.1, `@stax/services` ships two ready seams today:

1. **`JournalStore` (`packages/services/src/channel.ts`):** Appends signed `JournalEntry` records (`{ openingHash, seq, prevHead, actor, payload, stateHash, signature }`), chaining each `headHash` via `hashJournalEntry` into the next entry's `prevHead`. `verifyChain()` replays the full hash chain offline and fails with `JournalIntegrityError` on any gap, mismatch, or tampered record.
2. **`SettlementAdapter`:** Accepts a discriminated `SettlementPlan` union:
   - `DirectTx` (**active in v1**): Submits transactions directly on Base via `WalletService` and `StaxNode`.
   - `ChannelEscrow` (**v1.1 slot**): Closes a co-signed hash-chained `JournalStore` against an on-chain escrow contract.
   - `ChannelZk` (**v1.1 slot**): Settles a channel head with ZK proof bytes and public input hash.

```ts
import { Effect } from "effect"
import {
  JournalStore,
  JournalStoreMemory,
  SettlementAdapter,
  SettlementAdapterReference
} from "@stax/services"

const openingHash = "0x" + "11".repeat(32)

const settleJournal = Effect.gen(function* () {
  const journal = yield* JournalStore
  const settlement = yield* SettlementAdapter

  const first = yield* journal.append({
    openingHash,
    seq: 0,
    prevHead: openingHash,
    actor: "0x1111111111111111111111111111111111111111",
    payload: { move: "bid", amount: "100" },
    stateHash: "0x" + "22".repeat(32),
    signature: "0x" + "ab".repeat(65)
  })

  yield* journal.verifyChain()
  return yield* settlement.settle({
    _tag: "DirectTx",
    chainId: 8453,
    to: "0x3333333333333333333333333333333333333333",
    calldata: "0x",
    valueWei: 0n
  })
}).pipe(
  Effect.provide(JournalStoreMemory(openingHash)),
  Effect.provide(SettlementAdapterReference)
)
```

## Related Guides

- [Quickstart](./quickstart.md)
- [Trustless Apps & Hard-Fail SRI](./trustless-apps.md)
- [Code-Mode MCP Protocol](./code-mode-mcp.md)
- [Effect Services Architecture Wiki](../wiki/Effect-Services.md)
