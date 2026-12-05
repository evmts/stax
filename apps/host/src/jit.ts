import { Effect } from "effect"
import type { EthAddress, IntegrityHash } from "@stax/core"
import { sealManifest, verifyManifest, verifyResourceBytes } from "@stax/integrity/verifier"
import { VfsService } from "@stax/services"
import type { HostServices } from "./layers.ts"
import { PRACTICE_ACCOUNT } from "./practice.ts"

const encoder = new TextEncoder()

export interface CustomSwapConfig {
  readonly slippageBps: number
  readonly quickPresets: ReadonlyArray<string>
  readonly defaultAmountEth: string
}

export interface SealedJitAppResult {
  readonly slug: string
  readonly version: string
  readonly creator: EthAddress
  readonly manifestIntegrity: IntegrityHash
  readonly entryIntegrity: IntegrityHash
  readonly staxUri: string
  readonly shareUrl: string
  readonly vfsPath: string
  readonly verifiedFiles: number
}

/** Normalize a human app name into a safe lowercase slug. */
export function sanitizeAppSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return cleaned || "my-swap"
}

/** Generate clean, readable stock `@effect/ui` + `@stax/node` source for a custom JIT swap app. */
export function generateCustomSwapSource(name: string, config: CustomSwapConfig): string {
  const slippagePct = (config.slippageBps / 100).toFixed(config.slippageBps % 100 === 0 ? 1 : 2)
  const presets = config.quickPresets.map((p) => `"${p}"`).join(", ")
  return [
    `// ${name}: JIT Stax app (Effect 4 + @effect/ui + @stax/node)`,
    `import { StaxNode } from "@stax/node"`,
    `import { WalletService } from "@stax/services"`,
    ``,
    `export const appConfig = {`,
    `  name: "${name}",`,
    `  chain: "base",`,
    `  maxSlippageBps: ${config.slippageBps}, // ${slippagePct}%`,
    `  quickAmountsEth: [${presets}],`,
    `  defaultAmountEth: "${config.defaultAmountEth}",`,
    `} as const`,
    ``,
    `export const previewSwap = (amountWei: bigint) =>`,
    `  StaxNode.simulateBeforeSign({ amountWei, maxSlippageBps: appConfig.maxSlippageBps })`,
  ].join("\n")
}

function buildAppHtmlShell(name: string, source: string): string {
  const escaped = source.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>${name}</title></head><body><pre>${escaped}</pre></body></html>`
}

/**
 * Seals a JIT or published app with REAL `@stax/integrity` WebCrypto SHA-384 `sealManifest`,
 * writes its files into the live `@stax/services` `VfsService`, and verifies every file back
 * through `verifyManifest` + `verifyResourceBytes` before returning its immutable `stax://` URI.
 * Optionally checks against an `expectedIntegrity` pin (failing closed on mismatch when opening a share link).
 */
export function sealAndVerifyAppBundle(options: {
  readonly slug: string
  readonly version?: string
  readonly origin: string
  readonly config: CustomSwapConfig
  readonly creator?: EthAddress
  readonly expectedIntegrity?: IntegrityHash
}): Effect.Effect<SealedJitAppResult, { readonly message: string }, HostServices> {
  return Effect.gen(function* () {
    const vfs = yield* VfsService
    const slug = sanitizeAppSlug(options.slug)
    const version = options.version ?? "0.1.0"
    const creator = options.creator ?? PRACTICE_ACCOUNT
    const source = generateCustomSwapSource(slug, options.config)
    const html = buildAppHtmlShell(slug, source)

    const sourceBytes = encoder.encode(source)
    const htmlBytes = encoder.encode(html)
    const canonicalSourceRef = `stax://${creator}/${slug}@${version}`

    const sealed = yield* Effect.promise(() =>
      sealManifest(
        {
          "/index.html": htmlBytes,
          "/app.ts": sourceBytes,
        },
        {
          appName: slug,
          appVersion: version,
          creator,
          capabilities: ["node:read", "node:fork", "wallet:read", "wallet:sign"],
          sources: [canonicalSourceRef],
        },
      ),
    )

    const expectedPin = options.expectedIntegrity ?? sealed.manifestIntegrity

    // Verify manifest & every single resource byte through real @stax/integrity hard-fail verifier
    const verifiedManifest = yield* verifyManifest(sealed.manifest, slug, expectedPin, {
      expectedCreator: creator,
      expectedAppVersion: version,
    }).pipe(
      Effect.mapError((err) => ({
        message:
          err._tag === "IntegrityMismatchError"
            ? `Expected ${expectedPin}, computed ${sealed.manifestIntegrity}`
            : `${err._tag}`,
      })),
    )

    yield* verifyResourceBytes(verifiedManifest, "/index.html", htmlBytes).pipe(
      Effect.mapError((err) => ({ message: `${err._tag}` })),
    )
    yield* verifyResourceBytes(verifiedManifest, "/app.ts", sourceBytes).pipe(
      Effect.mapError((err) => ({ message: `${err._tag}` })),
    )

    // Persist sealed manifest & files into local VfsService
    const vfsDir = `/apps/${slug}@${version}`
    yield* vfs.writeFile(`${vfsDir}/stax.json`, encoder.encode(sealed.manifestJson)).pipe(
      Effect.mapError((err) => ({ message: err.reason })),
    )
    yield* vfs.writeFile(`${vfsDir}/index.html`, htmlBytes).pipe(
      Effect.mapError((err) => ({ message: err.reason })),
    )
    yield* vfs.writeFile(`${vfsDir}/app.ts`, sourceBytes).pipe(
      Effect.mapError((err) => ({ message: err.reason })),
    )

    const staxUri = `stax://${creator}/${slug}@${version}?integrity=${encodeURIComponent(sealed.manifestIntegrity)}`
    const shareUrl = `${options.origin}/#app=${encodeURIComponent(slug)}&slippage=${options.config.slippageBps}&amount=${encodeURIComponent(options.config.defaultAmountEth)}&integrity=${encodeURIComponent(sealed.manifestIntegrity)}`

    return {
      slug,
      version,
      creator,
      manifestIntegrity: sealed.manifestIntegrity,
      entryIntegrity: sealed.manifest.resources["/index.html"]!,
      staxUri,
      shareUrl,
      vfsPath: vfsDir,
      verifiedFiles: Object.keys(sealed.manifest.resources).length,
    }
  })
}
