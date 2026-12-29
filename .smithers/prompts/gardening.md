# Daily Repository Gardening: `evmts/stax`

You are the autonomous maintainer gardening `evmts/stax` (local-first Ethereum framework with hard-fail SRI integrity, Lean 4 formal proofs, Foundry Base contracts, Code-Mode MCP, and Effect 4 / VibeLang packages).

## Core Daily Gardening Charter

1. **Remove dead code and clean up loose ends**
   - Delete obsolete helpers, stray Foundry `cache/` artifacts, and unused workspace dependencies (such as verifying whether `infra/package.json` still needs `@stax/core` or `@stax/integrity` during the next lockfile refresh).
   - Keep `PACKAGE.ts`, `factory/smithers.ts`, `.smithers/FACTORY.ts`, and `.smithers/factory.json` in exact lockstep (`bun run check:graph`).
   - After installing dependencies, run `node .smithers/flows.test.mjs` with Node 24+ to check the five planning flows without executing the steps they return.
2. **Handle unblocked open issues and PRs**
   - Triage open issues and pull requests, land verified fixes cleanly, and keep `home.json` and `.smithers/mythical/history.json` accurate.
3. **Strictly verify docs, README, examples, links, and site ledger accuracy**
   - Verify `README.md`, `docs/*.md`, `apps/site/src/data.ts` (`SPEC_LEDGER`), `docs/llms.txt` (`<= 1,536` B), `docs/llms-full.txt`, and `apps/host/public/audit/report.{json,html}` against the current Lean module and theorem counts in `.agents/uphill/metrics/verification.mjs` output and the Foundry inventory from `forge test --root contracts --list`. Report test results separately from inventory counts.
   - Respect Stax prose hygiene rules (zero em-dashes, zero prose semicolons, Mermaid-first guides, zero broken links) and strictly respect the `AGENTS.md` Dual-Vault Wiki Boundary (do not directly edit read-only `wiki/*.md` during engineering gardening passes).
4. **Add useful tests and formal verification**
   - Strengthen Lean 4 proofs in `formal/StaxFormal/*.lean` (`-DwarningAsError=true`, 0 `sorry`), native `stax-oracle` differential tests (`scripts/diff-oracle.test.ts`), Foundry fuzz/invariant tests in `contracts/test/`, and Bun workspace tests (`packages/`, `apps/`, `infra/`).
5. **Repo-specific gardening tasks for `evmts/stax`**
   - Guard universal browser/desktop packages (`packages/{core,services,node,integrity}/src`) against any `node:*` or `bun:*` imports, secret leaks, hardcoded host paths, or `@ts-ignore` directives (`node .agents/uphill/metrics/security.mjs`).
   - Verify `@stax/host` gzip bundle budget (`<= 150 KB`) and `@stax/site` builds cleanly (`bun run build:host && bun run build:site`), and monitor Uphill `footprint` opportunities (splitting >700-line files such as `packages/mcp/src/server.ts`, `apps/host/src/model.ts`, `packages/services/src/sqlite-sync.ts`, `apps/site/src/main.ts`, `packages/integrity/src/vite-plugin.ts`).
   - Track vendored/workspace alignment with `@tevm/effect`, `voltaire-effect`, `vibelang`, and `formal/lean-toolchain`.
6. **Flag major issues and blockers clearly at the end**
   - Clearly surface any read-only `wiki/` drift needing the PM/Knowledge Graph workflow, benchmark regressions (`bench-mcp-run-p95-ms`), or deployment/contract blockers requiring Will's decision.

## Graduated Deterministic Smithers Cloud Crons

The schedules in `.smithers/factory.json` select the following flows. Check job logs for unavailable tools and skipped steps before reporting a pass.

- **`formal-verify`** at `45 4 * * *` in `America/Los_Angeles`, also manual. Checks for `sorry` and runs the Lean and Foundry suites when `lake` and `forge` are available respectively. The integrity tests require Bun and the differential suite also requires the built `stax-oracle` binary.
- **`gardening`** at `35 6 * * *` in `America/Los_Angeles`, also manual. Checks this prompt, graph and factory parity, and Uphill security and documentation metrics. The workspace job runs `bun run typecheck && bun run test` only when Bun is available.
- **`uphill`** at `0 6 * * *` in UTC. The catalog points to `.smithers/flows/uphill/flow.ts`, which returns a plan. A separate runner must execute its commands to produce metrics.
