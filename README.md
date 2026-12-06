# Stax

[![CI](https://github.com/evmts/stax/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/stax/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Local-first, agentic full-stack Ethereum framework, Transaction Simulator Studio, and trustless wallet browser built on the Tevm Ethereum stack with stock VibeLang, Effect 4, `@effect/ui`, `@tevm/effect`, `voltaire-effect`, `alchemy-effect`, Electrobun, Foundry, Lean 4, and Uphill.

- **Repository:** [evmts/stax](https://github.com/evmts/stax) (`git+https://github.com/evmts/stax.git`)
- **Hosted Shell (Planned):** `stack.tevm.sh` (deployment and DNS cutover pending; see GitHub issues)

## Tevm Ethereum Stack

Stax sits at the **application and framework layer of the Tevm Ethereum stack**:

| Layer | Project | Role |
| --- | --- | --- |
| **Primitives & Crypto** | **[Voltaire](https://voltaire.tevm.sh)** (`@tevm/voltaire`, `voltaire-effect`) | Canonical address/ABI primitives, ABI codec, and WhatsABI bytecode selector extraction in `@stax/node`. |
| **EVM Engines** | **[Guillotine](https://guillotine.tevm.sh)** & **[guillotine-mini](https://mini.tevm.sh)** | High-performance Zig EVM execution engines underlying Tevm and ZEVM. |
| **Native Zig Node** | **[ZEVM](https://zevm.sh)** | Local fork simulation backend producing `SimulationReceipt` attestations enforced before signing. |
| **TS Execution & RPC** | **[Tevm](https://tevm.sh)** (`@tevm/effect`) | Unified local-first Ethereum node, Base chain config (`BaseCommon`), and fork-isolated read routing in `@stax/node`. |
| **Framework & Wallet Browser** | **Stax** ([`stack.tevm.sh`](https://stack.tevm.sh)) | Hard-fail SRI trustless app runtime, Transaction Simulator Studio v2, Code-Mode MCP + 2-way agent bridge, Base `AppEntrypoint` & `StaxBillingVault`, and Web/Electrobun host. |
| **Companion App** | **[Tevm Games](https://games.tevm.sh)** | Local-first browser & macOS Base arcade with Zig/WASM games, raylib boards, and verifiable Base state channels. |

## Architecture

- **`contracts/`** — Base on-chain immutable app registry (`AppEntrypoint.sol`) and 3-bucket multi-asset (Base USDC + ETH) prepaid usage escrow (`StaxBillingVault.sol`) with bounded reservations, monotonic cumulative settlement, permissionless post-expiry reclaim, and Foundry unit + fuzz + invariant suites.
- **`packages/core/`** (`@stax/core`) — Effect 4 domain ontologies, schemas (`stax.json` manifest, `AppId`, `IntegrityHash`, `Capability`, `ServiceDescriptor`, `FlowTrigger`, `NodeMode`, `BillingStanding`), and typed `StaxError` union.
- **`packages/services/`** (`@stax/services`) — Generalized EIP-6963 `ServiceRegistry`, Effect service ports (`WalletService`, `ExplorerService`, `VfsService`, `SyncService`), Base token list provenance (`token-registry.ts`), and v1.1 state-channel seams (`JournalStore`, `SettlementAdapter`).
- **`packages/integrity/`** (`@stax/integrity`) — Hard-fail SRI digest verifier (`sha384` / `sha256` / `sha512`), `stax.json` sealing, and Vite `closeBundle` integrity plugin (`staxIntegrityVitePlugin`).
- **`packages/node/`** (`@stax/node`) — Unified Tevm + Voltaire local-first node service with fork-isolated read routing, pre-sign simulation receipts, full EVM trace simulator (`trace-simulator.ts`), and ABI codec + Voltaire WhatsABI bytecode inspector (`abi-inspector.ts`).
- **`packages/mcp/`** (`@stax/mcp`) — Code-Mode MCP server exposing a single bounded `run` tool over JSON-RPC 2.0 (stdio and HTTP) with 18 built-in flows (wiki, node, integrity, ABI/WhatsABI, 2-way `chat/*` bridge) and `personOnly` hard refusal for agent triggers.
- **`apps/host/`** (`@stax/host`) — Pure-DI chat-first host shell in `@effect/ui` styled in the Stax Ledger / Paper theme: Normal Mode (Trustless Wallet Browser), Creator Mode (2-way agent chat timeline, zero-remount frames, Code-Mode MCP sheet), and **Transaction Simulator Studio v2** (result-first 2-pane Studio with asset flow, icicle gas flamebar, EVM call waterfall, inline frame inspector, storage slot diffs, what-if state/bytecode overrides, run diffs, one-click `cast call` repro, keyboard shortcuts, and lazy code-splitting).
- **`apps/site/`** (`@stax/site`) — Archival Instrument Folio marketing site with live Chromium AVIF/WebM specimens, 2x contact sheet, and interactive WebCrypto SHA-384 Tamper Lab.
- **`apps/desktop/`** (`@stax/desktop`) — Electrobun native host wrapper with loopback-only server, single-instance token auth, OS Keychain wallet isolation, and `stax://` custom scheme integrity verifier.
- **`infra/`** (`@stax/infra`) — Alchemy-Effect IaC for `stack.tevm.sh` (`StaxEdge` Worker, `SyncRoom` Durable Object, `AppArtifacts` R2 bucket) with private `DeploymentConfig` Effect service isolation.
- **`formal/`** — Lean 4 formal proofs (`Integrity`, `Capabilities`, `BillingVault`, `NodeRouter`, `SyncJournal`, `McpAuth` — 115 theorems with zero `sorry`s) plus the native `stax-oracle` differential oracle (`scripts/diff-oracle.test.ts`).

## Quick Start

```bash
pnpm install
bun run typecheck
bun run test
bun run test:contracts
bun run test:formal
bun test scripts/diff-oracle.test.ts
bun run build:host
bun run build:site
bun run dev:host              # Serve sealed host + Simulator Studio v2 + local SSE/MCP bridge on 127.0.0.1:4177
bun run bench                 # Package latency/throughput/footprint benchmarks
bun run bench:frontend        # Chromium frontend performance benchmarks
bun run check:graph
bun run check:uphill
```

## Documentation

- [Quickstart Guide](./docs/quickstart.md)
- [Trustless Apps & Hard-Fail SRI](./docs/trustless-apps.md)
- [Effect Services, EIP-6963 & v1.1 Channels](./docs/effect-services.md)
- [Code-Mode MCP Protocol](./docs/code-mode-mcp.md)
- [Formal Verification & Uphill Quality](./docs/formal-verification.md)
- [Base Prepaid Billing Vault](./docs/billing-vault.md)
- Agent reference bundles: [docs/llms.txt](./docs/llms.txt) and [docs/llms-full.txt](./docs/llms-full.txt)

## Contributor, CI & Factory Operations

- Engineering operating conventions: [AGENTS.md](./AGENTS.md)
- Product knowledge vault: `wiki/` (read-only Obsidian-compatible dual-vault surface)
- [Smithers](https://smithers.sh) Cloud factory & build graph: [`.smithers/FACTORY.ts`](./.smithers/FACTORY.ts), [`WORKSPACE.ts`](./WORKSPACE.ts), [`PACKAGE.ts`](./PACKAGE.ts), and [smithers.sh/evmts/stax](https://smithers.sh/evmts/stax)
- Uphill backpressure metrics: [`.agents/uphill/uphill.yaml`](./.agents/uphill/uphill.yaml)
