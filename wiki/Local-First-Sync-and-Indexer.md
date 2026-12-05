---
lifecycle: evergreen
owner: Services & Sync Owner
depends_on:
  - packages/services/src/index.ts
  - packages/node/src/index.ts
verified: 2026-12-05
---

# Local-First Sync and Indexer-as-Node Architecture

Stax treats every backend data service — including blockchain indexers — as local-first node software with pluggable consensus syncing cleanly into browser and desktop SQLite.

## 1. Local Client Kernel (Browser OPFS SQLite + Electrobun SQLite)

Synthesized from `~/state-architecture-research`, `~/smithers/packages/smithers/flows/sync`, and `~/sfs`:
- **Single Pure Projector:** One pure Effect reducer (`State + Event -> NextState`) drives live execution, offline replay, cache rebuilds, and differential verification.
- **Atomic Event + View + Head Commits:** Accepted inputs, materialized rows, and cursor head commit atomically in SQLite. Corrupt caches rebuild from authoritative history; invalid authoritative history is hard-refused.
- **Sticky Storage Backend:** OPFS SQLite never silently falls back to stale `localStorage` on open failure. Multi-tab access enforces an explicit single-writer leader lease (`WebLock` / SharedWorker) or CAS expected-version predicates.
- **Browser Virtual FS (`sfs_core.wasm`):** 8.7 KB `SFS1` content-addressed manifest + CoW overlay kernel provides POSIX-like local file semantics inside browsers without shipping Node globals.

## 2. Pluggable Sync & Consensus (ElectricSQL Reference + Effect Streams)

- **ElectricSQL as canonical read-shape reference (`@smthrs/effect-electric`):** Shape-based incremental replication from Postgres/PGlite into local SQLite collections with durable IndexedDB outbox for writes.
- **Pluggable sync transport seam:** `@stax/services`'s `SyncService` decouples app projections from transport so apps can run on ElectricSQL shapes, `@smthrs/sync` Effect streams, or per-user Cloudflare Durable Object SQLite rooms without changing domain code.
- **Rewind & Reorg Fencing:** Every sync frame carries `(cursor, generation)`. On chain reorg or journal rewind, `generation` increments atomically so followers explicitly reconcile or rollback rather than silently corrupting local state.
- **CRDT Collaborative Docs:** Obsidian-compatible wikis and collaborative documents sync via Yjs + durable pending-update outbox with causal server CAS confirmation.

## 3. Indexer-as-a-Node (4-Tier Architecture From `~/explorer` & `~/ponderz`)

| Tier | Component | Role & Invariant |
| --- | --- | --- |
| **Tier 0a** | Local `FastLRU` Cache | Separates `immutable` finalized blocks/bytecode (survives epoch advance) from `mutable` head balances/nonces (wiped atomically on epoch advance). |
| **Tier 0b** | Client/Edge WASM Fork Overlay (`zevm-call.wasm`) | Pre-warms via `eth_createAccessList`; `routeNodeRead` proves live state never leaks into active forks. |
| **Tier 1** | Content-Addressed Object Archive (R2 / IPFS) | Stores immutable contract bytecode, Sourcify ABIs, and gzipped NDJSON block chunks before indexing commits. |
| **Tier 2** | Rolling-Window SQLite / D1 Tip Indexer | Fetches receipts **by block hash** (never by number); uses pluggable `Atomic` Effect service (`AtomicD1` batch vs `AtomicSqlite` transaction); rolls back reorgs deterministically via pure `findForkPoint` down to safe/finalized tags. |
