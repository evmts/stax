---
lifecycle: evergreen
owner: Security & Formal Verification Lead
depends_on:
  - contracts/src/AppEntrypoint.sol
  - contracts/src/StaxBillingVault.sol
  - packages/integrity/src/index.ts
  - formal/StaxFormal/Integrity.lean
  - formal/StaxFormal/Capabilities.lean
  - formal/StaxFormal/BillingVault.lean
verified: 2026-12-05
---

# Trustless Integrity, Runtime Dynamic Data & Security Architecture

Synthesized from `evmts/stax` (`AppEntrypoint.sol` & `StaxBillingVault.sol`), `~/tevmapp/docs/INTEGRITY.md`, `~/tevm-games/docs/integrity.md`, `~/explorer/wiki/Coding-Factory-and-Trust-Model.md`, and the 2026-12-05 Codex Astra adversarial root-input-tracing review.

## 1. Independent Security Gates (Never Conflated)

A valid on-chain app hash authenticates bytes only. Stax enforces four strictly independent gates:
1. **Release Byte Integrity Gate:** Verifies every HTML, JS, CSS, font, and WASM byte against the committed manifest & Base `AppEntrypoint` hash before execution.
2. **Wallet Signing Gate:** Isolated OS-protected signer + host-owned confirmation window binding approval to the exact canonical unsigned tx digest + pinned ZEVM simulation block hash and age.
3. **Trusted Build & Release Publication Gate:** Clean trusted builder + split-token cache isolation (`trusted/*` vs `untrusted/*`). Contributor PR outputs can never satisfy release gates.
4. **Prepaid Compute Billing Gate:** On-chain Base `StaxBillingVault` partitioning **Free**, **Reserved**, and **Claimable** balances with bounded cumulative receipts and permissionless post-expiry customer reclaim.

## 2. On-Chain Trust Chain (`AppEntrypoint.sol` + Vite SRI + `stax://`)

```text
Authenticated L1 Finality -> Verified Base State Root -> AppEntrypoint.sol (creator, app, version)
                                                              |
Untrusted Mirrors (HTTPS CDN, IPFS, Arweave, Local Cache) -> Host Verifier (SHA-384 / SHA-256)
                                                              |
Exact stax.json Closed Resource Map + Strict CSP -> Isolated Per-Release View Origin
```

### Hard Invariants
- **Append-only mirrors, immutable pin:** Once `(creator, appName, appVersion)` registers `integrity` in `AppEntrypoint.sol`, it can NEVER be overwritten. Creators may only append additional mirror URIs (`sources[]`) or update `mutableData` (e.g., signaling a newer version).
- **Explicit upgrades only:** Each installed app pins its exact release digest. Updating to a new version displays publisher, old vs new digest, capability diffs, and storage migration, requiring explicit user consent. Grants bind to `(user, appId, releaseDigest, service, operation, scope)` so old grants never carry over silently.
- **Zero click-through hard fail:** Three distinct error screens (`RESOLUTION_FAILED`, `MANIFEST_INVALID`, `INTEGRITY_MISMATCH`) with NO "Proceed anyway" button.
- **MVP renderer lockdown:** Service Workers are disabled in MVP (offline content serves strictly from the host's verified store); each release gets its own origin/partition; inline scripts, `eval`, executable `blob:`/`data:` URLs, and arbitrary renderer networking are blocked.
- **Honest trust boundary:** Hosted web previews at `stack.tevm.sh` inherit HTTPS bootstrap trust (clearly badged as trusted convenience). Local-first **Stax Desktop** (Electrobun `stax://`) enforces the full trustless chain with zero trust in any CDN or HTTPS server.

## 3. Runtime Dynamic Data Without Breaking Immutability

**Rule:** Commit the code that interprets data and the exact operations it may request inside the immutable manifest. Let only inert values change at runtime.

- **Disabled direct networking:** Renderer CSP blocks direct `fetch`, images, forms, and sockets to external origins (a JS-patched `fetch()` alone is insufficient).
- **Host Typed Data Broker:** Every dynamic read/write goes through named broker operations declared with schema digests in `stax.json`:
  - *Base Indexer reads:* e.g. `positions.list(account, cursor)` returning rows stamped with `{ source, blockHash, generation, finality, observedAt }`. Financial actions still require a verified ZEVM read at the referenced block.
  - *Per-App Local Storage:* e.g. `preferences.get(key)` / `draft.put(id, expectedRev, value)` scoped strictly by host-authenticated `(user, appId)` in the dedicated OPFS/SQLite Storage Worker.
  - *Approved External APIs:* e.g. `quote.read(pair, amount)` pinned to a fixed HTTPS endpoint template, HTTP method, response schema, byte cap, and timeout. Broker strips ambient cookies, denies redirects and private/link-local IPs, and returns strictly inert schema-validated JSON.
- **No executable sinks:** Returned data is rendered strictly as text or routed through closed enums in pinned code — never injected as raw HTML, SVG, CSS, WASM, or dynamic module URLs.

## 4. Formal Verification & Fuzzing Matrix (Table Stakes)

| Layer | Proof / Harness | Invariants Enforced |
| --- | --- | --- |
| **Lean 4 (`formal/`, 0 `sorry`)** | `Integrity.lean`, `Capabilities.lean`, `BillingVault.lean` | Any tampered byte or unlisted path hard-fails; `personOnly` flows are mathematically unreachable by `Trigger.agent`; granted capabilities stay within `manifest ∩ userApproved`; 3-bucket `(free, reserved, claimable)` billing vault conserves total value across `deposit`/`withdraw`/`openReservation`/`settleCumulative`/`closeReservation`, bounds withdrawals strictly to `free`, enforces monotonic cap-bounded settlement with zero-delta equal replay, and guarantees permissionless post-expiry reclaim without interfering with other accounts. |
| **Foundry Fuzz (`contracts/`)** | `AppEntrypoint.t.sol`, `StaxBillingVault.t.sol` | Version immutability, creator-only mirror appends, exact-transfer multi-asset Base USDC + ETH deposits (fee-on-transfer rejected), 3-bucket `free + reserved + claimableFees` solvency conservation, monotonic cumulative settlement with idempotent replay and cap enforcement, withdrawal race safety, permissionless post-expiry reclaim, and ETH + ERC-20 reentrancy protection. |
| **Effect & Property Fuzz** | `@smthrs/fuzz` (`FuzzSimulation`) + `fast-check` + 1-bit SRI tamper fuzzer | Preemptive fiber concurrency races, 1-bit mutation across HTML/JS/CSS/WASM, stateful EVM fork isolation, QuickJS primitive-only boundary, OPFS crash/reorg replay equivalence. |
| **Uphill Backpressure** | `.agents/uphill/uphill.yaml` | Continuous Lighthouse-style scoring across Verification, Security, Correctness, Footprint, Documentation, and Factory compliance. |
