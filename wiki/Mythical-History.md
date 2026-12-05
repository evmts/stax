---
lifecycle: evergreen
owner: CEO Assistant
depends_on:
  - .smithers/mythical/history.json
verified: 2026-12-05
---

# Stax Mythical History

Stax treats its entire history as one clean, linear `jj` stacked diff (`myth`), ordered from stable foundations at the base to volatile surfaces at the tip. Amendments rewrite the owning earlier commit while `jj` restacks descendants and Bazel-like `@smthrs/targets` rebuilds only affected packages.

## Genesis Stack (2026-12-05)

| Layer | `jj` Change ID | Commit Summary | Primary Verification |
| --- | --- | --- | --- |
| 1. Scaffold & CI | `xyoqnvrs` | `scaffold: workspace, smithers CI, uphill & owners` | `node .smithers/check-graph.mjs` |
| 2. Base Contracts | `sumrlnyz` | `contracts: AppEntrypoint & StaxBillingVault with Foundry fuzz tests` | `forge test --root contracts` (9 pass, 512 fuzz runs) |
| 3. Core, Services & Integrity | `szqoomqo` | `core: @stax/core, @stax/services & @stax/integrity with SRI verifier` | `bun test` (property + 256-run 1-bit SRI tamper fuzz) |
| 4. Runtime, MCP, Host & Infra | `tyrkqnzl` | `runtime: @stax/node, @stax/mcp, @stax/host, @stax/desktop & alchemy infra` | `bun test` + `vite build` SRI seal + `vibelang --noEmit` |
| 5. Formal Verification | `pqwoxxow` | `formal: Lean 4 proofs for integrity, capabilities & billing vault` | `lake --dir formal build` (3 modules, 25 theorems, 0 `sorry`) |
| 6. Code-Synced Wiki | `qlouxoqx` | `wiki: code-synced PRD, architecture, Fable design language, security spec, and interactive UI mock` | `bun run check:uphill` (`wiki-links-valid`, `no-host-paths`, `secret-scan`) |
| 7. 3-Bucket Billing Vault & `evmts/stax` | `pnrwkttl` | `protocol: evmts/stax metadata, 3-bucket USDC+ETH StaxBillingVault & Lean 4 proofs` | `forge test` (15 pass, 768 fuzz runs) + `lake build` (36 theorems, 0 `sorry`) |
| 8. `smithers.sh`-Grade UI Prototype | tip | `ui: rebuild stax-ui-prototype.html to smithers.sh craft bar with 6-shot Chromium QA` | 6 Chromium visual + interactive QA checks (1280px & 390px, 0 errors) |

## Retained Lessons & Dead Ends Avoided

- **No raw `git` CLI:** All VCS mutations run through `jj --no-pager` inside isolated `jj workspace` checkouts.
- **No custom compiler syntax in MVP:** Stock VibeLang `0.0.15` + Effect `4.1.6` preserves ~91% small-model pass@1; custom contextual Stax declarations wait until real app patterns settle.
- **No Service Workers in MVP `stax://` delivery:** Host verified store serves offline bytes directly so a stale worker can never intercept verification.
- **No `go-nitro` in v1.1 State Channels:** Clean-room Voltaire + EIP-712 hash-chained `JournalStore` seam established from day one.
