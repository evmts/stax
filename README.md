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
| **Native Zig Node** | **[ZEVM](https://zevm.sh)** | EVM interpreter, compiled to WebAssembly, that executes every simulation and produces the `SimulationReceipt` attestations enforced before signing. |
| **TS Execution & RPC** | **[Tevm](https://tevm.sh)** (`@tevm/effect`) | Unified local-first Ethereum node, Base chain config (`BaseCommon`), and fork-isolated read routing in `@stax/node`. |
| **Framework & Wallet Browser** | **Stax** ([`stack.tevm.sh`](https://stack.tevm.sh)) | Hard-fail SRI trustless app runtime, Transaction Simulator Studio v2, Code-Mode MCP + 2-way agent bridge, Base `AppEntrypoint` & `StaxBillingVault`, and Web/Electrobun host. |
| **Companion App** | **[Tevm Games](https://games.tevm.sh)** | Local-first browser & macOS Base arcade with Zig/WASM games, raylib boards, and verifiable Base state channels. |

## Architecture

- **`contracts/`** — Base on-chain immutable app registry (`AppEntrypoint.sol`) and 3-bucket multi-asset (Base USDC + ETH) prepaid usage escrow (`StaxBillingVault.sol`) with bounded reservations, monotonic cumulative settlement, permissionless post-expiry reclaim, and Foundry unit + fuzz + invariant suites.
- **`packages/core/`** (`@stax/core`) — Effect 4 domain ontologies, schemas (`stax.json` manifest, `AppId`, `IntegrityHash`, `Capability`, `ServiceDescriptor`, `FlowTrigger`, `NodeMode`, `BillingStanding`), and typed `StaxError` union.
- **`packages/services/`** (`@stax/services`) — Generalized EIP-6963 `ServiceRegistry`, Effect service ports (`WalletService`, `ExplorerService`, `VfsService`, `SyncService`), Base token list provenance (`token-registry.ts`), and v1.1 state-channel seams (`JournalStore`, `SettlementAdapter`).
- **`packages/integrity/`** (`@stax/integrity`) — Hard-fail SRI digest verifier (`sha384` / `sha256` / `sha512`), `stax.json` sealing, and Vite `closeBundle` integrity plugin (`staxIntegrityVitePlugin`).
- **`packages/node/`** (`@stax/node`) — Unified Tevm + Voltaire local-first node service. A real `ExecutionEngine` (ZEVM WebAssembly, `execution-engine.ts`) executes every simulation against a local development chain of compiled contracts (`dev-chain.ts`) or an upstream block pinned by hash (`world-state.ts`). Also fork-isolated read routing, pre-sign simulation receipts with trust tiers, the trace decoder (`trace-simulator.ts`), and ABI codec + Voltaire WhatsABI bytecode inspector (`abi-inspector.ts`).
- **`packages/mcp/`** (`@stax/mcp`) — Code-Mode MCP server exposing a single bounded `run` tool over JSON-RPC 2.0 (stdio and HTTP) with 18 built-in flows (wiki, node, integrity, ABI/WhatsABI, 2-way `chat/*` bridge) and `personOnly` hard refusal for agent triggers.
- **`apps/host/`** (`@stax/host`) — Pure-DI chat-first host shell in `@effect/ui` styled in the Stax Ledger / Paper theme: Normal Mode (Trustless Wallet Browser), Creator Mode (2-way agent chat timeline, zero-remount frames, Code-Mode MCP sheet), and **Transaction Simulator Studio v2** (result-first 2-pane Studio with asset flow, icicle gas flamebar, EVM call waterfall, inline frame inspector, storage slot diffs, what-if state/bytecode overrides, run diffs, one-click `cast call` repro, keyboard shortcuts, and lazy code-splitting).
- **`apps/site/`** (`@stax/site`) — Archival Instrument Folio marketing site with live Chromium AVIF/WebM specimens, 2x contact sheet, and interactive WebCrypto SHA-384 Tamper Lab.
- **`apps/desktop/`** (`@stax/desktop`) — Electrobun native host wrapper with loopback-only server, single-instance token auth, OS Keychain wallet isolation, and `stax://` custom scheme integrity verifier.
- **`infra/`** (`@stax/infra`) — Alchemy-Effect IaC for `stack.tevm.sh` (`StaxEdge` Worker, `SyncRoom` Durable Object, `AppArtifacts` R2 bucket) with private `DeploymentConfig` Effect service isolation.
- **`formal/`** — Lean 4 formal proofs (`Integrity`, `Capabilities`, `BillingVault`, `NodeRouter`, `SyncJournal`, `McpAuth`, `Wallet`, `ReservationBacking`, `PracticeMath`, `NonVacuity` — 241 theorems with zero `sorry`s, axiom-audited by `formal/AuditAxioms.lean`) plus the native `stax-oracle` differential oracle (`scripts/diff-oracle.test.ts`, `fuzz/lean-oracle.fuzz.test.ts`).
- **`verify/smt/`** — Fail-closed Z3 SMT-LIB2 suite. Every theorem models production functions whose exact source text is hash-pinned in `model_pins.json`, so source drift fails CI until the model is reviewed.
- **`fuzz/`** — Seeded model-based and adversarial fuzzers for the wallet, MCP auth, capabilities and broker grants, sync journal, simulator and untrusted-input parsers.
- **[`SAFETY.md`](./SAFETY.md)** — Zero-drift audit of every security boundary operation, enforced by `scripts/check-safety-audit.py`.

## Quick Start

```bash
pnpm install
bun run typecheck
bun run test
bun run test:contracts
bun run test:formal            # Lean build, zero sorry, axiom audit
bun run test:oracle            # Lean <-> TypeScript differential oracle
bun run test:smt               # Z3 theorems, vacuity checks, source pins
bun run check:safety           # SAFETY.md zero-drift audit
bun run fuzz                   # Seeded fuzzers (STAX_FUZZ_SEED, STAX_FUZZ_SCALE)
bun run bench:parity           # Warm/cold benchmark with zero-tolerance parity gate
bun run build:host
bun run build:site
bun run dev:host              # Serve sealed host + Simulator Studio v2 + local SSE/MCP bridge on 127.0.0.1:4177
bun run bench                 # Package latency/throughput/footprint benchmarks
bun run check:graph
bun run check:uphill
```

In the host, completing an approval clears only the preview you approved.
If you open a new preview while execution is pending, it stays available for
review and requires its own approval.

The browser loads embedded frames, agent replies and composer sheets together
after the first interaction or when idle. A cold command shows a loading
message until those controls are ready. You can dismiss a pending sheet with
Escape. If the browser cannot load the controls, reload the page before trying
again. Server rendering includes the full controls on the first render.

After the release check succeeds, background startup requests a read-only quote
from the local swap router for the opening amount. It never signs or commits a
swap. Each preview reads current reserves and runs a fresh simulation.

### Optional Chromium benchmarks

The frontend benchmark and the scripts under `tests/e2e/` require Playwright and its Chromium browser. After building the host and site, install those tools separately or point `PLAYWRIGHT_MODULE` at an existing Playwright module. These commands use a temporary tool directory and leave the workspace dependencies unchanged.

```bash
tools="$(mktemp -d)"
npm install --prefix "$tools" playwright
"$tools/node_modules/.bin/playwright" install chromium
export PLAYWRIGHT_MODULE="$tools/node_modules/playwright/index.mjs"
bun run bench:frontend
```

The interaction budget measures synthetic clicks through a task after the next animation frame. The existing INP fields record this lab estimate. Field INP requires real user interaction data.

## Use Stax from a Coding Agent

Stax ships an agent skill and a Code-Mode MCP server. Use either one alone or both together.

| You want | Run | The agent gets |
| --- | --- | --- |
| The skill | `npx skills add evmts/stax` | [`skills/stax/SKILL.md`](./skills/stax/SKILL.md): the `run` tool, all 18 flows with inputs, the actions only a person may take, and the verification commands |
| The MCP server | `claude mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts` | One `run` tool that chains host flows in a sandboxed cell |

**Purely as a skill.** `npx skills add evmts/stax` installs the skill into Claude Code, Codex, Cursor, opencode or Antigravity. The skill needs no server for repository work. It also tells the agent how to register the MCP server when a task needs live flows.

**Purely as an MCP server.** Stax runs from a checkout today (`git clone https://github.com/evmts/stax && cd stax && pnpm install`). Replace `/path/to/stax` with that checkout:

```bash
claude mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts   # Claude Code
codex mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts    # Codex
```

```toml
# ~/.codex/config.toml
[mcp_servers.stax]
command = "bun"
args = ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"]
```

```json
{
  "mcpServers": {
    "stax": { "command": "bun", "args": ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"] }
  }
}
```

The JSON form is for Cursor (`.cursor/mcp.json`), Antigravity (`mcp_config.json`) and other clients. For HTTP with the host UI and the two-way chat bridge, run `bun run dev:host` and use `http://127.0.0.1:4177/api/mcp`. The hosted endpoint at `stack.tevm.sh` is planned and not live. No Stax package is published to npm yet. Do not run `bunx stax`, because the npm package named `stax` is unrelated to this project.

The [stdio tests](packages/mcp/src/stdio.e2e.test.ts) start the local server
and check that it sends outstanding replies before closing. The [SQLite
tests](packages/services/src/sqlite-sync.test.ts) check that replaying an
operation cannot apply it twice. The [recovery tests](packages/services/src/sqlite-sync-recovery.test.ts)
interrupt a write and reopen the database to check the result.

## Checking the edge Worker

Use `GET /health` for liveness. Check for HTTP 200, `ok: true`, `service: "StaxEdge"` and the intended environment. The root banner only identifies the gateway. Neither route checks storage, the private sync service or the local MCP host. Both support bodyless HEAD and reject other methods with 405 and `Allow: GET, HEAD`. All responses disable caching.

| Signal | What to check |
| --- | --- |
| 404 | Check the probe path and routing. For example, `/healthz` is unknown. |
| 501 on `/mcp` or `/api/mcp` | Hosted MCP is unimplemented. Use the local transport above. When hosting launches, verify a real MCP initialize exchange before advertising readiness. |
| 500 or a missing response | Check Worker exceptions and platform error counts. For a received response, find its `X-Request-Id` in the Worker logs. |

The Worker emits a structured `stax.edge.request` event with `request_id`, `method`, `route`, `status` and `duration_ms`. Group counts by route, method and status. Keep IDs out of metric labels. Unknown paths share `unmatched` and uncommon methods share `OTHER`. Handler time can be zero on Workers and excludes transit time. Measure external latency separately. Log delivery depends on the deployment. Missing logs do not establish zero traffic.

Run `bun test infra/src/infra.test.ts` to check the contract offline.

## Verification, Testing, Safety Audit & Benchmarks

Every number below was measured by one run of the listed command in a 4 vCPU Linux container
(Node 26.5.0, Bun 1.4.4, Lean 4.35.0, Z3 4.8.12, Foundry 1.10.1). Fuzzers used the default seed
`1470689314` at scale 1.

| Gate | Command | Measured result |
| --- | --- | --- |
| Unit, integration and regression tests | `bun run test` | 86 tests pass, 0 fail |
| Foundry unit, fuzz and invariant suites | `bun run test:contracts` | 31 tests pass, 0 fail |
| Lean 4 proofs | `bun run test:formal` | 10 modules, 241 named theorems, 0 `sorry`, warnings are errors |
| Lean axiom audit | `lake env lean AuditAxioms.lean` | 625 theorem constants, 0 disallowed axioms |
| Lean differential oracle | `bun run test:oracle` | 16,305 randomized wallet, capability and sync transitions plus 3,094 vectors across 6 domains, 0 discrepancies |
| Z3 SMT suite | `bun run test:smt` | 16 theorems `unsat`, 16 vacuity checks `sat`, 18 production source pins |
| Safety audit | `bun run check:safety` | 199 audited scopes, 850 boundary operations, 0 drift |
| Seeded fuzzers | `bun run fuzz` | 121,585 vectors across 7 suites, 0 failures |
| Parity benchmark | `bun run bench:parity` | 8 targets, 288,072 parity checks, 0 mismatches |
| Typecheck | `bun run typecheck` | 0 errors, fuzzers included |

| Fuzz suite | Target | Vectors |
| --- | --- | ---: |
| `fuzz/wallet.fuzz.test.ts` | `WalletService` simulation-before-sign gate | 8,550 |
| `fuzz/mcp-auth.fuzz.test.ts` | MCP codes, tokens, delegation, revocation, eviction | 37,248 |
| `fuzz/capabilities.fuzz.test.ts` | Capability intersection and broker grant lifecycle | 8,189 |
| `fuzz/sync-journal.fuzz.test.ts` | Sync fencing, SQLite journal, reorg rollback, hash chain | 20,275 |
| `fuzz/simulator.fuzz.test.ts` | Trace simulator, ABI codec, node, read router | 11,035 |
| `fuzz/boundary-parsers.fuzz.test.ts` | SSRF guard, integrity verifier, HTML and JS scanners, JSON boundary | 19,983 |
| `fuzz/lean-oracle.fuzz.test.ts` | Production TypeScript against the Lean 4 models | 16,305 |

The audit behind [`SAFETY.md`](./SAFETY.md) found and fixed 17 defects, each with a
regression test. The most severe let an agent Code-Mode script escape its sandbox and reach
the network. `SAFETY.md` lists every fix and the findings that are still open.

Reproduce a fuzz failure with the seed it prints:

```bash
STAX_FUZZ_SEED=<seed> bun test fuzz/<suite>.fuzz.test.ts
```

CI runs these gates in [`verify.yml`](./.github/workflows/verify.yml),
[`fuzz.yml`](./.github/workflows/fuzz.yml) (nightly with a fresh seed at 20x scale) and
[`uphill.yml`](./.github/workflows/uphill.yml).

## Documentation

- [Quickstart Guide](./docs/quickstart.md)
- [Trustless Apps & Hard-Fail SRI](./docs/trustless-apps.md)
- [Effect Services, EIP-6963 & v1.1 Channels](./docs/effect-services.md)
- [Code-Mode MCP Protocol](./docs/code-mode-mcp.md)
- [Agent Skill](./skills/stax/SKILL.md)
- [Formal Verification & Uphill Quality](./docs/formal-verification.md)
- [Security Boundary Audit](./SAFETY.md)
- [Base Prepaid Billing Vault](./docs/billing-vault.md)
- Agent reference bundles: [docs/llms.txt](./docs/llms.txt) and [docs/llms-full.txt](./docs/llms-full.txt)

## Contributor, CI & Factory Operations

- Engineering operating conventions: [AGENTS.md](./AGENTS.md)
- Product knowledge vault: `wiki/` (read-only Obsidian-compatible dual-vault surface)
- [Smithers](https://smithers.sh) Cloud factory & build graph: [`.smithers/FACTORY.ts`](./.smithers/FACTORY.ts), [`WORKSPACE.ts`](./WORKSPACE.ts), [`PACKAGE.ts`](./PACKAGE.ts), and [smithers.sh/evmts/stax](https://smithers.sh/evmts/stax)
- Uphill backpressure metrics: [`.agents/uphill/uphill.yaml`](./.agents/uphill/uphill.yaml)
