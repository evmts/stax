---
lifecycle: evergreen
owner: Services & Sync Owner
depends_on:
  - packages/services/src/index.ts
  - packages/core/src/index.ts
verified: 2026-12-05
---

# Effect Services, EIP-6963 Discovery & v1.1 State Channel Seams

Stax treats every app and system primitive as a swappable **Effect Service** connected through Ethereum's wallet-announcement pattern (EIP-6963) generalized to arbitrary RDNS services.

## 1. Generalized EIP-6963 Service Discovery

Inspired by `voltaire`'s immutable EIP-6963 specification:
- Every service announces an immutable `ServiceDescriptor` (`uuid`, `rdns`, `name`, `icon` data URI rendered strictly via `<img>`, `kind`, `version`, `capabilities`) + a typed Effect service proxy.
- `ServiceRegistry.announce(descriptor, impl)` returns a deterministic `unsubscribe()` cleanup.
- `ServiceRegistry.subscribe(kind, listener)` notifies the host shell when users install, swap, or revoke services.
- **Configuration as Code:** Default Stax services ship pre-wired, and users override any service cleanly in `.stax/services.ts` or via host settings (backed by the same config file).

## 2. Core System Services

| Service | RDNS Default | Responsibility | Trust & Permission Boundary |
| --- | --- | --- | --- |
| **`WalletService`** | `sh.tevm.stax.wallet` | Holds encrypted keys in OS Keychain / isolated Bun subprocess. Signs transactions, EIP-712 typed data, and EIP-7702 authorizations. | **Keys NEVER cross into any WebView or app sandbox.** Blocks signing unless accompanied by a fresh local ZEVM `SimulationReceipt` from `NodeService`. |
| **`WalletApp`** | `sh.tevm.stax.wallet-app` | A normal Stax UI app for managing accounts, reviewing assets, and approving high-permission actions. | Separate from `WalletService`. Granted explicit high permissions by the user; can be swapped for any third-party wallet UI without migrating keys. |
| **`ExplorerService`** | `sh.tevm.stax.explorer` | Local-first 4-tier block/tx/address/log explorer and local WASM tx replay. | Read-only by default; triggers inline cards and notifications via host bus. |
| **`NodeService`** | `sh.tevm.stax.node` | Unified `@tevm/effect` + `voltaire-effect` node (`LightClient`, `TrustedLocal`, `TrustedFork`). | Enforces fork isolation (`routeNodeRead`: live upstream never leaks into active forks). |
| **`VfsService`** | `sh.tevm.stax.vfs` | Platform-agnostic virtual filesystem (browser OPFS + `sfs_core.wasm` `SFS1` CoW overlay; native FS in Electrobun). | Strictly namespaced per `(appId, capabilityQuota)`. |
| **`SyncService`** | `sh.tevm.stax.sync` | Local-first OPFS SQLite + single pure Event -> Projection reducer + `(cursor, generation)` fencing + pluggable remote sync (ElectricSQL shapes or Cloudflare DO SQLite). | Separates local intent receipt from remote acceptance and local applied cursor; enforces single-writer multi-tab lease. |
| **`NotificationService`** | `sh.tevm.stax.notify` | Calm corner toast stack obeying the 300ms debounce law and persistent findable notification log. | Rate-limited; services cannot force full-screen popups. |

## 3. Clean v1.1 State Channel Seams (Built Into v1, Activated in v1.1)

Per product scope, full multi-party state channels launch in **v1.1** (never using `go-nitro`; clean-room Voltaire implementation modeled on `~/tevm-games`). To guarantee zero v1-to-v1.1 rewrite, `@stax/services` defines two clean seams today:

1. **`JournalStore` (Event-Sourced Hash-Chained Action Log):**
   - Stores signed state transitions `{ openingHash, seq, prevHead, actor, payload, stateHash, signature }` in local SQLite/OPFS where `head = keccak256(EIP712(entry))` chains into `prevHead`.
   - Offline replay verifies every signature and state transition deterministically.
2. **`SettlementAdapter` (Pluggable Finality Backend):**
   - Tagged union of settlement strategies:
     - `DirectTx` (**active in v1**): submits actions directly via `WalletService` + `NodeService` to Base.
     - `ChannelEscrow` / `ChannelZk` (**v1.1 slot**): settles hash-chained `JournalStore` claims against an on-chain escrow/verifier contract (supporting both trusted hub and SP1 Groth16 proof modes) over 1-DO-per-session Cloudflare Durable Object relays.
