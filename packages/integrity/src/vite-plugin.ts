import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import type { Capability, EthAddress, IntegrityHash } from "@stax/core"
import { computeSri, sealManifest, type SealedManifestResult, type SriAlgorithm } from "./verifier.ts"

const TAG_RE = /<(script|link)\b([^>]*)>/gi
const ATTR_RE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const SEAL_MARKER = "data-stax-sri"

function parseAttributes(raw: string): Map<string, string> {
  const attrs = new Map<string, string>()
  for (const [, name, dbl, sgl, bare] of raw.matchAll(ATTR_RE)) {
    attrs.set(name!.toLowerCase(), dbl ?? sgl ?? bare ?? "")
  }
  return attrs
}

function escapeAttr(val: string): string {
  return val.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
}

function formatTag(name: string, attrs: Map<string, string>): string {
  let out = `<${name}`
  for (const [k, v] of attrs) {
    out += v === "" ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`
  }
  return `${out}>`
}

function requirePin(ref: string, pins: Readonly<Record<string, IntegrityHash>>): IntegrityHash {
  if (!ref.startsWith("/") || ref.startsWith("//") || /[?#]/.test(ref)) {
    throw new Error(`stax-integrity: cannot pin non-same-origin reference ${JSON.stringify(ref)}`)
  }
  const pin = pins[ref]
  if (!pin) {
    throw new Error(`stax-integrity: referenced asset ${ref} was not emitted in dist/`)
  }
  return pin
}

/**
 * Seals an HTML entrypoint by injecting `integrity` and `crossorigin="anonymous"` on every
 * `<script src>` and `<link rel="stylesheet|modulepreload|preload">`, failing hard on inline scripts
 * or unpinned assets, and prepending a module integrity import map.
 */
export function sealHtml(html: string, pins: Readonly<Record<string, IntegrityHash>>): string {
  if (html.includes(SEAL_MARKER)) {
    throw new Error("stax-integrity: HTML entrypoint is already sealed")
  }
  const pinned = new Set<string>()
  let firstTagOffset = -1

  const sealed = html.replace(TAG_RE, (full, rawName: string, rest: string, offset: number) => {
    const tagName = rawName.toLowerCase()
    const attrs = parseAttributes(rest)
    if (firstTagOffset < 0) firstTagOffset = offset

    if (tagName === "script") {
      const src = attrs.get("src")
      if (src === undefined) {
        throw new Error("stax-integrity: inline <script> forbidden; move code into a bundled module")
      }
      attrs.set("integrity", requirePin(src, pins))
      attrs.set("crossorigin", "anonymous")
      pinned.add(src)
      return formatTag("script", attrs)
    }

    const rels = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/)
    if (!rels.some((r) => r === "stylesheet" || r === "modulepreload" || r === "preload")) {
      return full
    }
    const href = attrs.get("href") ?? ""
    attrs.set("integrity", requirePin(href, pins))
    attrs.set("crossorigin", "anonymous")
    pinned.add(href)
    return formatTag("link", attrs)
  })

  if (firstTagOffset < 0) {
    throw new Error("stax-integrity: HTML entrypoint references no script or link resources")
  }

  for (const path of Object.keys(pins)) {
    if (path.endsWith(".css") && !pinned.has(path)) {
      throw new Error(`stax-integrity: emitted stylesheet ${path} is not linked from index.html`)
    }
  }

  const modules = Object.keys(pins)
    .filter((p) => /\.m?js$/.test(p))
    .sort()
  const importMap = JSON.stringify({
    integrity: Object.fromEntries(modules.map((m) => [m, pins[m]])),
  }).replace(/</g, "\\u003c")

  const mapTag = `<script type="importmap" ${SEAL_MARKER}>${importMap}</script>\n  `
  return sealed.slice(0, firstTagOffset) + mapTag + sealed.slice(firstTagOffset)
}

export interface StaxIntegrityPluginOptions {
  readonly appName: string
  readonly appVersion: string
  readonly creator?: EthAddress
  readonly capabilities?: ReadonlyArray<Capability>
  readonly sources?: ReadonlyArray<string>
  readonly algorithm?: SriAlgorithm
}

async function collectFiles(distDir: string): Promise<Map<string, Uint8Array>> {
  const root = resolve(distDir)
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = new Map<string, Uint8Array>()
  const paths = entries
    .filter((e) => e.isFile())
    .map((e) => {
      const parent = e.parentPath ?? root
      return join(parent, e.name).slice(root.length).split(sep).join("/")
    })
    .filter((p) => p !== "/stax.json")
    .sort()

  for (const relPath of paths) {
    const abs = join(root, relPath)
    files.set(relPath, new Uint8Array(await readFile(abs)))
  }
  return files
}

/**
 * Seals a Vite build output directory:
 *  1. Computes SRI digests for all emitted assets
 *  2. Rewrites `/index.html` with `integrity` + `crossorigin="anonymous"` and module import map
 *  3. Re-hashes the sealed `/index.html` and writes deterministic `stax.json`
 */
export async function sealDistDirectory(
  distDir: string,
  options: StaxIntegrityPluginOptions,
): Promise<SealedManifestResult> {
  const alg = options.algorithm ?? "sha384"
  const root = resolve(distDir)
  const files = await collectFiles(root)
  const rawHtmlBytes = files.get("/index.html")
  if (!rawHtmlBytes) {
    throw new Error("stax-integrity: dist directory contains no /index.html")
  }

  const assetPins: Record<string, IntegrityHash> = {}
  for (const [p, bytes] of files) {
    assetPins[p] = await computeSri(bytes, alg)
  }

  const sealedHtml = sealHtml(new TextDecoder().decode(rawHtmlBytes), assetPins)
  const sealedHtmlBytes = new TextEncoder().encode(sealedHtml)
  await writeFile(join(root, "index.html"), sealedHtmlBytes)
  files.set("/index.html", sealedHtmlBytes)

  const sealed = await sealManifest(files, {
    appName: options.appName,
    appVersion: options.appVersion,
    entrypoint: "/index.html",
    ...(options.creator !== undefined ? { creator: options.creator } : {}),
    capabilities: options.capabilities ?? [],
    ...(options.sources !== undefined ? { sources: options.sources } : {}),
    algorithm: alg,
  })

  await writeFile(join(root, "stax.json"), `${sealed.manifestJson}\n`, "utf8")
  return sealed
}

export interface MinimalVitePlugin {
  readonly name: string
  readonly configResolved: (config: { readonly command: string; readonly root: string; readonly build: { readonly outDir: string } }) => void
  readonly closeBundle: () => Promise<void>
}

/**
 * Vite `closeBundle` plugin computing SRI digests, injecting `integrity` + `crossorigin="anonymous"`
 * into HTML entrypoints, and emitting `stax.json`.
 */
export function staxIntegrityVitePlugin(options: StaxIntegrityPluginOptions): MinimalVitePlugin {
  let resolvedConfig: { readonly command: string; readonly root: string; readonly build: { readonly outDir: string } } | undefined
  return {
    name: "stax-integrity",
    configResolved(config) {
      resolvedConfig = config
    },
    async closeBundle() {
      if (!resolvedConfig || resolvedConfig.command !== "build") return
      const outDir = resolve(resolvedConfig.root, resolvedConfig.build.outDir)
      await sealDistDirectory(outDir, options)
    },
  }
}
