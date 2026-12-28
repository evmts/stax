# Formal Verification, Fuzzing and Uphill Quality

Stax treats formal verification, stateful fuzzing, differential oracles, and continuous Lighthouse backpressure as table stakes. Every core state machine has a machine-checked Lean 4 specification alongside Foundry invariants, property tests, and Uphill quality gates.

```mermaid
flowchart TB
  subgraph Pyramid["Stax Verification Pyramid"]
    Lean["Layer 1: Lean 4 Proofs (formal/StaxFormal/*.lean)\nIntegrity · Capabilities · BillingVault · NodeRouter\nSyncJournal · McpAuth · Wallet · NonVacuity\n0 sorrys, axiom audit, Z3 SMT suite with source pins"]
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

All formal proofs compile under Lean 4.35.0 (`formal/lean-toolchain`) with **zero `sorry` placeholders** and `-DwarningAsError=true` (241 named theorems across 10 modules). `formal/AuditAxioms.lean` then walks all 625 theorem constants and fails if any proof depends on an axiom other than `propext`, `Classical.choice` or `Quot.sound`, which also rejects `sorry` and `native_decide`. Run the full formal check with:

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
| `StaxFormal.Wallet` | `@stax/services` (`WalletService`) | `approve_ok_requires_verified_simulation`, `approve_agent_never_ok`, `sign_agent_never_ok`, `sign_ok_requires_recorded_approval`, `approve_then_sign_bounded_by_receipt`, `opaqueRawSign_always_refused` |
| `StaxFormal.ReservationBacking` | `StaxBillingVault.sol` | Every reachable vault state keeps both reserved balances equal to the open reservations' unsettled remainders (`trace_backed`), so an expired reservation can always be reclaimed (`reachable_reclaim_succeeds`) |
| `StaxFormal.PracticeMath` | `@stax/host` (`practice-math.ts`) | `empty_pool`, `positive_denominator`, `exact_rounding`, `reserve_never_drained` |
| `StaxFormal.NonVacuity` | All modules | Concrete witnesses closed by `decide`: every success path the safety theorems mention is reachable, and each refusal path refuses a concrete hostile input |

## 2. Native `stax-oracle` Differential Fuzzing

Lean 4 functions in `formal/StaxFormal/` are pure executable definitions (`verifyManifest`, `verifyResource`, `authorize`, `settleCumulative`, `closeReservation`, `routeNodeRead`). Compiling an executable Lean differential oracle (`formal/.lake/build/bin/stax-oracle`) lets property fuzzers generate random transition sequences, feed identical JSON inputs to both the TypeScript/Solidity runtime and the Lean oracle, and assert exact result parity across every step:

```bash
bun run test:oracle
```

`fuzz/lean-oracle.fuzz.test.ts` extends the oracle to the wallet. It drives the production `WalletService` and `StaxFormal.Wallet` through 16,305 randomized approve, sign, direct-sign, capability and sync-fencing transitions and requires the same typed refusal, approval id and expiry on every one. Zero discrepancies are tolerated.

`.agents/uphill/metrics/verification.mjs` checks `formal/.lake/build/bin/stax-oracle` whenever an oracle target is declared in `formal/lakefile.toml` and verifies zero `sorry`s across every `.lean` module.

## 3. Z3 SMT Suite with Production Source Pins (`verify/smt/`)

`verify/smt/proofs/` holds 16 hand-written SMT-LIB2 theorems. Each file asserts its hypotheses, then the negation of its claim, so Z3 must answer `unsat`. The runner also solves the hypotheses alone and requires `sat`, which rules out a proof that only holds because its hypotheses contradict each other.

```bash
bun run test:smt
```

| Theorem group | Production target | What Z3 proves |
| --- | --- | --- |
| `vault_*` (6) | `StaxBillingVault.sol` | Open, settle, close, withdraw and fee claims conserve the three buckets with no checked-arithmetic revert, settlement is replay-safe and path-independent, and a payer can reclaim only after the operator's claim window |
| `capabilities_intersection_least_privilege` | `intersectCapabilities`, `requireCapability` | The effective set is a subset of manifest and grant, revocation removes exactly one capability, narrowing never widens |
| `mcp_auth_*` (3) | `sanitizeMcpScopes`, `delegateToken`, `verifyBearer` | `person:only` never survives, delegation never widens scopes, lifetime or depth, a revoked or expired token never verifies |
| `node_router_*` (2) | `routeNodeRead` | Fork-local and mutable reads never reach `upstream_rpc`, and a cache answer always comes from the tier valid for that read |
| `sync_fencing_*` (2) | `applyFencedEvent` | Accepted events strictly advance the cursor, and a redelivered or stale event is refused |
| `wallet_signature_bounded_by_simulation_expiry` | `makeMemoryWalletService` | No signature after the envelope or its simulation receipt expires, whatever expiry the caller claims |

`verify/smt/model_pins.json` stores the SHA-256 of the exact source text of all 18 modeled functions and of every proof file. Editing one character of a pinned function fails `python3 verify/smt/run_smt_suite.py --check` until a person reviews the model and runs `--update-pins`. `--self-test` proves that the gate fails closed: a mutated pin, a false claim, contradictory hypotheses, a missing marker and a malformed query are all rejected.

## 4. Zero-Drift Safety Audit (`SAFETY.md`)

`scripts/check-safety-audit.py` scans production TypeScript and Solidity for security boundary operations: typed refusals, `throw`, authorization calls, trigger checks, hashing, HMAC signing, randomness, outbound fetch, dynamic code execution, SQL, state writes on grant and token stores, and in Solidity every revert, external call, modifier and storage write. It groups them by `(file, scope)` into exact count signatures and compares them with the registry in `SAFETY.md`.

```bash
bun run check:safety
```

The registry audits 199 scopes and 850 operations. Adding one external call or removing one refusal changes a signature and fails CI until the row is audited again. Every row names its proof artifacts by tier (`[FV]`, `[FUZZ]`, `[TEST]`) and carries a written safety argument.

## 5. Seeded Model-Based and Adversarial Fuzzing (`fuzz/`)

```bash
bun run fuzz
STAX_FUZZ_SEED=12345 STAX_FUZZ_SCALE=20 bun run fuzz
```

| Suite | Method | Vectors at scale 1 |
| --- | --- | ---: |
| `wallet.fuzz.test.ts` | Stateful sessions with named fault injection. Every faulted call must be refused and every clean call must succeed | 8,550 |
| `mcp-auth.fuzz.test.ts` | Reference model for mint, redeem, delegate, verify and revoke, plus a tiny-store eviction campaign | 37,248 |
| `capabilities.fuzz.test.ts` | Set model for capability intersection and a broker grant lifecycle model with a recording transport | 8,189 |
| `sync-journal.fuzz.test.ts` | Fencing predicate, SQLite journal model with reorg rollback and checkpoints, hostile payloads | 20,275 |
| `simulator.fuzz.test.ts` | Trace simulator invariants, ABI round trips and hostile calldata, node model, router table | 11,035 |
| `boundary-parsers.fuzz.test.ts` | SSRF bypass classes, single-bit SRI tampering, HTML and JS scanner bypasses, JSON boundary limits | 19,983 |
| `lean-oracle.fuzz.test.ts` | Production TypeScript against the Lean 4 models | 16,305 |

Every suite is deterministic for a seed and prints `[stax-fuzz] <suite> vectors=<n> seed=<seed>`. `.github/workflows/fuzz.yml` runs the default seed on every push and a fresh seed at 20x scale every night.

## 6. Foundry Unit, Fuzz and Stateful Handler Invariants

Contract suites live under `contracts/test/` and compile with `solc 0.8.28`, `via_ir = true`, and `fuzz.runs = 256` (`contracts/foundry.toml`, 31 tests including 6 stateless fuzz functions and 6 stateful invariants):

```bash
bun run test:contracts
```

Stateful handler invariant suites verify properties across arbitrary randomized multi-actor call sequences:

| Suite | Invariant Functions |
| --- | --- |
| `contracts/test/AppEntrypointInvariant.t.sol` | `invariant_immutabilityAndMonotonicSources`, `invariant_enumerableReleaseHistoryMonotonic`, `invariant_nonCreatorNeverModifiesApp` |
| `contracts/test/StaxBillingVaultInvariant.t.sol` | `invariant_ethThreeBucketConservation`, `invariant_usdcThreeBucketConservation`, `invariant_noReservationSettledAboveMax` |

Stateless fuzz suites (`AppEntrypoint.t.sol` and `StaxBillingVault.t.sol`) additionally verify fee-on-transfer ERC-20 rejection, ETH and ERC-20 reentrancy protection, withdrawal bounds, and permissionless post-expiry reclaim.

## 7. Effect, Property and 1-Bit SRI Tamper Fuzzing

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

## 8. Parity Benchmark with a Zero-Tolerance Correctness Gate

```bash
bun run bench:parity
```

`benchmarks/parity-bench.mjs` measures 8 production functions. Each one has an independent reference in the benchmark file: `node:crypto` for digests and HMACs, a decision table for the router, a set model for capabilities and scopes, a predicate for sync fencing. Every input runs through both before any timing, and the outputs produced inside the timed loops are compared again. One mismatch fails the run. The measured run made 288,072 parity checks with 0 mismatches.

Timing is reported and never gated here. `warm` is the per-operation time of one batch in a JIT-warm process. `cold` is the first call in a fresh process. Warm and cold samples are interleaved round by round, and each series reports min, median, p95, p99 and IQR.

## 9. Benchmarks and 6-Category Uphill Lighthouse Backpressure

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
| Formal Verification | `.agents/uphill/metrics/verification.mjs` | Lean module count, theorem count, `0 sorry`, native `stax-oracle` (when declared), Foundry fuzz and invariant count, SMT source pins, SMT theorem count, `SAFETY.md` zero drift, seeded fuzz suite count |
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
- [Security Boundary Audit](../SAFETY.md)
