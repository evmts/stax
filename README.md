# Stax

[![CI](https://github.com/evmts/stax/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/stax/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Opinionated full-stack local-first Ethereum framework built with Smithers, stock VibeLang, Effect 4, `@effect/ui`, `@tevm/effect`, `voltaire-effect`, `alchemy-effect`, Electrobun, Foundry, Lean 4, and Uphill.

- **Repository:** [evmts/stax](https://github.com/evmts/stax) (`git+https://github.com/evmts/stax.git`)
- **Hosted Shell:** [stack.tevm.sh](https://stack.tevm.sh)
- **Smithers Cloud Factory:** [smithers.sh/evmts/stax](https://smithers.sh/evmts/stax)

## Architecture

- **`contracts/`** — Base on-chain immutable app registry (`AppEntrypoint.sol`) and 3-bucket multi-asset (Base USDC + ETH) prepaid usage escrow (`StaxBillingVault.sol`) with bounded reservations, monotonic cumulative settlement, permissionless post-expiry reclaim, and Foundry unit + fuzz suites.
- **`packages/core/`** (`@stax/core`) — Effect 4 domain ontologies, schemas (`stax.json` manifest, `AppId`, `IntegrityHash`, `Capability`, `ServiceDescriptor`, `FlowTrigger`, `NodeMode`, `BillingStanding`), and typed `StaxError` union.
- **`packages/services/`** (`@stax/services`) — Generalized EIP-6963 `ServiceRegistry`, Effect service ports (`WalletService`, `ExplorerService`, `VfsService`, `SyncService`), and v1.1 state-channel seams (`JournalStore`, `SettlementAdapter`).
- **`packages/integrity/`** (`@stax/integrity`) — Hard-fail SRI digest verifier (`sha384` / `sha256`), `stax.json` sealing, and Vite `closeBundle` integrity plugin (`staxIntegrityVitePlugin`).
- **`packages/node/`** (`@stax/node`) — Unified Tevm + Voltaire local-first node service with fork-isolated read routing and pre-sign transaction simulation receipts.
- **`packages/mcp/`** (`@stax/mcp`) — Code-Mode MCP server exposing a single bounded `run` tool over JSON-RPC 2.0 (stdio and HTTP) with `personOnly` hard refusal for agent triggers.
- **`apps/host/`** (`@stax/host`) — Pure-DI chat-first host shell in `@effect/ui` with Normal Mode (Trustless Wallet Browser) and Creator Mode (Chat timeline, zero-remount frames, Code-Mode MCP sheet) styled in the Paper theme.
- **`apps/desktop/`** (`@stax/desktop`) — Electrobun native host wrapper with loopback-only server, single-instance token auth, OS Keychain wallet isolation, and `stax://` custom scheme integrity verifier.
- **`infra/`** (`@stax/infra`) — Alchemy-Effect IaC for `stack.tevm.sh` (`StaxEdge` Worker, `SyncRoom` Durable Object, `AppArtifacts` R2 bucket) with private `DeploymentConfig` Effect service isolation.
- **`formal/`** — Lean 4 formal proofs (`Integrity`, `Capabilities`, `BillingVault`) verified with zero `sorry`s.

## Quick Start

```bash
pnpm install
bun run typecheck
bun run test
bun run test:contracts
bun run test:formal
bun run check:graph
bun run check:uphill
```

## Knowledge Vault & Operations

- Engineering operating conventions: [AGENTS.md](./AGENTS.md)
- Product knowledge vault: `wiki/` (maintained as an Obsidian-compatible dual-vault surface)
- Smithers Cloud factory manifest: [.smithers/FACTORY.ts](./.smithers/FACTORY.ts)
- Uphill backpressure metrics: [.agents/uphill/uphill.yaml](./.agents/uphill/uphill.yaml)
