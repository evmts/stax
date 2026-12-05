---
lifecycle: evergreen
owner: Chief Architect
depends_on:
  - WORKSPACE.ts
  - PACKAGE.ts
  - packages/core/src/index.ts
  - packages/services/src/index.ts
  - packages/node/src/index.ts
  - apps/host/src/index.ts
  - apps/desktop/src/bun/main.ts
  - infra/alchemy.run.ts
verified: 2026-12-05
---

# Stax Architecture

## 1. System Topology

```mermaid
flowchart TB
  subgraph Clients["Clients (Zero Frontend Divergence via Pure DI)"]
    Web["Web Host (stack.tevm.sh)\n@effect/ui + Paper Theme\nTrusted Convenience"]
    Desktop["Stax Desktop (Electrobun)\nSame @effect/ui Core + stax:// Scheme\nTrustless Local-First"]
    Agent["BYOA Coding Agents\nClaude Code · Codex · Antigravity"]
  end

  subgraph Core["Universal Effect 4 + Stock VibeLang Core (Zero node:*/bun:*)"]
    UI["@stax/host (@effect/ui)"]
    MCP["@stax/mcp (Code-Mode QuickJS run)"]
    Integrity["@stax/integrity (Vite SRI + Hard-Fail Verifier)"]
    Services["@stax/services (EIP-6963 Registry · Wallet · Explorer · VFS · Sync · Channel Seams)"]
    Node["@stax/node (@tevm/effect + voltaire-effect Unified Layer)"]
    Ont["@stax/core (Branded Schemas & Ontologies)"]
  end

  subgraph Hosts["Swappable Platform Effect Layers"]
    Local["Local Electrobun / Bun Layer\nNative ZEVM N-API · OS Keychain Signer\nLocal SQLite · Local jj Workspace"]
    Cloud["Hosted Alchemy Cloudflare Layer\nWorkers · SyncRoom DO · R2 · Remote CAS\nStaxBillingVault Metering · iron-proxy"]
  end

  subgraph Chain["Base On-Chain Anchors"]
    Entry["AppEntrypoint.sol\nImmutable SRI + Append-Only Mirrors"]
    Vault["StaxBillingVault.sol\nPrepaid Usage Escrow"]
  end

  Web --> UI
  Desktop --> UI
  Agent --> MCP
  UI --> Services
  MCP --> Services
  Services --> Integrity
  Services --> Node
  Services --> Ont
  Node --> Local
  Node --> Cloud
  Integrity --> Entry
  Cloud --> Vault
```

## 2. Hard Architectural Invariants

1. **Everything Is Effect 4 + Stock VibeLang:** Zero hidden throws (`EK0403`), typed error unions everywhere, `Effect.provide` once at the program boundary (`apps/host`, `apps/desktop`, `infra/alchemy.run.ts`).
2. **Strict Host-Injection Purity:** Packages under `packages/*` NEVER import `node:*`, `bun:*`, DOM globals, or `window.__electrobun`. Platform capabilities (FS, SQLite, Keychain, ZEVM N-API vs WASM, Cloudflare DO/R2) inject strictly via Effect `Layer`s.
3. **Dual Native Transport (UI + Code-Mode MCP):** Every capability is registered once as a typed Flow with a trigger axis (`user | agent | both`). Humans invoke it via chat, `/` palette, or deterministic buttons; agents invoke it via QuickJS Code-Mode `await ctx.call(flow, input)`. Flows with `personOnly: true` are mathematically stripped from agent catalogs and refused in runtime code (proved in `formal/StaxFormal/Capabilities.lean`).
4. **Trust Boundary Separation:**
   - **Hosted (`stack.tevm.sh`):** Clearly labeled trusted convenience running on Cloudflare Workers/DOs via Alchemy-Effect.
   - **Local-First (Stax Desktop / CLI):** Trustless. Fetches app bytes from any untrusted mirror, verifies SHA-384/SHA-256 against Base `AppEntrypoint.sol` via ZEVM Light Client, isolates keys in OS Keychain / Bun signer subprocess, and simulates every tx locally in ZEVM before signing.
5. **Private Infra Layer Separation (`deploys-iac-private-layer`):** Public `infra/alchemy.run.ts` contains zero account IDs, custom domains, or secrets. Private deployment configs plug in via a typed `DeploymentConfig` Effect `Context.Service`.
6. **Bazel-Like Build Graph & Recursive Ownership:** `WORKSPACE.ts` + per-package `PACKAGE.ts` declare exact inputs, outputs, owners, and verification targets (`//:lint`, `//:graph`, `//:contracts`, `//:formal`, `//:uphill`, `//:docs-check`, `//:secret-scan`).
