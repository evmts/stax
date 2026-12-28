# Stax Quickstart

Connect a coding agent to the local Stax server, scaffold a stock VibeLang and Effect 4 app, run the full verification pyramid, seal Vite SRI integrity digests, and open the verified bundle in Stax Desktop.

```mermaid
sequenceDiagram
  actor Dev as Developer / BYOA Agent
  participant MCP as Code-Mode MCP (local stdio today, stack.tevm.sh/mcp planned)
  participant Repo as Local Workspace (VibeLang + Effect 4)
  participant Verify as Verification Pyramid (Bun, Foundry, Lean 4)
  participant Vite as @stax/integrity Vite Plugin
  participant Desk as Stax Desktop (stax://)

  Dev->>MCP: Connect via HTTP or stdio JSON-RPC 2.0
  Dev->>MCP: run("ctx.call('greenfield/plan', ...)")
  MCP-->>Dev: Typed appId, manifestPath, and verification steps
  Dev->>Repo: Scaffold stock VibeLang + Effect 4 app
  Dev->>Verify: Run typecheck, Bun tests/fuzz, Foundry, Lean 4
  Verify-->>Dev: All gates green (0 sorrys)
  Dev->>Vite: bun run build:host (seals index.html + stax.json)
  Dev->>Desk: Open stax://<creator>/<app>@<version>
  Desk-->>Dev: Hard-fail SHA-384 verified view
```

## 1. Connect Your Coding Agent

Stax is Bring Your Own Agent (BYOA). Connect Claude Code, Codex, Antigravity, or any MCP client to either the hosted endpoint or the local stdio server.

### Hosted Endpoint (Streamable HTTP, Planned)

Once `stack.tevm.sh` deployment and DNS cutover complete, point your MCP client at `https://stack.tevm.sh/mcp` and authenticate by exchanging a single-use `smotc_` code for an 8-hour scoped `sme_` Bearer token. For immediate local HTTP + SSE testing today, run `bun run dev:host` (`http://127.0.0.1:4177/api/mcp`). See [Code-Mode MCP](./code-mode-mcp.md) for the full auth lifecycle and 2-way chat bridge.

```json
{
  "mcpServers": {
    "stax": {
      "url": "https://stack.tevm.sh/mcp",
      "headers": {
        "Authorization": "Bearer sme_<your-scoped-token>"
      }
    }
  }
}
```

### Local Stdio Server (Free Forever)

Stax runs from a checkout today. Clone `evmts/stax`, run `pnpm install`, then register the workspace stdio entrypoint with your client. Replace `/path/to/stax` with your checkout. The server reads `wiki/` from its working directory, so keep `--cwd`.

```bash
claude mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts
codex mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts
```

Cursor, Antigravity and other JSON clients take the same command:

```json
{
  "mcpServers": {
    "stax": {
      "command": "bun",
      "args": ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"]
    }
  }
}
```

No Stax package is published to npm yet. Do not run `bunx stax`, because the npm package named `stax` is unrelated to this project.

### Agent Skill

The Stax skill teaches an agent the `run` tool, every flow and its input, the actions only a person may take, and the verification commands. Install it into Claude Code, Codex, Cursor, opencode or Antigravity with the Skills CLI:

```bash
npx skills add evmts/stax
```

The source is [`skills/stax/SKILL.md`](../skills/stax/SKILL.md). The marketing site serves the same file at `/SKILL.md`.

Once connected, your agent sees a single Code-Mode `run` tool. Ask it to discover the repo and plan a new app in one cell:

```js
const index = await ctx.call("wiki/index", {})
const plan = await ctx.call("greenfield/plan", {
  appName: "base-swap",
  appVersion: "0.1.0",
  creatorAddress: "0x1111111111111111111111111111111111111111",
  targetChainId: 8453
})
return done({ pages: index.pages.length, plan })
```

## 2. Install and Scaffold a Stock VibeLang + Effect 4 App

Clone the workspace and install dependencies with `pnpm`:

```bash
pnpm install
```

Use the VibeLang and Effect versions pinned in [package.json](../package.json).
The [stdio integration tests](../packages/mcp/src/stdio.e2e.test.ts) show
that the local server treats the client as an agent. It refuses operations
marked `personOnly`. After a malformed message, the client can still send
another request in the same session.

Wire your app against universal Effect service ports from `@stax/services` and `@stax/node` so Web (`apps/host`) and Desktop (`apps/desktop`) share 100% of frontend code through pure dependency injection:

```ts
import { Effect } from "effect"
import { WalletService, ExplorerService } from "@stax/services"
import { StaxNode } from "@stax/node"
import { ExecutionEngineLocal } from "@stax/node/engine-local"
import { makeWebHostLayers } from "@stax/host"

const program = Effect.gen(function* () {
  const wallet = yield* WalletService
  const node = yield* StaxNode
  const explorer = yield* ExplorerService

  const account = yield* wallet.getAccount()
  const snapshot = yield* node.getAccount(account)
  const activity = yield* explorer.getAddressActivity(account)

  return { account, balanceWei: snapshot.balanceWei, txCount: activity.txHashes.length }
})

const result = await Effect.runPromise(
  program.pipe(
    Effect.provide(
      makeWebHostLayers("0x1111111111111111111111111111111111111111", ExecutionEngineLocal)
    )
  )
)
```

`ExecutionEngineLocal` runs the snippet in Bun. In a browser bundle, pass `ExecutionEngineWeb` from `@stax/node/engine-web` instead.

Every package declares its build and test graph in `PACKAGE.ts` and registers ownership in `factory/smithers.ts`. Verify graph parity at any time:

```bash
bun run check:graph
```

## 3. Run Tests, Fuzzers, Foundry, and Lean 4

Run the full local verification pyramid before sealing a release:

```bash
bun run typecheck
bun run test
bun run test:contracts
bun run test:formal
bun benchmarks/bench.mjs
node scripts/build-audit-report.mjs
```

| Command | What It Verifies |
| --- | --- |
| `bun run typecheck` | Stock VibeLang typechecking (`vibelang -p tsconfig.json --noEmit`) |
| `bun run test` | Bun unit, property, and 256-run 1-bit SRI tamper fuzz suites across `packages`, `apps`, and `infra` |
| `bun run test:contracts` | Foundry unit, fuzz, and stateful invariant suites for `AppEntrypoint` and `StaxBillingVault` |
| `bun run test:formal` | Lean 4 compilation of `formal/StaxFormal/*.lean` with zero `sorry` placeholders |
| `bun benchmarks/bench.mjs` | Performance and gzip footprint regression gates written to `benchmarks/latest.json` |
| `bun run bench:frontend` | Chromium frontend performance benchmarks written to `benchmarks/frontend-latest.json` |
| `node scripts/build-audit-report.mjs` | 6-category Uphill Lighthouse audit emitted to `apps/host/public/audit/report.{json,html}` |

## 4. Seal Vite SRI, Run Locally, and Open in Stax Desktop

Build the host bundle with `staxIntegrityVitePlugin` from `@stax/integrity/vite`. On `closeBundle`, the plugin computes SHA-384 digests over every emitted asset, injects `integrity` and `crossorigin="anonymous"` into `dist/index.html`, rejects inline scripts, and emits canonical `dist/stax.json`:

```bash
bun run build:host
cat apps/host/dist/stax.json
bun run dev:host
```

`bun run dev:host` launches the sealed host shell, Transaction Simulator Studio v2, and the 2-way local CLI/MCP SSE agent bridge on `http://127.0.0.1:4177`.

Stax Desktop (`apps/desktop`) loads the sealed bundle strictly over the `stax://` custom scheme on a loopback-only `127.0.0.1` server authenticated with a single-instance token (`x-stax-instance-token`):

```text
stax://0x1111111111111111111111111111111111111111/stax-host@0.1.0/index.html
```

Any single-bit tamper in HTML, JS, CSS, or WASM triggers an immediate HTTP 403 hard-fail screen with zero bypass controls.

## Next Guides

- [Trustless Apps & Hard-Fail SRI](./trustless-apps.md)
- [Effect Services, EIP-6963 & v1.1 Channels](./effect-services.md)
- [Code-Mode MCP Protocol](./code-mode-mcp.md)
- [Formal Verification & Uphill Quality](./formal-verification.md)
- [Base Prepaid Billing Vault](./billing-vault.md)
- [Repository Overview](../README.md) and [Code-Synced Wiki Index](../wiki/Home.md)
