---
lifecycle: evergreen
owner: Product Manager
depends_on:
  - packages/core/src/index.ts
  - packages/services/src/index.ts
  - packages/integrity/src/index.ts
  - packages/node/src/index.ts
  - packages/mcp/src/index.ts
  - contracts/src/AppEntrypoint.sol
  - contracts/src/StaxBillingVault.sol
verified: 2026-12-05
---

# Stax MVP Product Requirements Document (PRD)

> **North Star:** Super dank high-craft features, dogfooded end-to-end, practiced with minimalism. More is not better. An ambitious MVP is six extraordinary pillars done to perfection, defended by a ruthless Cut List.

## 1. Product Thesis

**Stax** is an opinionated, local-first, agentic full-stack framework for Ethereum and the spiritual successor to the Mist browser.

Every application built with Stax:
1. **Runs local-first against your own Tevm/ZEVM node** (Light Client, Local, or Fork) with browser/desktop VFS and OPFS SQLite sync.
2. **Ships trustlessly on Base** via `AppEntrypoint.sol` + Vite Subresource Integrity (SHA-384/SHA-256). Every HTML, JS, CSS, and WASM byte verifies locally against an on-chain hash before execution, with zero click-through bypass.
3. **Speaks two native transports from one Effect core:** a calm `@effect/ui` human interface and a QuickJS **Code-Mode MCP** server (`run` tool: `await ctx.call(...)`).
4. **Composes platform services as swappable Effect Services** discovered through generalized EIP-6963 (`WalletService`, `ExplorerService`, `NodeService`, `VfsService`, `SyncService`), cleanly separating key-holding services from UI apps.
5. **Treats rigorous verification as default boilerplate:** unit tests, `@smthrs/fuzz` + `fast-check` property tests, Foundry fuzzing, Lean 4 zero-`sorry` state-machine proofs, benchmarks, and Uphill Lighthouse backpressure.

## 2. Two User Journeys, One Calm Host Shell

Stax ships as one pure-DI host app running locally in **Electrobun** (trustless, free forever) and hosted at **`stack.tevm.sh`** via **Alchemy-Effect** on Cloudflare (trusted convenience, paid prepaid on Base):

```mermaid
flowchart TD
  Host["Stax Host Shell (@effect/ui · Paper Theme)\nOne Chat Column + Maximizable Views"]
  Host --> Normal["Normal Mode (Default)\nTrustless Wallet Browser (Mist Successor)"]
  Host --> Creator["Creator Mode\nGreenfield App Factory (BYOA via MCP)"]
  Normal --> AppRun["stax:// Base App Runner\nSRI Verified · Hard-Fail Block"]
  Normal --> Wallet["Wallet Service (Isolated Keys)\n+ Mandatory Local ZEVM Simulation"]
  Normal --> Explorer["Local-First Explorer & Indexer Node\n4-Tier FastLRU + Fork Overlay"]
  Creator --> MCP["Code-Mode MCP (stack.tevm.sh/mcp or local)\nWiki + Mythical History + Sandboxes + DAG"]
  Creator --> Build["Bazel-Like Smithers CI (@smthrs/targets)\nFuzz + Lean 4 + Uphill Backpressure"]
  Creator --> Ship["One-Command Base Publish\nVite SRI Seal -> AppEntrypoint.sol"]
```

### Journey A: End User in Normal Mode (Default)
1. Opens Stax Desktop (Electrobun) or `stack.tevm.sh`.
2. Types `stax://uniswap.base.eth@1.4.0` (or selects a verified Base app card).
3. Stax reads `AppEntrypoint.sol` on Base via the user's ZEVM Light Client / Node, fetches bytes from the fastest mirror in `sources[]` (HTTPS CDN, IPFS, or local cache), checks `stax.json` self-claim and closed `resources` map, verifies SHA-384/SHA-256 byte-for-byte, and prompts once for declared capabilities (`wallet`, `storage`, `fetch`).
4. Any 1-bit mismatch or unlisted path triggers a full **Hard-Fail Integrity Block** (`INTEGRITY_MISMATCH`, `MANIFEST_INVALID`, `RESOLUTION_FAILED`) with zero "Proceed anyway" button.
5. When the app requests a signature, the isolated **Wallet Service** runs a mandatory local ZEVM fork simulation showing exact asset deltas before presenting the host-owned approval sheet (never agent-clickable).
6. User can inspect any tx/block inline via the swappable **Explorer Service** and click **Replay locally** in WASM ZEVM, or swap out the default Wallet or Explorer service with any EIP-6963-announced Effect Service.

### Journey B: Builder in Creator Mode (Bring Your Own Agent)
1. Switches to Creator Mode or copies the single MCP snippet (`https://stack.tevm.sh/mcp` or `bun --cwd /path/to/stax packages/mcp/src/stdio.ts`) into Claude Code, Codex, or Antigravity.
2. Agent executes Code-Mode `run` cells (`await ctx.call(...)`) against the project's **code-synced Obsidian wiki**, **`jj` Mythical History** linear stack, isolated **sandboxes**, and **Greenfield Workflow**.
3. Greenfield scaffolds a stock VibeLang (`0.0.15`) + Effect `4.1.6` + `@effect/ui` + `@tevm/effect` + `voltaire-effect` + Foundry + Alchemy-Effect + Lean 4 + Uphill app in seconds using Bazel-like cached `@smthrs/targets` (`WORKSPACE.ts` / `PACKAGE.ts`).
4. In Creator Mode's chat shell, the builder views live cards (Build DAG, Mythical History diffs, Uphill score, Live Preview) and clicks **Maximize** (user-only) to inspect full-screen without remounting, then hits `Escape` to drop back into chat.
5. Builder approves the `personOnly` `app/publish` gate: `@stax/integrity-vite` seals every asset hash into `stax.json`, pins mirrors, and registers the immutable version in `AppEntrypoint.sol` on Base.

## 3. The Six MVP Pillars (What Must Be Super Dank)

| Pillar | Concrete MVP Acceptance Criteria (Machine-Verifiable) |
| --- | --- |
| **1. Trustless Base App Delivery (`AppEntrypoint` + Vite SRI + `stax://`)** | `AppEntrypoint.sol` deployed/tested on Base with Foundry fuzz tests proving version immutability; `@stax/integrity-vite` seals `index.html` + `stax.json` with SHA-384/SHA-256; randomized 1-bit tamper fuzzer + Lean `Integrity.lean` (`0 sorry`) prove hard-fail on any altered byte or unlisted path; explicit version pinning and explicit upgrade consent. |
| **2. Pure-DI Chat-First Host Shell (Electrobun + Web)** | One `@effect/ui` + Paper-theme shell running identically on Web (`stack.tevm.sh`) and Electrobun (`apps/desktop`) with zero `window.__electrobun` branching; Normal Mode + Creator Mode; smooth same-component Maximize/Minimize; `/` command palette with recommended next step first; 300ms toast law (zero spinners under 300ms). |
| **3. Generalized EIP-6963 Effect Services & Isolated Wallet** | `ServiceRegistry` announces/swaps `WalletService`, `ExplorerService`, `NodeService`, `VfsService`, and `SyncService` by RDNS with capability intersection; Wallet Service isolates keys outside WebViews and blocks signing without a fresh local ZEVM `SimulationReceipt`; Wallet App is a distinct high-permission app, not the key custodian. |
| **4. Unified Local-First Tevm Node, Sync & Indexer-as-Node** | `@stax/node` unifies `@tevm/effect` + `voltaire-effect` for **Trusted Local/Fork** and **Trustless Light Client** modes; `routeNodeRead` prevents live state leaking into active forks; local OPFS SQLite + single pure projector + `(cursor, generation)` fenced sync + `sfs_core.wasm` VFS seam; 4-tier Explorer/Indexer pattern. |
| **5. Code-Mode MCP, Greenfield Workflow & Verification Backbone** | Single `run` tool over QuickJS/sandboxed `ctx.call(...)` exposing wiki, `jj` Mythical History, Bazel-like `@smthrs/targets` builds, sandboxes, and `.smithers/` workflows; Lean `Capabilities.lean` (`0 sorry`) proves `personOnly` flows are mathematically unreachable by agent triggers; `@smthrs/fuzz` + Foundry + Uphill wired by default. |
| **6. Hosted `stack.tevm.sh` & Base On-Chain Prepaid Billing** | Alchemy-Effect (`@alchemy.run/cloudflare`) IaC with private Effect `DeploymentConfig` Layer; `StaxBillingVault.sol` on Base with Foundry fuzz + Lean `BillingVault.lean` (`0 sorry`) proving zero overdraft, idempotent receipt settlement, and pull-safe user withdrawal; standing tiers (`New` / `Paid` / `Enterprise`), zero subscriptions, zero data hostage at $0. |

## 4. Ruthless MVP Cut List (Explicitly Deferred to Keep MVP Super Dank)

Cutting these is a feature, not an omission. Every item below has a clean architectural seam reserved in MVP:

| Cut Item | Why Cut From MVP | Seam Reserved in MVP |
| --- | --- | --- |
| **State Channels** | Subtle cryptographic dispute/exit/ZK settlement deserves its own focused v1.1 design sprint (per Will). | `@stax/services` ships `JournalStore` (EIP-712 hash-chained move log), pluggable `SettlementAdapter` (`DirectTx` v1, `ChannelEscrow`/`ChannelZk` v1.1), and 1-DO-per-session routing proven in `~/tevm-games`. |
| **Custom Stax VibeLang DSL Syntax** | Designing compiler syntax before shipping real Stax apps locks in wrong abstractions. | Stock VibeLang `0.0.15` (`schema`, `schema data`, `schema error`, `service`, `match`, `|>`) + Effect 4 + Smithers + Tevm APIs; future syntax follows `vibe-a-lang.md` (contextual declarations only, never alien expression syntax). |
| **ZEVM Full-Node Public Mainnet P2P Sync** | ZEVM `snap/1` live import is not yet validated on public mainnet. | MVP ships Trusted Local/Fork Mode and Trustless Light Mode cleanly; `NodeMode` ADT already includes `full_node` slot when ZEVM P2P hardens. |
| **Arbitrary Third-Party Plugin Store & Unreviewed Marketplace** | Premature marketplace invites supply-chain abuse before core service contracts settle. | Generalized EIP-6963 `ServiceRegistry` lets power users swap any service via manifest/config as code right away; curated directory follows post-MVP. |
| **Analytics Dashboards, Telemetry Centers & Proxy Scoreboards** | Violates Smithers Design Law ("evidence lives on the work, no Goodharting"). | Evidence and verification status live inline on each build/app/tx card and Uphill report. |
| **Subscription Billing Tiers (Free/Pro/Max) & Fiat Checkout** | Will explicitly abolished subscriptions in favor of pure prepaid usage billing, and Stax charges on-chain. | Pure Base `StaxBillingVault.sol` prepaid escrow with standing limits (`New` / `Paid` / `Enterprise`). |
| **Mobile Native Apps (iOS/Android)** | Web PWA + Electrobun Desktop cover 100% of MVP builders and early wallet-browser users cleanly. | Responsive 390px mobile web works out of the box; native Swift/Kotlin shells come after Electrobun stabilizes. |

## 5. Solving Runtime Dynamic Data in Immutable SRI Apps (MVP Contract)

An immutable SRI-pinned HTML app still needs live chain data, user state, and optional external feeds without breaking integrity:
1. **Default-deny network (`capabilities.fetch.allowOrigins: []`):** Apps make zero arbitrary HTTP requests by default.
2. **Host-injected Effect Service Bridge:** Live blockchain reads, local fork simulations, explorer queries, and indexed event streams flow through the host's injected EIP-6963 Effect services (backed by the user's ZEVM Light Client / Local Node and local-first Indexer), never hardcoded centralized REST APIs.
3. **Host-managed Local-First Storage (`VfsService` + OPFS SQLite):** Each app receives an isolated, quota-bounded local SQLite/VFS namespace synced via `(cursor, generation)`-fenced streams or per-app Cloudflare DOs.
4. **Explicitly Declared Egress Allowlist:** Off-chain data endpoints (e.g., off-chain metadata) must be explicitly declared in `stax.json`'s `capabilities.fetch.allowOrigins`, hashed into the immutable manifest, approved once by the user, and treated strictly as **untrusted data** (validated through Effect `Schema`, never evaluated as code — strict CSP forbids `eval` and external scripts).

## 6. Success Metrics (90-Day MVP Scorecard)

- **Builder Time-to-First-Verified-App:** Under 15 minutes from connecting Claude Code / Codex / Antigravity to `stack.tevm.sh/mcp` to opening a live, SRI-verified Base app in Stax Desktop.
- **Verification Integrity:** 100% of scaffolded greenfield apps pass unit, fuzz, Lean `0 sorry`, and SRI tamper tests out of the box.
- **Commercial Validation (First Revenue):** >= 10 external developers make paid Base `StaxBillingVault` deposits and >= 5 repeat top-ups within 90 days of public launch.
- **Design Partner Retention:** >= 3 design partners shipping real Base apps on Stax and running Stax Desktop daily.
