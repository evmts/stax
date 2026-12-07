---
name: stax
description: Work with Stax (evmts/stax), the local-first Ethereum framework and trustless wallet browser. Use when planning or building a Stax app, verifying a stax.json manifest, encoding or decoding calldata, inspecting bytecode, reading chain state through StaxNode, or talking to the Stax host UI. Covers the Code-Mode MCP server and its single run tool, the 18 host flows, the actions only a person may take, and the repository's verification commands.
---

# Stax

Stax is an Ethereum app framework and wallet browser. Apps are sealed bundles that the host verifies by SHA-384 before it runs one byte. Agents reach Stax through one MCP tool, `run`, which executes a short JavaScript cell against named host flows.

## Connect

Stax runs from a checkout today. No Stax package is published to npm, and the hosted endpoint at `stack.tevm.sh` is planned, not live.

```sh
git clone https://github.com/evmts/stax && cd stax && pnpm install
```

Register the stdio server with your client. Replace `/path/to/stax` with the checkout. The server reads `wiki/` and the manifest history from its working directory, so keep `--cwd`.

```sh
claude mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts
codex mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts
```

Other clients take the same command as JSON:

```json
{
  "mcpServers": {
    "stax": { "command": "bun", "args": ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"] }
  }
}
```

Never run `bunx stax` or `npx stax`. The npm package named `stax` is unrelated to this project.

For HTTP with the host UI and the two-way chat bridge, run `bun run dev:host` in the checkout and use `http://127.0.0.1:4177/api/mcp`.

## The run tool

`run` takes one argument, `code`. Call flows with `await ctx.call(flowName, input)` and end with `return done(value)`. Chain several flows in one cell instead of one cell per flow.

```js
const wiki = await ctx.call("wiki/index", {})
const plan = await ctx.call("greenfield/plan", {
  appName: "base-swap",
  appVersion: "0.1.0",
  creatorAddress: "0x1111111111111111111111111111111111111111",
  targetChainId: 8453
})
return done({ pages: wiki.pages, appId: plan.appId, steps: plan.steps })
```

```js
const encoded = await ctx.call("abi/encode", {
  signature: "transfer(address,uint256)",
  args: ["0x1111111111111111111111111111111111111111", "1000"]
})
const decoded = await ctx.call("abi/decode", { calldata: encoded.calldata })
return done({ selector: encoded.selector, decoded: decoded.params })
```

A cell has no `fetch`, filesystem, `process`, `import`, `eval` or WebAssembly. Inputs and results are plain JSON: no functions, class instances, `BigInt` or cycles. Pass large integers as decimal strings.

| Limit | Value |
| --- | --- |
| Script size | 32,768 bytes |
| Flow calls per cell | 32 |
| Timeout | 2,000 ms |
| JSON nesting depth | 16 |
| JSON payload | 262,144 bytes |

## Flows

| Flow | Agent | Input | Use |
| --- | --- | --- | --- |
| `wiki/index` | Allowed | none | List the product wiki pages |
| `wiki/read` | Allowed | `page` | Read one wiki page by basename, such as `Architecture.md` |
| `history/log` | Allowed | none | Read the repository's epic history |
| `greenfield/plan` | Allowed | `appName`, `appVersion`, `creatorAddress`, `targetChainId` | Plan a new app: `appId`, manifest path and ordered steps |
| `integrity/verify` | Allowed | `manifest`, `expectedAppName`, `expectedIntegrity`, optional `resourcePath` and `resourceText` | Verify a `stax.json` manifest and one resource. Any mismatch is an error |
| `node/read` | Allowed | `kind`, `address` or `blockNumber` | Read through StaxNode. `kind` is `mutable_account`, `immutable_bytecode`, `address_history` or `block_by_number` |
| `abi/decode` | Allowed | `calldata`, optional `signature`, `bytecode`, `chainId` | Decode calldata from a known ABI, a signature, or selectors recovered from bytecode |
| `abi/encode` | Allowed | `signature`, `args` | Encode calldata from a Solidity signature |
| `whatsabi/inspect` | Allowed | `bytecode` | Recover function selectors and events from bytecode |
| `chat/connect` | Allowed | `name`, `client`, optional `sessionId` | Join the host UI's chat as an agent |
| `chat/read` | Allowed | `afterSeq`, `waitMs` | Read or long-poll the person's messages |
| `chat/send` | Allowed | `text`, optional `agentName`, `action` | Reply in the host UI |
| `chat/disconnect` | Allowed | none | Leave the chat |
| `app/inspect` | Allowed | `uri` | Parse a `stax://creator/app@version` address |
| `wallet/approve` | Refused | none | Signing. Only the person can approve, in the host UI |
| `app/publish` | Refused | none | Publishing a release on Base. Only the person can do it |
| `view/maximize` | Refused | none | Expanding a view. Only the person can do it |
| `view/minimize` | Refused | none | Collapsing a view. Only the person can do it |

## What only a person may do

Four flows always fail for an agent with `PersonOnlyViolationError`. Retrying, renaming the flow or delegating a token does not change the answer.

```js
return done(await ctx.call("wallet/approve", {}))
```

When work reaches one of them, stop and tell the person what to approve in the Stax host. Plan the release with `greenfield/plan`, prepare and verify the bundle, then hand over the signing and publishing step.

## Working in the repository

Read `AGENTS.md` before editing. The rules that surprise agents most:

- Use `jj` for version control, never `git`.
- Do not write under `wiki/`. It is read-only for engineering work.
- A guide under `docs/` opens with a Mermaid diagram and contains no em-dashes and no prose semicolons. After editing one, run `node scripts/build-llms.mjs`.
- Integrity checks hard-fail. Never add a bypass, a soft-fail flag or an estimated execution result.

Verify a change with the commands that cover what you touched:

```sh
bun run typecheck      # VibeLang and TypeScript
bun run test           # unit, property and tamper tests
bun run test:contracts # Foundry suites
bun run test:smt       # Z3 proofs and source pins
bun run check:safety   # SAFETY.md drift
bun run check:graph    # package ownership graph
```

The full list is in `AGENTS.md`. More detail: [quickstart](https://github.com/evmts/stax/blob/main/docs/quickstart.md), [Code-Mode MCP protocol](https://github.com/evmts/stax/blob/main/docs/code-mode-mcp.md), [full reference bundle](https://github.com/evmts/stax/blob/main/docs/llms-full.txt).
