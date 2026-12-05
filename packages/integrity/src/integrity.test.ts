import { describe, expect, it } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import {
  computeSri,
  sealDistDirectory,
  sealHtml,
  sealManifest,
  verifyManifest,
  verifyResourceBytes,
} from "./index.ts"

const enc = new TextEncoder()

describe("@stax/integrity hard-fail verifier & Vite SRI plugin", () => {
  it("seals and verifies manifest and all listed resources", async () => {
    const files = new Map<string, Uint8Array>([
      ["/index.html", enc.encode('<!doctype html><script type="module" src="/assets/app.js"></script>')],
      ["/assets/app.js", enc.encode('export const version = "1.0.0";')],
      ["/assets/theme.css", enc.encode("body { background: #f7f4ee; }")],
      ["/assets/engine.wasm", new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])],
    ])

    const sealed = await sealManifest(files, {
      appName: "stax-host",
      appVersion: "1.0.0",
      capabilities: ["node:read", "wallet:read"],
    })

    expect(sealed.manifestIntegrity.startsWith("sha384-")).toBe(true)

    const verified = await Effect.runPromise(
      verifyManifest(sealed.manifest, "stax-host", sealed.manifestIntegrity),
    )
    expect(verified.appName).toBe("stax-host")

    for (const [path, bytes] of files) {
      const ok = await Effect.runPromise(verifyResourceBytes(verified, path, bytes))
      expect(ok).toEqual(bytes)
    }

    // Rejects wrong self-claimed appName
    const wrongName = await Effect.runPromiseExit(
      verifyManifest(sealed.manifest, "impostor-app", sealed.manifestIntegrity),
    )
    expect(Exit.isFailure(wrongName)).toBe(true)

    // Rejects unlisted resource path
    const unlisted = await Effect.runPromiseExit(
      verifyResourceBytes(verified, "/assets/unlisted.js", enc.encode("evil()")),
    )
    expect(Exit.isFailure(unlisted)).toBe(true)
  })

  it("fuzz: rejects every single-bit flip across HTML, JS, CSS, and WASM payloads (256 iterations)", async () => {
    const corpus: Array<[string, Uint8Array]> = [
      ["/index.html", enc.encode('<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><script type="module" src="/app.js"></script></body></html>')],
      ["/app.js", enc.encode("export function transfer(to, amount) { return to + ':' + amount; }")],
      ["/app.css", enc.encode(":root { --bg: #f7f4ee; --accent: #0f766e; }")],
      ["/vm.wasm", new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00])],
    ]

    const sealed = await sealManifest(new Map(corpus), {
      appName: "fuzz-app",
      appVersion: "0.1.0",
      capabilities: ["node:read"],
    })

    let seed = 0xc0ffee42
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }

    for (let i = 0; i < 256; i++) {
      const [path, original] = corpus[i % corpus.length]!
      const mutated = new Uint8Array(original)
      const byteIdx = next() % mutated.length
      const bitMask = 1 << (next() % 8)
      mutated[byteIdx] = mutated[byteIdx]! ^ bitMask

      const exit = await Effect.runPromiseExit(verifyResourceBytes(sealed.manifest, path, mutated))
      expect(Exit.isFailure(exit)).toBe(true)
    }

    // Also verify sha256 support
    const sha256 = await computeSri(enc.encode("stax"), "sha256")
    expect(sha256.startsWith("sha256-")).toBe(true)
  })

  it("Vite SRI sealing injects integrity + crossorigin=anonymous, rejects inline scripts, and emits verifiable stax.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stax-sri-test-"))
    try {
      await mkdir(join(dir, "assets"), { recursive: true })
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><script type="module" src="/assets/app.js"></script></body></html>',
      )
      await writeFile(join(dir, "assets/app.js"), 'console.log("stax verified");')
      await writeFile(join(dir, "assets/app.css"), "body{color:#0d1514}")

      const sealed = await sealDistDirectory(dir, {
        appName: "stax-web-host",
        appVersion: "1.0.0",
        capabilities: ["wallet:read", "node:read"],
      })

      const htmlOut = await readFile(join(dir, "index.html"), "utf8")
      expect(htmlOut).toContain('integrity="sha384-')
      expect(htmlOut).toContain('crossorigin="anonymous"')
      expect(htmlOut).toContain('<script type="importmap" data-stax-sri>')

      const manifestDisk = JSON.parse(await readFile(join(dir, "stax.json"), "utf8"))
      const verified = await Effect.runPromise(
        verifyManifest(manifestDisk, "stax-web-host", sealed.manifestIntegrity),
      )

      const htmlBytes = new Uint8Array(await readFile(join(dir, "index.html")))
      await Effect.runPromise(verifyResourceBytes(verified, "/index.html", htmlBytes))

      // Inline script must hard-fail during sealHtml
      expect(() =>
        sealHtml("<html><script>alert(1)</script></html>", { "/index.html": sealed.entrypointIntegrity }),
      ).toThrow(/inline/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
