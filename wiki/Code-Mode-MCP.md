---
lifecycle: evergreen
owner: Code-Mode MCP Owner
depends_on:
  - packages/mcp/src/index.ts
  - formal/StaxFormal/Capabilities.lean
verified: 2026-12-05
---

# Code-Mode MCP Protocol Specification

The MCP server is the primary way any coding agent (Claude Code, Codex, Antigravity, or custom BYOA agents) interacts with Stax — and with every app created using Stax.

## 1. Transport & Zero-Friction UX

- **Hosted:** `https://stack.tevm.sh/mcp` (Streamable HTTP JSON-RPC 2.0, MCP protocol `2025-11-25`, single-use `smotc_` -> 8-hour scoped Bearer token redemption; paid prepaid via Base `StaxBillingVault` for active sandbox compute).
- **Local:** `bun --cwd /path/to/stax packages/mcp/src/stdio.ts` (stdio JSON-RPC 2.0, from a checkout) or `http://127.0.0.1:47474/mcp` (Electrobun local host, free forever).
- **Bring Your Own Agent (BYOA):** Zero built-in browser agent lock-in. Connect any MCP-capable agent with one URL or command.

## 2. Single-Tool Code-Mode Architecture (`run`)

Instead of dumping 40 bloated JSON schemas into an agent's context window, Stax exposes **one Code-Mode `run` tool** modeled on `@smthrs/chain` and `~/tevm-games/agent/mcp.mjs`:

```js
// Agent submits a short JS cell executed in a bounded QuickJS WASM realm:
const index = await ctx.call("wiki/index", {})
const plan = await ctx.call("greenfield/plan", {
  name: "base-swap",
  services: ["wallet", "explorer", "node"],
  targetChain: "base"
})
return done({ index, plan })
```

### Hard Sandbox Invariants
- **Bounded QuickJS realm:** Strips `Date`, `Math.random`, `Proxy`, `fetch`, filesystem, and module loaders; enforces strict step, CPU, and memory caps.
- **Primitive boundary rule:** Every value crossing between QuickJS and the Effect host serializes strictly as primitive strings/JSON (never live JS objects whose getters could execute outside the interrupt budget).
- **Progressive disclosure ("doors, not pages"):** `wiki/index` returns a <= 1 KB map of wiki paths and `llms.txt` pointers; the agent reads only the exact nodes it needs.

## 3. Flow Catalog & Mathematical `personOnly` Enforcement

| Flow | Trigger Axis | Purpose |
| --- | --- | --- |
| `wiki/index`, `wiki/read`, `wiki/search` | `both` | Read code-synced `~/stax/wiki` (NEVER private `~/Stax-Ops`) |
| `history/log`, `history/show` | `both` | Inspect `jj` Mythical History stack and change notes |
| `greenfield/plan`, `greenfield/scaffold` | `both` | Generate a new Stax app with Bazel-like `PACKAGE.ts`, Foundry, Lean, Uphill |
| `sandbox/create`, `sandbox/exec` | `both` | Run builds, tests, fuzzers, and Lean proofs inside isolated sandboxes (`iron-proxy` hides raw secrets) |
| `workflow/add`, `workflow/run` | `both` | Author text-based `.smithers/` workflows and Alchemy IaC configs |
| `integrity/seal`, `integrity/verify` | `both` | Compute SHA-384/SHA-256 `stax.json` pins and run 1-bit tamper verification |
| `node/read`, `node/simulate` | `both` | Query local/light Tevm node or simulate transactions on a pinned fork |
| `wallet/approve` | **`user` (`personOnly`)** | **Hard-refused for agents.** Only humans approve signatures on the host action strip |
| `app/publish` | **`user` (`personOnly`)** | **Hard-refused for agents.** Agent prepares bundle + Base calldata; human approves mainnet publish |
| `view/maximize`, `view/minimize` | **`user` (`personOnly`)** | **Hard-refused for agents.** Agents cannot hijack full-screen focus |

`formal/StaxFormal/Capabilities.lean` proves with 0 `sorry`s that no sequence of agent calls can invoke a `personOnly` flow or exceed `manifest ∩ userGrant`.
