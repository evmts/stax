# Trustless Apps and Hard-Fail SRI

Stax pins every application release to an immutable Base on-chain digest in `AppEntrypoint.sol`, seals Vite outputs with W3C Subresource Integrity via `@stax/integrity`, and enforces zero-bypass verification before a single byte executes.

```mermaid
flowchart TB
  L1["Ethereum L1 Finality -> Base State Root"]
  Entry["AppEntrypoint.sol on Base\n(creator, appName, appVersion) ->\nintegrity + manifestIntegrity + sources[]"]
  Mirrors["Untrusted Mirrors\nHTTPS CDN, IPFS, Arweave, Local Cache"]
  Verifier["@stax/integrity Hard-Fail Verifier\nverifyManifest() + verifyResourceBytes()\nSHA-384 / SHA-256 / SHA-512 via Web Crypto"]
  Block["Hard-Fail Block Screen\nRESOLUTION_FAILED\nMANIFEST_INVALID\nINTEGRITY_MISMATCH\n(Zero Proceed Button)"]
  View["Isolated Per-Release Origin\nClosed Resource Map + Strict CSP\nNo Direct Renderer Fetch"]
  Broker["Host Typed Data Broker\nBase Indexer · Scoped OPFS · Approved HTTPS"]

  L1 --> Entry
  Entry --> Verifier
  Mirrors --> Verifier
  Verifier -- "Any mismatch or unlisted path" --> Block
  Verifier -- "Exact byte match" --> View
  View <-- "Schema-validated inert JSON only" --> Broker
```

## 1. On-Chain Anchor: `AppEntrypoint.sol` on Base

`contracts/src/AppEntrypoint.sol` maps each `(creator, appName, appVersion)` tuple to a deterministic key `keccak256(abi.encode(creator, appName, appVersion))`.

Core contract guarantees:
- **Permanent digest immutability:** Once `registerApp(...)` succeeds, `integrity` and `manifestIntegrity` can never be overwritten. Attempting to re-register the same version reverts with `AppAlreadyRegistered`.
- **Append-only mirrors and bounded fields:** Only `record.creator` can call `appendSources(appKey, newSources)` up to `MAX_SOURCES` (64). Duplicate or empty URIs revert with `DuplicateSource` or `EmptySource`, and oversized metadata reverts with `FieldTooLarge` (`MAX_NAME_BYTES = 128`, `MAX_VERSION_BYTES = 64`, `MAX_SOURCE_BYTES = 512`, `MAX_DATA_BYTES = 16384`).
- **Enumerable release history:** Every `(creator, appName)` tracks monotonic release keys readable through `releaseCount`, `getReleaseKeyAt`, `getReleaseAt`, and `getSourceAt`.
- **Non-breaking advisories:** Only `record.creator` can call `updateMutableData(appKey, newMutableData)` to announce newer releases without altering existing pinned bytes.
- **Strict SRI format validation:** Both `integrity` and `manifestIntegrity` must pass `_isValidSri` requiring exact canonical `sha256-` (51 chars), `sha384-` (71 chars), or `sha512-` (95 chars) base64 digests with strict padding placement.

```solidity
bytes32 appKey = entrypoint.registerApp(
  "base-swap",
  "0.1.0",
  "sha384-<entrypoint-digest>",
  "sha384-<canonical-manifest-digest>",
  sources,
  immutableMetadata,
  mutableAdvisory
);
```

## 2. Sealing Builds with `@stax/integrity/vite`

Attach `staxIntegrityVitePlugin` in `vite.config.ts` to seal every production build automatically on `closeBundle`:

```ts
import { defineConfig } from "vite"
import { staxIntegrityVitePlugin } from "@stax/integrity/vite"

export default defineConfig({
  plugins: [
    staxIntegrityVitePlugin({
      appName: "base-swap",
      appVersion: "0.1.0",
      creator: "0x1111111111111111111111111111111111111111",
      capabilities: ["wallet:read", "wallet:sign", "node:read", "explorer:read"],
      sources: ["https://stack.tevm.sh/apps/base-swap/0.1.0/"]
    })
  ],
  build: {
    cssCodeSplit: false,
    target: "es2022",
    assetsInlineLimit: 0
  }
})
```

During `sealDistDirectory(outDir, options)`:
1. Every emitted file in `dist/` is walked with symlink refusal and hashed with Web Crypto `computeSri(bytes, "sha384")` (or `sha256` / `sha512`).
2. `sealHtml` injects `integrity` and `crossorigin="anonymous"` on every `<script src>` and `<link rel="stylesheet|modulepreload|preload">`.
3. Any inline `<script>`, duplicate critical attribute, external non-same-origin URL, external JS/MJS module specifier (`http:`, `https:`, `//`, `data:`), or unlinked emitted stylesheet throws and aborts the build.
4. A sealed `<script type="importmap" data-stax-sri>` pins every emitted JS module.
5. `sealManifest` re-hashes the sealed `/index.html`, builds the canonical sorted `AppManifest`, computes `manifestIntegrity`, and writes deterministic `dist/stax.json`.

### Sealed `stax.json` Schema

```json
{
  "schemaVersion": 1,
  "appName": "stax-host",
  "appVersion": "0.1.0",
  "entrypoint": "/index.html",
  "resources": {
    "/assets/index-BnAS_sP2.js": "sha384-...",
    "/assets/style-CnHMzgMe.css": "sha384-...",
    "/index.html": "sha384-..."
  },
  "capabilities": [
    "explorer:read",
    "mcp:invoke",
    "node:fork",
    "node:read",
    "sync:room",
    "vfs:read",
    "vfs:write",
    "wallet:read",
    "wallet:sign"
  ],
  "sources": ["https://stack.tevm.sh/"]
}
```

## 3. Hard-Fail Verification API and Block UX

`@stax/integrity` exposes two Effect verification functions with zero soft-fail or bypass flags:

```ts
import { Effect } from "effect"
import type { AppManifest, EthAddress } from "@stax/core"
import { verifyManifest, verifyResourceBytes } from "@stax/integrity"

const loadVerifiedAsset = (
  manifest: AppManifest,
  expectedAppName: string,
  expectedManifestDigest: string,
  expectedCreator: EthAddress,
  expectedAppVersion: string,
  path: string,
  bytes: Uint8Array
) =>
  Effect.gen(function* () {
    const verifiedManifest = yield* verifyManifest(
      manifest,
      expectedAppName,
      expectedManifestDigest,
      { expectedCreator, expectedAppVersion }
    )
    return yield* verifyResourceBytes(verifiedManifest, path, bytes)
  })
```

The verifier fails with typed `Data.TaggedError` failures mapped directly to three distinct host block screens:

| Error Condition | Tagged Error | Host Block Screen |
| --- | --- | --- |
| Cannot resolve Base `AppEntrypoint` or mirrors | `NodeReadError` / `BundleNotFound` | `RESOLUTION_FAILED` |
| Self-claimed `appName` or canonical `manifestIntegrity` mismatch, or missing entrypoint | `SelfClaimMismatchError` / `UnlistedResourceError` | `MANIFEST_INVALID` |
| Fetched or cached bytes differ by even 1 bit from `manifest.resources[path]` | `IntegrityMismatchError` | `INTEGRITY_MISMATCH` |

None of these screens include a "Proceed anyway" button. In Electrobun Desktop (`apps/desktop/src/bun/main.ts`), `resolveStaxSchemeUri` returns HTTP 403 with `x-stax-verified: false` on any failure, and Service Workers are disabled in MVP so stale workers can never intercept `stax://` delivery.

## 4. Explicit Version Pinning and Capability Scoping

Every installed app stays pinned to its exact `stax://<creator>/<appName>@<version>` digest. Creators signal updates through `mutableData`, and users review publisher identity, old vs new manifest digests, and capability diffs before consenting to an upgrade.

Capability grants bind to the release and strictly obey `manifest ∩ userGrant` via `intersectCapabilities` in `@stax/services`. Upgrading a release never carries over broader capabilities silently.

## 5. Runtime Dynamic Data Broker

Immutable app bytes do not force static user experiences. Stax separates **code that interprets data** (pinned in `stax.json`) from **inert runtime values** fetched through the Host Typed Data Broker.

1. **No direct renderer networking:** Strict CSP (`default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`) prevents renderer code from calling external origins directly.
2. **Named typed broker operations:** Apps request declared broker endpoints:
   - **Base Indexer reads:** Return rows stamped with `{ source, blockHash, generation, finality, observedAt }`. Financial actions still require a verified local ZEVM read at the referenced block.
   - **Scoped local storage:** Per-app OPFS/SQLite reads and writes isolated by host-authenticated `(user, appId)`.
   - **Approved external HTTPS APIs:** Fixed URL template, HTTP method, response schema, byte cap, and timeout. The broker strips ambient cookies, refuses redirects and private/link-local IPs, and returns strictly validated inert JSON.
3. **Zero executable sinks:** Returned values render strictly as text or route through closed enums inside pinned code. They are never injected as raw HTML, SVG, CSS, WASM, or dynamic module URLs.

## Related Guides

- [Quickstart](./quickstart.md)
- [Effect Services, EIP-6963 & v1.1 Channels](./effect-services.md)
- [Formal Verification & Uphill Quality](./formal-verification.md)
- [Integrity & Security Architecture Wiki](../wiki/Integrity-and-Security.md)
