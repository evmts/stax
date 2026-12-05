---
lifecycle: evergreen
owner: CEO Assistant
depends_on:
  - wiki/PRD.md
  - wiki/Architecture.md
  - wiki/Design-Language.md
  - wiki/Effect-Services.md
  - wiki/Integrity-and-Security.md
  - wiki/Code-Mode-MCP.md
  - wiki/Local-First-Sync-and-Indexer.md
  - wiki/Mythical-History.md
verified: 2026-12-05
---

# Stax Code-Synced Wiki

This Obsidian-compatible wiki lives inside the [`evmts/stax`](https://github.com/evmts/stax) `jj` repository (`stack.tevm.sh`) so every product, architecture, design, and security specification stays cryptographically synchronized with the exact code revision.

> **Dual-Wiki Boundary:** Private company strategy, org charts, HR quotas, unapproved marketing drafts, and financial plans live in a separate private operations vault (`Stax-Ops`) and are never ingested here.

## Index (Doors, Not Pages)

- [[PRD]] — Ambitious six-pillar MVP specification and explicit Cut List
- [[Architecture]] — Pure-DI Effect 4 + stock VibeLang topology across Web (`stack.tevm.sh`) and Electrobun Desktop
- [[Design-Language]] — Paper theme tokens, 1px gold proof line, mono rule, morphed signing sheet, `@effect/ui` contract, and visual cut list
- [[Effect-Services]] — Generalized EIP-6963 Effect services, Wallet Service vs Wallet App isolation, and v1.1 State Channel seams
- [[Integrity-and-Security]] — Base `AppEntrypoint.sol` + Vite SRI hard-fail verification, Runtime Dynamic Data Broker, Astra root-input mitigations, and Lean 4 / Foundry / fuzz matrix
- [[Code-Mode-MCP]] — Single `run` tool QuickJS sandbox (`ctx.call`) and `personOnly` hard enforcement
- [[Local-First-Sync-and-Indexer]] — Dedicated OPFS SQLite Storage Worker, 1-DO-per-session MVP journal, ElectricSQL adapter seam, and 4-tier Explorer/Indexer
- [[Mythical-History]] — Linear `jj` stacked-diff narrative of this codebase from genesis
- Interactive UI Prototype: `docs/stax-ui-prototype.html`
- Agent Index: `docs/llms.txt`
