# Agent Operating Guide (`roninjin10/stax`)

Every coding agent and contributor working in `stax` must follow these rules without exception.

## 1. Version Control: `jj` Only (Never Raw `git`)

- Use Jujutsu (`jj --no-pager`) for all repository operations (`status`, `diff`, `log`, `describe`, `new`, `bookmark`, `git fetch`, `git push`).
- Never invoke the `git` CLI directly.
- Keep commits structured as a clean stacked Mythical History where every commit builds and passes verification.

## 2. Language & Runtime: Stock VibeLang + Effect 4

- Write standard Effect 4 (`4.1.6`) TypeScript and stock VibeLang (`0.0.15`) using `@effect/ui`, `@tevm/effect`, `voltaire-effect`, `@alchemy.run/cloudflare`, and `@smthrs/*`.
- Do not invent a custom Stax compiler or DSL; compose Effect `Context.Service`, `Layer`, `Schema`, and `Data.TaggedError` directly.
- Never use `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck` in production source.
- Universal packages under `packages/*` must keep I/O behind Effect service ports so Web (`apps/host`) and Desktop (`apps/desktop`) share 100% of frontend code via pure DI.

## 3. Hard Security Boundaries

- **Zero Soft-Fail Integrity**: `@stax/integrity` and `stax://` loaders must hard-fail on any digest mismatch, unlisted resource, or self-claim mismatch. Never add bypass or soft-fail flags.
- **`personOnly` Enforcement**: Actions marked `personOnly` (`wallet/approve`, `app/publish`, `view/maximize`, `view/minimize`) must unconditionally reject `trigger === "agent"` in both `@stax/mcp` and `@stax/host`.
- **Simulation-Before-Sign**: `WalletService` must refuse signing without a verified `SimulationReceipt` from the local ZEVM fork and must never expose raw private key bytes.
- **Private IaC Layer (`deploys-iac-private-layer`)**: Never commit Cloudflare account IDs, zone IDs, API tokens, or local machine home paths into tracked files. Inject deployment secrets through the `DeploymentConfig` Effect service layer.
- **Untrusted External Agent Frameworks (Sandbox-Only Rule)**: Untrusted third-party agent frameworks are strictly prohibited on local machines and non-sandboxed build hosts. Never clone, install, build, or execute untrusted external agent repos locally; run any isolated inspection strictly inside an isolated Cloudflare Sandbox with zero host secrets.

## 4. Dual-Vault Wiki Boundary

- `wiki/` is the product and strategy knowledge vault owned by the Product Manager / Knowledge Graph workflow.
- Systems and platform engineering tasks must NOT write or overwrite Markdown files inside `wiki/`. Tooling scripts (such as `.agents/uphill/metrics/documentation.mjs` and `@stax/mcp`'s `wiki/index` / `wiki/read`) read and validate `wiki/*.md` in read-only mode.

## 5. Recursive Build Graph & Mythical History

- Every package and app declares its own `PACKAGE.ts` and `package.json` with explicit ownership registered in `factory/smithers.ts`.
- Keep `.smithers/mythical/history.json` aligned with the `jj` epic stack.

## 6. Verification Pyramid

Run before landing any change:

```bash
bun run typecheck
bun run test
bun run test:contracts
bun run test:formal
bun run check:graph
bun run check:uphill
```
