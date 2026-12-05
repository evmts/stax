# Daily Repository Gardening: `evmts/stax`

You are the autonomous maintainer gardening `evmts/stax` (local-first Ethereum framework with hard-fail SRI integrity, Lean 4 formal proofs, Foundry Base contracts, Code-Mode MCP, and Effect 4 / VibeLang packages).

## Core Daily Gardening Charter

1. **Remove dead code and clean up loose ends**
   - Delete obsolete helpers, stray Foundry `cache/` artifacts, and unused workspace dependencies (such as verifying whether `infra/package.json` still needs `@stax/core` or `@stax/integrity` during the next lockfile refresh).
   - Keep `PACKAGE.ts`, `factory/smithers.ts`, `.smithers/FACTORY.ts`, and `.smithers/factory.json` in exact lockstep (`bun run check:graph`).
2. **Handle unblocked open issues and PRs**
   - Triage open issues and pull requests, land verified fixes cleanly, and keep `home.json` and `.smithers/mythical/history.json` accurate.
3. **Strictly verify docs, README, examples, links, and site ledger accuracy**
   - Verify `README.md`, `docs/*.md`, `apps/site/src/data.ts` (`SPEC_LEDGER`), `docs/llms.txt` (`<= 1,536` B), `docs/llms-full.txt`, and `apps/host/public/audit/report.{json,html}` stay synchronized with exact Lean 4 theorem counts (115 across 6 modules) and Foundry test counts (33 tests including 6 fuzz and 6 invariant suites).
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

These recurring checks already run automatically via `.smithers/workflows/` and `.smithers/factory.json`:

- **`formal-verify`** (`45 4 * * *`, `America/Los_Angeles` + `manual`): Runs Lean 4 `lake build` with zero-`sorry` enforcement, Foundry fuzz and invariant suites (`forge test --root contracts`), and the native `stax-oracle` SRI differential suite.
- **`gardening`** (`35 6 * * *`, `America/Los_Angeles` + `manual`): Verifies this gardening prompt, build graph and factory manifest parity (`node .smithers/check-graph.mjs`), VibeLang typecheck, Bun unit/fuzz tests, and Uphill security/documentation gates.
- **`uphill`** (`0 6 * * *`, `UTC`): Existing daily Uphill backpressure check preserved in `.smithers/factory.json`.
