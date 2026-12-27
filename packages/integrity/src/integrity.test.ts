import { describe, expect, it } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import {
  IntegrityMismatchError,
  SelfClaimMismatchError,
  UnlistedResourceError,
} from "@stax/core"
import {
  DuplicateCanonicalPathError,
  InvalidResourcePathError,
  canonicalManifestJson,
  computeSri,
  extractModuleSpecifiers,
  normalizeCanonicalResourcePath,
  sealDistDirectory,
  sealHtml,
  sealManifest,
  staxIntegrityVitePlugin,
  verifyManifest,
  verifyResourceBytes,
  wasmBase64Plugin,
} from "./index.ts"

const enc = new TextEncoder()
const CREATOR = "0x1111111111111111111111111111111111111111"
const OTHER = "0x2222222222222222222222222222222222222222"

describe("@stax/integrity hard-fail verifier & Vite SRI plugin", () => {
  it("seals and verifies manifest (including expectedCreator & expectedAppVersion) and all listed resources", async () => {
    const files = new Map<string, Uint8Array>([
      ["/index.html", enc.encode('<!doctype html><script type="module" src="/assets/app.js"></script>')],
      ["/assets/app.js", enc.encode('export const version = "1.0.0";')],
      ["/assets/theme.css", enc.encode("body { background: #f7f4ee; }")],
      ["/assets/engine.wasm", new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])],
    ])

    const sealed = await sealManifest(files, {
      appName: "stax-host",
      appVersion: "1.0.0",
      creator: CREATOR,
      capabilities: ["node:read", "wallet:read"],
    })

    expect(sealed.manifestIntegrity.startsWith("sha384-")).toBe(true)

    // Backwards-compatible 3-arg call succeeds
    const verified = await Effect.runPromise(
      verifyManifest(sealed.manifest, "stax-host", sealed.manifestIntegrity),
    )
    expect(verified.appName).toBe("stax-host")

    // Fable M10: 4th-argument options verifies expectedCreator (case-insensitive) & expectedAppVersion
    const verifiedWithOpts = await Effect.runPromise(
      verifyManifest(sealed.manifest, "stax-host", sealed.manifestIntegrity, {
        expectedCreator: CREATOR.toUpperCase(),
        expectedAppVersion: "1.0.0",
      }),
    )
    expect(verifiedWithOpts.appVersion).toBe("1.0.0")

    // Mismatched expectedCreator -> SelfClaimMismatchError
    const wrongCreator = await Effect.runPromiseExit(
      verifyManifest(sealed.manifest, "stax-host", sealed.manifestIntegrity, {
        expectedCreator: OTHER,
      }),
    )
    expect(Exit.isFailure(wrongCreator)).toBe(true)
    if (Exit.isFailure(wrongCreator)) {
      expect(Cause.squash(wrongCreator.cause)).toBeInstanceOf(SelfClaimMismatchError)
    }

    // Mismatched expectedAppVersion -> SelfClaimMismatchError
    const wrongVersion = await Effect.runPromiseExit(
      verifyManifest(sealed.manifest, "stax-host", sealed.manifestIntegrity, {
        expectedAppVersion: "2.0.0",
      }),
    )
    expect(Exit.isFailure(wrongVersion)).toBe(true)
    if (Exit.isFailure(wrongVersion)) {
      expect(Cause.squash(wrongVersion.cause)).toBeInstanceOf(SelfClaimMismatchError)
    }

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

  it("enforces strict canonical resource paths and rejects duplicate canonical paths (Astra L2)", async () => {
    expect(normalizeCanonicalResourcePath("assets/app.js")).toBe("/assets/app.js")
    expect(normalizeCanonicalResourcePath("/assets/app.js")).toBe("/assets/app.js")

    const badPaths = [
      "",
      "/",
      "/assets/",
      "/../etc/passwd",
      "/assets/../secret.js",
      "/assets/./app.js",
      ".",
      "..",
      "/assets//app.js",
      "//evil.com/app.js",
      "/assets\\app.js",
      "/assets%2fapp.js",
      "/assets%2Fapp.js",
      "/assets%5capp.js",
      "/assets/app.js\u0000.png",
      "/assets/app.js%00",
      "/assets/app.js?v=1",
      "/assets/app.js#hash",
    ]
    for (const bad of badPaths) {
      expect(() => normalizeCanonicalResourcePath(bad)).toThrow(InvalidResourcePathError)
    }

    // Duplicate canonical paths ("app.js" and "/app.js") MUST throw DuplicateCanonicalPathError instead of silently overwriting!
    await expect(
      sealManifest(
        new Map<string, Uint8Array>([
          ["/index.html", enc.encode("<!doctype html>")],
          ["app.js", enc.encode("console.log('a')")],
          ["/app.js", enc.encode("console.log('b')")],
        ]),
        { appName: "dup-test", appVersion: "1.0.0", capabilities: [] },
      ),
    ).rejects.toBeInstanceOf(DuplicateCanonicalPathError)

    // verifyResourceBytes rejects traversal paths with InvalidResourcePathError
    const sealed = await sealManifest(
      { "/index.html": "<!doctype html>", "/assets/app.js": "export const x = 1;" },
      { appName: "path-test", appVersion: "1.0.0", capabilities: [] },
    )
    const travExit = await Effect.runPromiseExit(
      verifyResourceBytes(sealed.manifest, "/assets/../assets/app.js", enc.encode("export const x = 1;")),
    )
    expect(Exit.isFailure(travExit)).toBe(true)
    if (Exit.isFailure(travExit)) {
      expect(Cause.squash(travExit.cause)).toBeInstanceOf(InvalidResourcePathError)
    }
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

  it("Vite SRI sealing injects integrity + crossorigin=anonymous (even with '>' inside quoted attrs), rejects inline scripts, external JS imports, and dist symlinks (Astra M1 + Fable Low)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stax-sri-test-"))
    try {
      await mkdir(join(dir, "assets"), { recursive: true })
      // Fable Low: '>' inside quoted attribute values MUST NOT break SRI tag scanning!
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html><head><link title="1 > 0" rel="stylesheet" href="/assets/app.css"></head><body><script data-expr="a > b" type="module" src="/assets/app.js"></script></body></html>',
      )
      await writeFile(
        join(dir, "assets/app.js"),
        'import { helper } from "./chunk.mjs";\n// import "https://commented.invalid/ignored.js"\nconst doc = "https://literal.invalid/ok";\nconsole.log("stax verified", helper, doc);',
      )
      await writeFile(join(dir, "assets/chunk.mjs"), "export const helper = 42;\n")
      await writeFile(join(dir, "assets/app.css"), "body{color:#0d1514}")

      const sealed = await sealDistDirectory(dir, {
        appName: "stax-web-host",
        appVersion: "1.0.0",
        capabilities: ["wallet:read", "node:read"],
      })

      const htmlOut = await readFile(join(dir, "index.html"), "utf8")
      expect(htmlOut).toContain('integrity="sha384-')
      expect(htmlOut).toContain('crossorigin="anonymous"')
      expect(htmlOut).toContain('data-expr="a > b"')
      expect(htmlOut).toContain('title="1 > 0"')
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

      // Astra M1a: Unsealed external JS/MJS static import/export specifiers MUST be rejected!
      const badModuleSources = [
        'import "https://cdn.evil.test/pwn.js";',
        'import x from "http://cdn.evil.test/x.js";',
        'export * from "//cdn.evil.test/reexport.mjs";',
        'export { a } from "data:text/javascript,export const a = 1";',
        'const m = import("https://cdn.evil.test/dynamic.js");',
        'import "ht\\u0074ps://cdn.evil.test/escaped.js";',
      ]
      for (const badSrc of badModuleSources) {
        const extDir = await mkdtemp(join(tmpdir(), "stax-ext-import-"))
        try {
          await mkdir(join(extDir, "assets"), { recursive: true })
          await writeFile(
            join(extDir, "index.html"),
            '<!doctype html><script type="module" src="/assets/app.mjs"></script>',
          )
          await writeFile(join(extDir, "assets/app.mjs"), badSrc)
          await expect(
            sealDistDirectory(extDir, { appName: "ext-test", appVersion: "1.0.0" }),
          ).rejects.toThrow(/external module specifier/i)
        } finally {
          await rm(extDir, { recursive: true, force: true })
        }
      }

      // Astra M1b: Symlinks inside dist/ MUST be refused!
      const symDir = await mkdtemp(join(tmpdir(), "stax-symlink-test-"))
      const outsideFile = join(tmpdir(), `stax-outside-${Date.now()}.txt`)
      try {
        await writeFile(outsideFile, "secret")
        await mkdir(join(symDir, "assets"), { recursive: true })
        await writeFile(
          join(symDir, "index.html"),
          '<!doctype html><script type="module" src="/assets/app.js"></script>',
        )
        await writeFile(join(symDir, "assets/app.js"), 'console.log("ok");')
        await symlink(outsideFile, join(symDir, "assets/leak.txt"))
        await expect(
          sealDistDirectory(symDir, { appName: "sym-test", appVersion: "1.0.0" }),
        ).rejects.toThrow(/symlink/i)
      } finally {
        await rm(symDir, { recursive: true, force: true })
        await rm(outsideFile, { force: true })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("supports SHA-512 end-to-end and hard-fails malformed manifests, non-canonical keys, missing entrypoints, and duplicate/external HTML attrs", async () => {
    const files = new Map<string, Uint8Array>([
      ["/index.html", enc.encode('<!doctype html><script type="module" src="/app.js"></script>')],
      ["/app.js", enc.encode("export const alg = 'sha512';")],
    ])
    const sealed = await sealManifest(files, {
      appName: "sha512-app",
      appVersion: "1.0.0",
      creator: CREATOR,
      capabilities: ["node:read"],
      algorithm: "sha512",
    })
    expect(sealed.manifestIntegrity.startsWith("sha512-")).toBe(true)
    expect(sealed.entrypointIntegrity.startsWith("sha512-")).toBe(true)

    const verified = await Effect.runPromise(
      verifyManifest(sealed.manifest, "sha512-app", sealed.manifestIntegrity, {
        expectedCreator: CREATOR,
        expectedAppVersion: "1.0.0",
      }),
    )
    const appBytes = files.get("/app.js")!
    expect(await Effect.runPromise(verifyResourceBytes(verified, "/app.js", appBytes))).toEqual(appBytes)

    // 1-bit flip under SHA-512 -> IntegrityMismatchError
    const flipped = new Uint8Array(appBytes)
    flipped[0] = flipped[0]! ^ 0x80
    const flipExit = await Effect.runPromiseExit(verifyResourceBytes(verified, "/app.js", flipped))
    expect(Exit.isFailure(flipExit)).toBe(true)
    if (Exit.isFailure(flipExit)) {
      expect(Cause.squash(flipExit.cause)).toBeInstanceOf(IntegrityMismatchError)
    }

    // Malformed expectedManifestDigest -> IntegrityMismatchError
    const badDigestExit = await Effect.runPromiseExit(
      verifyManifest(sealed.manifest, "sha512-app", "md5-invalid"),
    )
    expect(Exit.isFailure(badDigestExit)).toBe(true)
    if (Exit.isFailure(badDigestExit)) {
      expect(Cause.squash(badDigestExit.cause)).toBeInstanceOf(IntegrityMismatchError)
    }

    // Even with a matching digest, a manifest containing a non-canonical resource key MUST fail with InvalidResourcePathError
    const nonCanonicalManifest = {
      ...sealed.manifest,
      resources: {
        ...sealed.manifest.resources,
        "assets/../escape.js": sealed.entrypointIntegrity,
      },
    }
    const nonCanonDigest = await computeSri(canonicalManifestJson(nonCanonicalManifest), "sha512")
    const nonCanonExit = await Effect.runPromiseExit(
      verifyManifest(nonCanonicalManifest, "sha512-app", nonCanonDigest),
    )
    expect(Exit.isFailure(nonCanonExit)).toBe(true)
    if (Exit.isFailure(nonCanonExit)) {
      expect(Cause.squash(nonCanonExit.cause)).toBeInstanceOf(InvalidResourcePathError)
    }

    // Even with a matching digest, a manifest missing its declared entrypoint MUST fail with UnlistedResourceError
    const missingEntryManifest = {
      ...sealed.manifest,
      resources: { "/app.js": sealed.manifest.resources["/app.js"]! },
    }
    const missingEntryDigest = await computeSri(canonicalManifestJson(missingEntryManifest), "sha512")
    const missingEntryExit = await Effect.runPromiseExit(
      verifyManifest(missingEntryManifest, "sha512-app", missingEntryDigest),
    )
    expect(Exit.isFailure(missingEntryExit)).toBe(true)
    if (Exit.isFailure(missingEntryExit)) {
      expect(Cause.squash(missingEntryExit.cause)).toBeInstanceOf(UnlistedResourceError)
    }

    // sealHtml rejects duplicate critical attributes and external script origins
    expect(() =>
      sealHtml('<html><script src="/app.js" src="/evil.js"></script></html>', {
        "/app.js": sealed.manifest.resources["/app.js"]!,
      }),
    ).toThrow(/duplicate/i)

    expect(() =>
      sealHtml('<html><script src="https://cdn.evil.test/app.js"></script></html>', {
        "/app.js": sealed.manifest.resources["/app.js"]!,
      }),
    ).toThrow(/non-same-origin/i)
  })
})

describe("@stax/integrity scanner bypasses (regression)", () => {
  const PIN = "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  const pins = { "/app.js": PIN, "/favicon.ico": PIN }
  const EVIL = '<script src="https://evil.example/x.js"></script>'

  it("normalizeCanonicalResourcePath refuses dot segments in every percent-encoding mix", () => {
    for (const path of [
      "/a/.%2e/b",
      "/a/%2e./b",
      "/a/.%2E/b",
      "/a/%2E./b",
      "/a/%2e%2E/b",
      "/a/%2E/b",
      ".%2e/secret",
      "/%2e./x",
    ]) {
      expect(() => normalizeCanonicalResourcePath(path)).toThrow(InvalidResourcePathError)
    }
    // A percent-encoded dot inside a longer name is not a dot segment.
    expect(normalizeCanonicalResourcePath("/assets/app%2emin.js")).toBe("/assets/app%2emin.js")
    expect(normalizeCanonicalResourcePath("/assets/..hidden")).toBe("/assets/..hidden")
  })

  it("sealHtml sees a script that follows the empty comments <!--> and <!--->", () => {
    // A browser ends both comments at once and runs the script. The scanner used to read on
    // to the next "-->" and never saw the unpinned external script.
    for (const opener of ["<!-->", "<!--->"]) {
      const html = `<html><script src="/app.js"></script>${opener}${EVIL}<!-- --></html>`
      expect(() => sealHtml(html, pins)).toThrow(/non-same-origin/)
    }
    const bang = `<html><script src="/app.js"></script><!-- x --!>${EVIL}<!-- --></html>`
    expect(() => sealHtml(bang, pins)).toThrow(/non-same-origin/)
    // A real comment still hides its content from the scanner, as it does from the browser.
    const commented = `<html><script src="/app.js"></script><!-- ${EVIL} --></html>`
    expect(sealHtml(commented, pins)).toContain("integrity=")
  })

  it("sealHtml does not let an apostrophe in an unquoted attribute swallow the next tag", () => {
    const html = `<html><script src="/app.js"></script><link rel=icon href=/favicon.ico a=it's>${EVIL}<link rel=icon href=/favicon.ico b=it's></html>`
    expect(() => sealHtml(html, pins)).toThrow(/non-same-origin/)
    // A quoted value may still contain ">" and the other quote character.
    const quoted = `<html><script src="/app.js" data-note="a > b 'c'"></script></html>`
    expect(sealHtml(quoted, pins)).toContain("integrity=")
  })

  it("extractModuleSpecifiers finds an import placed after a regex that follows a control header", () => {
    const hidden = `if (x) /'/; import "https://evil.example/a.js"; //'/`
    expect(extractModuleSpecifiers(hidden)).toContain("https://evil.example/a.js")
    for (const keyword of ["while", "for", "with"]) {
      const src = `${keyword} (x) /'/.test(y); import "https://evil.example/${keyword}.js"; //'/`
      expect(extractModuleSpecifiers(src)).toContain(`https://evil.example/${keyword}.js`)
    }
    // After a call or a parenthesized expression the slash is still a division.
    expect(extractModuleSpecifiers(`const r = f(a) / 2 + g("/"); import "./ok.js"`)).toEqual(["./ok.js"])
    expect(extractModuleSpecifiers(`const r = (a) / b / c; import "./ok2.js"`)).toEqual(["./ok2.js"])
    // A method named like a keyword is a call, not a control header.
    expect(extractModuleSpecifiers(`const r = o.if(a) / 2 + "/"; import "./ok3.js"`)).toEqual(["./ok3.js"])
  })
})

describe("@stax/integrity Vite build hooks", () => {
  it("collects local imports across JavaScript expression boundaries", () => {
    const cases = [
      'const s = `${"{"}`; import "./ok.js"',
      'function f() {}\n/abc/.test(s); import "./ok.js"',
      'const r = o.if(a) / 2 + "/"; import "./ok.js"',
      'const r = (a) / b / c; import "./ok.js"',
      'if (x) /abc/.test(y); import "./ok.js"',
      'import("./\\x6fk.js")',
      'n++ / 2; import "./ok.js"',
      'n-- / 2; import "./ok.js"',
      'const x = `${await import("./ok.js")}`',
      'const x = `${`nested ${await import("./ok.js")}`}`',
      'import(`./ok.js`)',
      'const ratio = { valueOf() { return 6 } } / 2; export * from "./ok.js"',
    ]
    for (const source of cases) expect(extractModuleSpecifiers(source)).toEqual(["./ok.js"])
    expect(extractModuleSpecifiers('const x = `import("./text.js")`; import(`./${name}.js`)')).toEqual([])
  })

  it("preserves metadata and quoted text across generated HTML tags", () => {
    const pin = "sha384-AAAA" as const
    const meta = '<title>Using tags</title><meta name="description" content="How to use <script> tags">'
    const html = meta + '<script data-note="A &amp; B" src="/app.js"></script>'
    const output = sealHtml(html, { "/app.js": pin })
    expect(output).toContain(meta)
    expect(output).toContain('data-note="A &amp; B"')
    expect(output).toContain('integrity="sha384-AAAA"')
  })

  it("preserves a bundler output error and resets for the next build", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stax-render-error-"))
    try {
      const plugin = staxIntegrityVitePlugin({ appName: "t", appVersion: "1.0.0" })
      plugin.configResolved({ command: "build", root: dir, build: { outDir: "." } })
      plugin.buildEnd()
      plugin.renderError(new Error("output failed"))
      await plugin.closeBundle()
      plugin.buildEnd()
      await expect(plugin.closeBundle()).rejects.toThrow("no /index.html")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("wasmBase64Plugin inlines exactly the bytes of a resolved .wasm file and refuses anything else", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stax-wasm-base64-"))
    try {
      const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0x80])
      const file = join(dir, "engine.wasm")
      await writeFile(file, bytes)
      const plugin = wasmBase64Plugin()
      const ctx = {
        resolve: async (source: string) => (source === "pkg/engine.wasm" ? { id: file } : null),
      }

      expect(await plugin.resolveId.call(ctx, "pkg/engine.wasm")).toBeNull()
      const id = await plugin.resolveId.call(ctx, "pkg/engine.wasm?base64")
      expect(id).toBe(`\0stax-base64:${file}`)
      const code = await plugin.load(id!)
      expect(code).toBe(`export default ${JSON.stringify(Buffer.from(bytes).toString("base64"))}`)
      expect(await plugin.load(file)).toBeNull()

      // Only WebAssembly may be inlined, and an unresolvable file fails the build.
      await expect(plugin.resolveId.call(ctx, "pkg/secrets.env?base64")).rejects.toThrow("only .wasm files")
      await expect(plugin.resolveId.call(ctx, "pkg/missing.wasm?base64")).rejects.toThrow("cannot resolve")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("does not seal after a failed build, so the bundler's own error stays visible", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stax-failed-build-"))
    try {
      // Output of an earlier, already sealed build. Sealing it again would throw.
      const plugin = staxIntegrityVitePlugin({ appName: "t", appVersion: "1.0.0" })
      plugin.configResolved({ command: "build", root: dir, build: { outDir: "dist" } })
      await mkdir(join(dir, "dist"))
      await writeFile(join(dir, "dist", "app.js"), "export const x = 1\n")
      await writeFile(join(dir, "dist", "index.html"), '<!doctype html><script type="module" src="/app.js"></script>')
      plugin.buildEnd()
      await plugin.closeBundle()
      const sealedOnce = await readFile(join(dir, "dist", "index.html"), "utf8")
      expect(sealedOnce).toContain("integrity=")

      plugin.buildEnd(new Error("bundler failed"))
      await plugin.closeBundle()
      expect(await readFile(join(dir, "dist", "index.html"), "utf8")).toBe(sealedOnce)

      // A later successful build over stale sealed output still fails closed.
      plugin.buildEnd()
      await expect(plugin.closeBundle()).rejects.toThrow("already sealed")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
