# Code-Mode MCP Protocol

`@stax/mcp` exposes a single bounded Code-Mode `run` tool over JSON-RPC 2.0 (stdio and Streamable HTTP) with single-use `smotc_` to `sme_` Bearer authentication, strict primitive-JSON boundary checks, and mathematically proved `personOnly` refusal for agents.

```mermaid
sequenceDiagram
  actor Human as Human Operator
  participant Auth as McpAuthService (packages/mcp/src/auth.ts)
  actor Agent as BYOA Coding Agent
  participant MCP as Code-Mode MCP Server (single run tool)
  participant Box as Disposable Worker + vm Sandbox (no codegen/WASM)
  participant Host as Effect Host Flows

  Human->>Auth: mintOtc(issuer, tenant, tier, scopes)
  Auth-->>Human: Single-use smotc_ code (5m default TTL)
  Human->>Agent: Paste smotc_ code once
  Agent->>Auth: POST /mcp/auth/redeem (smotc_)
  Auth-->>Agent: Scoped 8h sme_ Bearer token (replay -> 409 OtcReplayError)
  Agent->>MCP: POST /mcp or /api/mcp tools/call { name: "run", code }
  MCP->>Auth: verifyBearer(sme_, requiredScope)
  MCP->>Box: Execute bounded script (<= 32 KB, <= 32 calls, 2s timeout)
  Box->>Host: await ctx.call(flowName, primitiveJson)
  alt flowName is personOnly
    Host-->>Box: PersonOnlyViolationError (hard refused)
  else allowed flow
    Host-->>Box: Primitive JSON result (assertSafeJsonValue)
  end
  Box-->>MCP: return done(result)
  MCP-->>Agent: JSON-RPC 2.0 text response
```

## 1. Single-Tool Code-Mode Architecture (`run`)

Traditional MCP servers dump dozens of schemas into an agent's context window on every turn. Stax exposes **one `run` tool** whose input schema accepts a single `code` string (`MAX_SCRIPT_BYTES = 32_768`).

Inside the cell, the agent chains multiple host flows using `await ctx.call(flowName, input)` and finishes with `return done(value)`:

```js
const wiki = await ctx.call("wiki/index", {})
const read = await ctx.call("node/read", {
  kind: "mutable_account",
  address: "0x1111111111111111111111111111111111111111"
})
const plan = await ctx.call("greenfield/plan", {
  appName: "base-escrow",
  appVersion: "0.1.0",
  creatorAddress: "0x1111111111111111111111111111111111111111",
  targetChainId: 8453
})
return done({ wikiCount: wiki.pages.length, target: read.target, appId: plan.appId })
```

### Bounded Execution Limits

| Limit | Constant (`@stax/mcp`) | Value |
| --- | --- | --- |
| Maximum script size | `MAX_SCRIPT_BYTES` | `32_768` bytes |
| Maximum host calls per cell | `MAX_CALLS_PER_RUN` | `32` calls |
| Execution timeout | `DEFAULT_RUN_TIMEOUT_MS` | `2_000` ms |
| Maximum JSON nesting depth | `MAX_JSON_DEPTH` | `16` levels |
| Maximum JSON payload bytes | `MAX_JSON_BYTES` | `262_144` bytes |

## 2. Primitive-JSON-Only Boundary

Every payload entering `ctx.call` and every value returned from `done(value)` passes through `assertSafeJsonValue(value)` in `packages/mcp/src/server.ts`.

Why this matters: live JavaScript objects, getters, symbols, functions, cyclic references, `__proto__` pollution keys, and host prototypes can escape a sandbox or execute outside the step budget. Any non-primitive or unsafe object triggers `UnsafeJsonBoundaryError` before crossing the sandbox boundary.

Each `run` cell executes inside a disposable `node:worker_threads` Worker containing an isolated `node:vm` context with `codeGeneration: { strings: false, wasm: false }` and zero host globals (`fetch`, filesystem, `process`, module loaders), terminating infinite loops or hangs strictly on timeout so untrusted agent scripts cannot touch host resources outside explicit `ctx.call` flows.

## 3. Single-Use `smotc_` Auth, `sme_` Bearer Tokens and Attenuation

`packages/mcp/src/auth.ts` implements `McpAuthService` (proved in `formal/StaxFormal/McpAuth.lean`):

1. **Mint single-use OTC (`mintOtc`):** Generates a high-entropy `smotc_` one-time code stored strictly as a SHA-256 digest (`sha256Hex`). Default TTL is 5 minutes (`DEFAULT_OTC_TTL_MS`), capped at 24 hours (`MAX_OTC_TTL_MS`).
2. **Redeem once (`redeemOtc`):** Exchanges `smotc_` for a scoped `sme_` Bearer token (`DEFAULT_BEARER_TTL_MS = 8 hours`). A second redemption of the same code unconditionally fails with HTTP 409 `OtcReplayError`. Expired codes fail with HTTP 401 `OtcExpiredError`.
3. **Scope and expiry attenuation (`delegateToken`):** A parent token can mint a child token only with a subset of its own scopes, a TTL strictly bounded by the parent's remaining lifetime (otherwise `DelegationExpiryExceededError`), and maximum chain depth `MAX_DELEGATION_DEPTH = 8`. Any attempt to add an unheld scope fails with HTTP 403 `ScopeEscalationError`.
4. **Trust tier sanitization (`sanitizeMcpScopes`):**
   - `PERSON_ONLY_SCOPE` (`"person:only"`) is stripped from agent-redeemable tokens.
   - `untrusted:contributor` tokens unconditionally strip `CONTRIBUTOR_FORBIDDEN_SCOPES` (`"person:only"`, `"cache:write"`, `"artifact:write"`).
5. **Instant cascade revocation (`revokeToken`):** Invalidates a token ID and all delegated descendants immediately so subsequent `verifyBearer` calls fail with `BearerRevokedError`.

```ts
import { Effect } from "effect"
import { McpAuthService, McpAuthServiceMemory } from "@stax/mcp"

const authFlow = Effect.gen(function* () {
  const auth = yield* McpAuthService
  const otc = yield* auth.mintOtc({
    issuer: "operator",
    tenant: "evmts/stax",
    tier: "trusted:agent",
    scopes: ["wiki:read", "node:read", "greenfield:plan"]
  })

  const bearer = yield* auth.redeemOtc(otc.code)
  const narrow = yield* auth.delegateToken(bearer.token, ["wiki:read"], 60 * 60_000)
  const session = yield* auth.verifyBearer(narrow.token, "wiki:read")
  return { tokenId: session.tokenId, scopes: session.scopes }
}).pipe(Effect.provide(McpAuthServiceMemory))
```

## 4. Built-In Flow Catalog and `personOnly` Hard Refusal

`BUILTIN_FLOWS` in `packages/mcp/src/server.ts` enforces a strict trigger axis (`"user"` vs `"agent"`):

| Flow | `personOnly` | Agent Result | Purpose |
| --- | --- | --- | --- |
| `wiki/index` | `false` | Allowed | List Markdown basenames in `wiki/` (read-only) |
| `wiki/read` | `false` | Allowed | Read a single `.md` page from `wiki/` (path traversal blocked) |
| `history/log` | `false` | Allowed | Read `.smithers/mythical/history.json` epics |
| `greenfield/plan` | `false` | Allowed | Compute a typed Stax greenfield app plan and `appId` |
| `integrity/verify` | `false` | Allowed | Hard-fail verify `stax.json` and optional resource bytes |
| `node/read` | `false` | Allowed | Route and read against local-first `StaxNode` |
| `abi/decode` | `false` | Allowed | Auto-decode Ethereum calldata via known ABI, signature, or WhatsABI |
| `abi/encode` | `false` | Allowed | ABI-encode function calldata from a human-readable Solidity signature |
| `whatsabi/inspect` | `false` | Allowed | Extract function selectors and events from EVM bytecode via Voltaire WhatsABI |
| `chat/connect` | `false` | Allowed | Register the agent on the 2-way Stax host chat channel (`AgentChatChannel`) |
| `chat/read` | `false` | Allowed | Read or long-poll incoming user messages from the Stax host UI |
| `chat/send` | `false` | Allowed | Send a 2-way reply or sanitized safe UI action back to the Stax host UI |
| `chat/disconnect` | `false` | Allowed | Disconnect the agent cleanly from the 2-way Stax chat channel |
| `app/inspect` | `false` | Allowed | Parse a `stax://` URI and inspect declared capabilities |
| `wallet/approve` | **`true`** | **Hard refused (`PersonOnlyViolationError`)** | Human-only signing confirmation on host strip |
| `app/publish` | **`true`** | **Hard refused (`PersonOnlyViolationError`)** | Human-only Base `AppEntrypoint` registration |
| `view/maximize` | **`true`** | **Hard refused (`PersonOnlyViolationError`)** | Human-only focus expansion (zero remount) |
| `view/minimize` | **`true`** | **Hard refused (`PersonOnlyViolationError`)** | Human-only return to chat timeline |

When `isPersonOnlyFlow(flowName)` is `true` and `trigger === "agent"`, `callFlow` throws `PersonOnlyViolationError` unconditionally. The exact same law is enforced in `WalletService` (`packages/services/src/wallet.ts`), `@stax/host` (`apps/host/src/model.ts`), and proved with zero `sorry`s in `formal/StaxFormal/Capabilities.lean`.

## 5. Running Locally, 2-Way Agent Bridge, and Hosted HTTP

- **Local stdio:** `bun --cwd /path/to/stax packages/mcp/src/stdio.ts` from a checkout (free forever, zero hosted metering). No Stax package is published to npm yet, and the npm package named `stax` is unrelated to this project. Client registration commands are in the [Quickstart](./quickstart.md).
- **Local Host + 2-Way CLI/MCP SSE Bridge (`bun run dev:host`):** `scripts/stax-local-host.mjs` serves the Brotli/Gzip sealed `apps/host/dist/` bundle on `http://127.0.0.1:4177` alongside `POST /api/mcp` and session-authenticated 2-way SSE bridge endpoints (`GET /api/agent/status`, `GET /api/agent/events`, `POST /api/agent/connect`, `POST /api/agent/message`, `POST /api/agent/stop`, `POST /api/agent/disconnect`) for local Claude Code, Codex, and external MCP clients.
- **Programmatic HTTP handler:** `createStaxMcpServer({ workspaceRoot, auth, otcAdminToken }).handleHttpRequest(request)` serves JSON-RPC 2.0 `POST /mcp` and `POST /api/mcp` (`initialize`, `ping`, `tools/list`, `tools/call`), auth endpoints (`POST /mcp/auth/otc` and `POST /mcp/auth/redeem`), and returns HTTP 202 for notifications.

The HTTP handler fails closed. Without `auth`, every JSON-RPC request returns HTTP 401. For loopback development only, `allowUnauthenticatedLocalDev: true` replaces `auth`. Minting reads the admin token from the `x-stax-admin-token` header, not from `Authorization`, and returns HTTP 403 when `otcAdminToken` is not configured. `tools/call` requires the `mcp:run` scope and returns HTTP 403 without it.

```ts
import { createStaxMcpServer, makeMcpAuthService } from "@stax/mcp"

const otcAdminToken = crypto.randomUUID()
const server = createStaxMcpServer({
  workspaceRoot: process.cwd(),
  auth: makeMcpAuthService(),
  otcAdminToken
})

const post = (path: string, headers: Record<string, string>, body: unknown) =>
  server.handleHttpRequest(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body)
    })
  )

const minted = await post("/mcp/auth/otc", { "x-stax-admin-token": otcAdminToken }, {
  issuer: "operator",
  tenant: "evmts/stax",
  tier: "trusted:agent",
  scopes: ["mcp:run"]
})
const { code } = await minted.json()

const redeemed = await post("/mcp/auth/redeem", {}, { code })
const { token } = await redeemed.json()

const response = await post("/mcp", { authorization: `Bearer ${token}` }, {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "run", arguments: { code: "return done({ ok: true })" } }
})
```

## Related Guides

- [Quickstart](./quickstart.md)
- [Formal Verification & Uphill Quality](./formal-verification.md)
- [Base Prepaid Billing Vault](./billing-vault.md)
- [Code-Mode MCP Specification Wiki](../wiki/Code-Mode-MCP.md)
