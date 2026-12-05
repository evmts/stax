# Formal Verification, Fuzzing and Uphill Quality

Stax treats formal verification, stateful fuzzing, differential oracles, and continuous Lighthouse backpressure as table stakes. Every core state machine has a machine-checked Lean 4 specification alongside Foundry invariants, property tests, and Uphill quality gates.

```mermaid
flowchart TB
  subgraph Pyramid["Stax Verification Pyramid"]
    Lean["Layer 1: Lean 4 Proofs (formal/StaxFormal/*.lean)\nIntegrity · Capabilities · BillingVault\nNodeRouter · SyncJournal · McpAuth\n0 sorrys verified by lake build"]
    Oracle["Layer 2: Native Differential Oracle (stax-oracle)\nCompares TS/Solidity implementations\nagainst executable Lean 4 state machines"]
    Foundry["Layer 3: Foundry Unit, Fuzz & Stateful Invariants\nAppEntrypoint + StaxBillingVault\n256+ fuzz runs + handler invariants"]
    Fuzz["Layer 4: Effect & Property Fuzz (@smthrs/fuzz + Bun)\n1-bit SRI tamper fuzz (256 iterations)\nAppId, fork isolation, capability subset properties"]
    Bench["Layer 5: Real Performance & Gzip Benchmarks\nbenchmarks/bench.mjs -> benchmarks/latest.json\nNon-zero exit on budget regression"]
    Uphill["Layer 6: 6-Category Uphill Lighthouse Suite\nscripts/build-audit-report.mjs\napps/host/public/audit/report.{json,html}"]
  end

  Lean --> Oracle
  Oracle --> Foundry
  Foundry --> Fuzz
  Fuzz --> Bench
  Bench --> Uphill
```

## 1. Lean 4 Formal Proof Architecture (`formal/StaxFormal/`)

All formal proofs compile under Lean 4.32 (`formal/lean-toolchain`) with **zero `sorry` placeholders** and `-DwarningAsError=true` (115 named theorems across 6 modules). Run the full formal check with:

```bash
bun run test:formal
```

| Lean Module | Production Target | Key Machine-Checked Invariants |
| --- | --- | --- |
| `StaxFormal.Integrity` | `@stax/integrity` | `verifyManifest_ok_iff`, `verifyResource_ok_iff`, `verifyResource_injective_unique`, `tampered_bytes_rejected`, `insert_verified_preserves_cache_sound`, `cached_bytes_unique_under_injective_hash`, `insertAllVerified_preserves_cache_sound`, `insertAllVerified_fails_if_any_entry_fails` |
| `StaxFormal.Capabilities` | `@stax/services`, `@stax/mcp` | `personOnly_rejects_agent`, `user_always_authorized`, `intersect_mem_iff` (`manifest ∩ userApproved`), `revoke_removes_capability` |
| `StaxFormal.BillingVault` | `StaxBillingVault.sol` | `deposit_conserves_three_buckets`, `withdraw_never_touches_reserved_or_claimable`, `openReservation_conserves_three_buckets`, `settleCumulative_succeeds_then_replay_noop`, `closeReservation_permissionless_reclaim_after_window` |
| `StaxFormal.NodeRouter` | `@stax/node` | Fork reads never leak mutable accounts or post-fork blocks to `upstream_rpc`, immutable bytecode survives epoch advances |
| `StaxFormal.SyncJournal` | `@stax/services` (`SyncService`, `JournalStore`) | Monotonic `(cursor, generation)` fencing rejects stale generations and hash-chain tampering |
| `StaxFormal.McpAuth` | `@stax/mcp` (`McpAuthService`) | Single-use `smotc_` replay rejection, strict scope attenuation on `delegateToken`, `person:only` exclusion |

## 2. Native `stax-oracle` Differential Fuzzing

Lean 4 functions in `formal/StaxFormal/` are pure executable definitions (`verifyManifest`, `verifyResource`, `authorize`, `settleCumulative`, `closeReservation`, `routeNodeRead`). Compiling an executable Lean differential oracle (`formal/.lake/build/bin/stax-oracle`) lets property fuzzers generate random transition sequences, feed identical JSON inputs to both the TypeScript/Solidity runtime and the Lean oracle, and assert exact result parity across every step:

```bash
bun test scripts/diff-oracle.test.ts
```

`.agents/uphill/metrics/verification.mjs` checks `formal/.lake/build/bin/stax-oracle` whenever an oracle target is declared in `formal/lakefile.toml` and verifies zero `sorry`s across every `.lean` module.

## 3. Foundry Unit, Fuzz and Stateful Handler Invariants

Contract suites live under `contracts/test/` and compile with `solc 0.8.28`, `via_ir = true`, and `fuzz.runs = 256` (`contracts/foundry.toml`, 33 tests including 6 stateless fuzz functions and 6 stateful invariants):

```bash
bun run test:contracts
```

Stateful handler invariant suites verify properties across arbitrary randomized multi-actor call sequences:

| Suite | Invariant Functions |
| --- | --- |
| `contracts/test/AppEntrypointInvariant.t.sol` | `invariant_immutabilityAndMonotonicSources`, `invariant_enumerableReleaseHistoryMonotonic`, `invariant_nonCreatorNeverModifiesApp` |
| `contracts/test/StaxBillingVaultInvariant.t.sol` | `invariant_ethThreeBucketConservation`, `invariant_usdcThreeBucketConservation`, `invariant_noReservationSettledAboveMax` |

Stateless fuzz suites (`AppEntrypoint.t.sol` and `StaxBillingVault.t.sol`) additionally verify fee-on-transfer ERC-20 rejection, ETH and ERC-20 reentrancy protection, withdrawal bounds, and permissionless post-expiry reclaim.

## 4. Effect, Property and 1-Bit SRI Tamper Fuzzing

Run all workspace Bun unit, property, and fuzz suites with:

```bash
bun run test
```

Highlights across workspace packages:
- **`@stax/integrity`:** Flips single bits across HTML, JS, CSS, and WASM buffers over 256 iterations and asserts `verifyResourceBytes` fails with `IntegrityMismatchError` on every single mutation.
- **`@stax/core`:** Round-trips 100 generated valid `AppId` and `stax://` URIs through `parseAppId`, `formatAppId`, and `parseStaxUri`.
- **`@stax/node`:** Property-tests `routeNodeRead` across modes and block ranges to prove zero upstream leaks from active forks.
- **`@stax/services`:** Property-tests `intersectCapabilities` to verify granted capabilities remain strictly inside `manifest ∩ userGrant`.
- **Effect concurrency fuzzing (`@smthrs/fuzz`):** Stax apps test concurrent Effect fibers, sync fencing, and OPFS replay races deterministically under controlled schedules.

## 5. Benchmarks and 6-Category Uphill Lighthouse Backpressure

Stax runs a real performance benchmark suite (`benchmarks/bench.mjs`) against workspace packages and writes `benchmarks/latest.json`, exiting non-zero if any latency, throughput, or gzip footprint budget regresses:

```bash
bun benchmarks/bench.mjs
```

All 6 Lighthouse categories are declared in `.agents/uphill/uphill.yaml` and scored 0 to 100 by `scripts/build-audit-report.mjs`:

```bash
node scripts/build-audit-report.mjs
```

| Category | Metric Script | Core Checks |
| --- | --- | --- |
| Formal Verification | `.agents/uphill/metrics/verification.mjs` | Lean module count, theorem count, `0 sorry`, native `stax-oracle` (when declared), Foundry fuzz and invariant count |
| Build & Correctness | `.agents/uphill/metrics/correctness.mjs` | `vibelang -p tsconfig.json --noEmit`, `check-graph.mjs`, package test ratio, `PACKAGE.ts` completeness, zero TODO markers |
| Testing & Fuzz Depth | `.agents/uphill/metrics/testing.mjs` | Bun unit suites, property/fuzz suites, Foundry contract and invariant tests, Playwright E2E specs, live `bun test` pass |
| Security & Trust | `.agents/uphill/metrics/security.mjs` | Zero secrets, zero hardcoded host paths, zero `@ts-ignore`, hard-fail SRI, `personOnly` enforcement, universal zero `node:*` imports |
| Footprint & Performance | `.agents/uphill/metrics/footprint.mjs` | `apps/host/dist/assets` gzipped size `<= 150 KB`, benchmark latency gates from `benchmarks/latest.json`, source file size hygiene |
| Docs, Wiki & Diagrams | `.agents/uphill/metrics/documentation.mjs` | Zero broken relative links or Obsidian wikilinks, `docs/llms.txt` (`<= 1.5 KiB`) + `docs/llms-full.txt`, Mermaid diagram in every `docs/*.md`, prose hygiene, Mythical History freshness |

The generator emits both `apps/host/public/audit/report.json` (with SHA-256 digest and trust provenance) and a self-contained dark-first Paper-themed `apps/host/public/audit/report.html` with a light theme toggle and zero external dependencies.

## Related Guides

- [Quickstart](./quickstart.md)
- [Trustless Apps & Hard-Fail SRI](./trustless-apps.md)
- [Code-Mode MCP Protocol](./code-mode-mcp.md)
- [Base Prepaid Billing Vault](./billing-vault.md)
