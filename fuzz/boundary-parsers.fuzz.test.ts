// Seeded adversarial fuzzer for the Stax untrusted-input boundary parsers.
//
// Covers:
//   - packages/services/src/ssrf.ts: assertSafeOutboundUrl, validateOutboundUrl, assertSafeIp,
//     assertSafeResolvedIp, isBlockedIpv4Octets, isBlockedIpv6, parseIpv6Hextets,
//     assertNotRedirectResponse. Every blocked class (loopback, RFC 1918, link-local, CGNAT, metadata,
//     IPv6 loopback / ULA / link-local, IPv4-mapped IPv6, decimal / octal / hex / shortened IPv4,
//     userinfo, backslashes, trailing dots, mixed case, blocked suffix hosts) must be refused with the
//     typed SsrfViolationError, clearly public hosts must pass, and no other exception may escape.
//   - packages/integrity/src/verifier.ts: normalizeCanonicalResourcePath (refusal classes and
//     idempotence), computeSri, parseSriAlgorithm, sealManifest, verifyManifest, verifyResourceBytes
//     (round trip, every single-bit flip, swapped digests, unlisted paths, self-claim mutations).
//   - packages/integrity/src/vite-plugin.ts: sealHtml (unpinned external resources hidden behind
//     `<!-->`, `<!--->`, `--!>` comments and quote characters in unquoted attribute values) and
//     extractModuleSpecifiers (imports after a regex literal that follows `if/while/for/with (..)`,
//     and division after calls or parenthesized expressions).
//   - packages/services/src/broker.ts: assertNoExecutableSink and readBoundedResponseBody (exact byte
//     bound with chunked streams and lying Content-Length headers).
//   - packages/mcp/src/server.ts: assertSafeJsonValue (prototype-pollution keys, cycles, non-finite
//     numbers, functions, non-plain objects, depth / size / array-length / node-count bombs).
//   - packages/services/src/vfs.ts: makeCowVfs against a reference model (write, delete, read, list,
//     snapshot, revert, forkOverlay).
//
// Reproduce a failure exactly (the failing case prints its seed and case index):
//
//   STAX_FUZZ_SEED=<seed> bun test fuzz/boundary-parsers.fuzz.test.ts
//
// STAX_FUZZ_SCALE=<n> multiplies every iteration count.

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import {
  ALL_CAPABILITIES,
  IntegrityMismatchError,
  SelfClaimMismatchError,
  UnlistedResourceError,
  VfsError,
  type AppManifest,
  type Capability,
} from "../packages/core/src/index.ts"
import {
  DuplicateCanonicalPathError,
  InvalidResourcePathError,
  computeSri,
  extractModuleSpecifiers,
  normalizeCanonicalResourcePath,
  parseSriAlgorithm,
  sealHtml,
  sealManifest,
  verifyManifest,
  verifyResourceBytes,
  type SriAlgorithm,
} from "../packages/integrity/src/index.ts"
import {
  BrokerExecutableSinkError,
  BrokerPayloadSizeError,
  SsrfViolationError,
  assertNoExecutableSink,
  assertNotRedirectResponse,
  assertSafeIp,
  assertSafeOutboundUrl,
  assertSafeResolvedIp,
  isBlockedIpv4Octets,
  isBlockedIpv6,
  makeCowVfs,
  parseIpv6Hextets,
  readBoundedResponseBody,
  validateOutboundUrl,
  type VfsServiceShape,
} from "../packages/services/src/index.ts"
import {
  MAX_JSON_ARRAY_LENGTH,
  MAX_JSON_DEPTH,
  UnsafeJsonBoundaryError,
  assertSafeJsonValue,
} from "../packages/mcp/src/index.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

// Generous per-test ceiling: every campaign finishes in well under a second on an idle 4 vCPU box,
// but shared CI containers can stall. Hangs are still caught.
setDefaultTimeout(30_000)

const counter = new VectorCounter("boundary-parsers")
afterAll(() => counter.report())

const root = new Rng(FUZZ_SEED)

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Runs `body` and returns the thrown value, or `undefined` when it returned normally. */
function thrownBy(body: () => unknown): unknown {
  try {
    body()
    return undefined
  } catch (err) {
    return err
  }
}

async function rejectionOf(body: () => Promise<unknown>): Promise<unknown> {
  try {
    await body()
    return undefined
  } catch (err) {
    return err
  }
}

async function failureOf<A, E>(effect: Effect.Effect<A, E>): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown }> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
  return { ok: false, error: Cause.squash(exit.cause) }
}

function describeValue(v: unknown): string {
  if (v instanceof Error) return `${v.name}: ${v.message}`
  return String(v)
}

function shuffleCase(rng: Rng, s: string): string {
  let out = ""
  for (const ch of s) out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
  return out
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

/** Independent reference of the IANA special-purpose IPv4 blocks the guard documents. */
const BLOCKED_V4_CIDRS: ReadonlyArray<readonly [number, number, number, number, number, string]> = [
  [0, 0, 0, 0, 8, "this-network"],
  [10, 0, 0, 0, 8, "rfc1918-10"],
  [100, 64, 0, 0, 10, "cgnat"],
  [127, 0, 0, 0, 8, "loopback"],
  [169, 254, 0, 0, 16, "link-local-metadata"],
  [172, 16, 0, 0, 12, "rfc1918-172"],
  [192, 0, 0, 0, 24, "ietf"],
  [192, 0, 2, 0, 24, "test-net-1"],
  [192, 88, 99, 0, 24, "6to4-relay"],
  [192, 168, 0, 0, 16, "rfc1918-192"],
  [198, 18, 0, 0, 15, "benchmark"],
  [198, 51, 100, 0, 24, "test-net-2"],
  [203, 0, 113, 0, 24, "test-net-3"],
  [224, 0, 0, 0, 4, "multicast"],
  [240, 0, 0, 0, 4, "reserved"],
]

function v4ToInt(o: readonly [number, number, number, number]): number {
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]
}

function intToV4(n: number): [number, number, number, number] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
}

function referenceV4Blocked(o: readonly [number, number, number, number]): boolean {
  const n = v4ToInt(o)
  return BLOCKED_V4_CIDRS.some(([a, b, c, d, bits]) => {
    const base = v4ToInt([a, b, c, d])
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return ((n & mask) >>> 0) === ((base & mask) >>> 0)
  })
}

function randomBlockedV4(rng: Rng): [number, number, number, number] {
  const [a, b, c, d, bits] = rng.pick(BLOCKED_V4_CIDRS)
  const base = v4ToInt([a, b, c, d])
  const hostBits = 32 - bits
  const host = hostBits === 32 ? rng.nextU32() : rng.nextU32() & ((2 ** hostBits - 1) >>> 0)
  return intToV4((base + host) >>> 0)
}

function randomPublicV4(rng: Rng): [number, number, number, number] {
  for (;;) {
    const o = intToV4(rng.nextU32())
    if (!referenceV4Blocked(o)) return o
  }
}

/** Renders a blocked IPv4 address in one of the obfuscated host spellings attackers use. */
function obfuscateV4(rng: Rng, o: readonly [number, number, number, number]): string {
  const n = v4ToInt(o)
  const hi = ((o[0] << 8) | o[1]).toString(16)
  const lo = ((o[2] << 8) | o[3]).toString(16)
  switch (rng.int(0, 15)) {
    case 14:
      // Full-width digits, which WHATWG IDNA maps back to ASCII digits.
      return o.join(".").replace(/[0-9]/g, (ch) => String.fromCharCode(0xff10 + Number(ch)))
    case 15:
      // Percent-encoded digits, which WHATWG decodes before IPv4 parsing.
      return o.join(".").replace(/[0-9]/g, (ch) => (rng.bool() ? `%3${ch}` : ch))
    case 0:
      return o.join(".")
    case 1:
      return String(n)
    case 2:
      return `0x${n.toString(16)}`
    case 3:
      return `0${n.toString(8)}`
    case 4:
      return o.map((x) => `0${x.toString(8)}`).join(".")
    case 5:
      return o.map((x, i) => (i === 0 ? `0x${x.toString(16)}` : String(x))).join(".")
    case 6:
      return `${o[0]}.${(o[1] << 16) | (o[2] << 8) | o[3]}`
    case 7:
      return `${o[0]}.${o[1]}.${(o[2] << 8) | o[3]}`
    case 8:
      return `${o.join(".")}.`
    case 9:
      return `[::ffff:${o.join(".")}]`
    case 10:
      return `[::ffff:${hi}:${lo}]`
    case 11:
      return `[0:0:0:0:0:ffff:${o.join(".")}]`
    case 12:
      return `[64:ff9b::${o.join(".")}]`
    default:
      return `[2002:${hi}:${lo}::1]`
  }
}

function hextet(rng: Rng): string {
  return rng.int(0, 0xffff).toString(16)
}

function renderV6(rng: Rng, h: ReadonlyArray<number>): string {
  const parts = h.map((x) => (rng.bool(0.2) ? x.toString(16).padStart(4, "0") : x.toString(16)))
  // Optionally compress the longest zero run.
  let best = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (h[i] === 0) {
      let j = i
      while (j < 8 && h[j] === 0) j++
      if (j - i > bestLen) {
        best = i
        bestLen = j - i
      }
      i = j
    } else i++
  }
  let text: string
  if (best >= 0 && bestLen >= 2 && rng.bool(0.8)) {
    text = `${parts.slice(0, best).join(":")}::${parts.slice(best + bestLen).join(":")}`
  } else {
    text = parts.join(":")
  }
  return shuffleCase(rng, text)
}

function randomBlockedV6(rng: Rng): { readonly text: string; readonly cls: string } {
  const h = Array.from({ length: 8 }, () => rng.int(0, 0xffff))
  const cls = rng.pick([
    "loopback",
    "unspecified",
    "ula",
    "link-local",
    "site-local",
    "multicast",
    "doc",
    "teredo",
    "nat64",
    "6to4",
    "mapped",
    "compat",
    "discard",
  ])
  switch (cls) {
    case "loopback":
      h.fill(0)
      h[7] = 1
      break
    case "unspecified":
      h.fill(0)
      break
    case "ula":
      h[0] = 0xfc00 | rng.int(0, 0x1ff)
      break
    case "link-local":
      h[0] = 0xfe80 | rng.int(0, 0x3f)
      break
    case "site-local":
      h[0] = 0xfec0 | rng.int(0, 0x3f)
      break
    case "multicast":
      h[0] = 0xff00 | rng.int(0, 0xff)
      break
    case "doc":
      h[0] = 0x2001
      h[1] = 0x0db8
      break
    case "teredo":
      h[0] = 0x2001
      h[1] = 0
      break
    case "nat64":
      h[0] = 0x64
      h[1] = 0xff9b
      break
    case "6to4":
      h[0] = 0x2002
      break
    case "mapped":
      h.fill(0, 0, 5)
      h[5] = 0xffff
      break
    case "compat":
      h.fill(0, 0, 6)
      break
    default:
      h[0] = 0x100
      h.fill(0, 1, 4)
  }
  return { text: renderV6(rng, h), cls }
}

function randomPublicV6(rng: Rng): string {
  const h = Array.from({ length: 8 }, () => rng.int(0, 0xffff))
  // Global unicast 2400::/6 .. 3fff, clear of 2001::/16 and 2002::/16.
  h[0] = rng.int(0x2400, 0x3fff)
  return renderV6(rng, h)
}

const BLOCKED_EXACT = [
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "broadcasthost",
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "metadata.azure.com",
  "instance-data",
  "instance-data.ec2.internal",
]
const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".arpa",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
]
const PUBLIC_TLDS = ["com", "org", "net", "io", "dev", "xyz", "app", "co"]

function randomLabel(rng: Rng): string {
  const alpha = "abcdefghijklmnopqrstuvwxyz"
  const tail = "abcdefghijklmnopqrstuvwxyz0123456789-"
  let out = alpha[rng.int(0, alpha.length - 1)]!
  const len = rng.int(1, 12)
  for (let i = 0; i < len; i++) out += tail[rng.int(0, tail.length - 1)]!
  if (out.slice(2, 4) === "--") return randomLabel(rng)
  return out.endsWith("-") ? `${out}a` : out
}

function randomPublicHost(rng: Rng): string {
  const labels = Array.from({ length: rng.int(1, 3) }, () => randomLabel(rng))
  return `${labels.join(".")}.${rng.pick(PUBLIC_TLDS)}`
}

function wrapUrl(rng: Rng, host: string): string {
  const scheme = rng.pick(["https", "HTTPS", "Https"])
  const port = rng.pick(["", "", ":443"])
  const tail = rng.pick(["", "/", "/a/b?c=1", "/x#frag", "?q", "#f"])
  return `${scheme}://${host}${port}${tail}`
}

function expectSsrfRefusal(body: () => unknown, what: string): void {
  const err = thrownBy(body)
  if (err === undefined) throw new Error(`${what}: expected SsrfViolationError, but the guard accepted it`)
  if (!(err instanceof SsrfViolationError)) {
    throw new Error(`${what}: expected SsrfViolationError, got ${describeValue(err)}`)
  }
  expect(err._tag).toBe("SsrfViolationError")
}

/** Shape checks for any URL the guard returns. */
function assertAcceptedUrlIsSafe(url: URL, raw: string): void {
  expect(url.protocol).toBe("https:")
  expect(url.username).toBe("")
  expect(url.password).toBe("")
  expect(["", "443"]).toContain(url.port)
  const host = url.hostname.toLowerCase()
  expect(host.length).toBeGreaterThan(0)
  expect(raw.length).toBeGreaterThan(0)
  if (host.startsWith("[")) {
    expect(isBlockedIpv6(host)).toBeUndefined()
    return
  }
  const parts = host.split(".")
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const o = parts.map(Number) as [number, number, number, number]
    expect(referenceV4Blocked(o)).toBe(false)
    return
  }
  const normalized = host.replace(/\.+$/, "")
  expect(normalized.includes(".")).toBe(true)
  expect(BLOCKED_EXACT.includes(normalized)).toBe(false)
  for (const suffix of BLOCKED_SUFFIXES) expect(normalized.endsWith(suffix)).toBe(false)
}

describe("ssrf.ts guards", () => {
  it("refuses every blocked IPv4 class in every host spelling", async () => {
    const rng = root.fork(1)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("ssrf-v4-blocked", i, async () => {
        const o = randomBlockedV4(rng)
        expect(isBlockedIpv4Octets(o[0], o[1], o[2], o[3])).toBeString()
        const host = obfuscateV4(rng, o)
        const url = wrapUrl(rng, host)
        expectSsrfRefusal(() => assertSafeOutboundUrl(url), url)
        const viaEffect = await failureOf(validateOutboundUrl(url))
        expect(viaEffect.ok).toBe(false)
        if (!viaEffect.ok) expect(viaEffect.error).toBeInstanceOf(SsrfViolationError)
        expectSsrfRefusal(() => assertSafeIp(o.join(".")), `ip ${o.join(".")}`)
        expectSsrfRefusal(() => assertSafeResolvedIp(url, `::ffff:${o.join(".")}`), `mapped ${o.join(".")}`)
        counter.tick()
      })
    }
  })

  it("refuses every blocked IPv6 class", async () => {
    const rng = root.fork(2)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("ssrf-v6-blocked", i, () => {
        const { text, cls } = randomBlockedV6(rng)
        expect(parseIpv6Hextets(text)).toBeDefined()
        expect(isBlockedIpv6(text)).toBeString()
        const url = wrapUrl(rng, `[${text}]`)
        expectSsrfRefusal(() => assertSafeOutboundUrl(url), `${cls} ${url}`)
        expectSsrfRefusal(() => assertSafeIp(text), `${cls} ip ${text}`)
        expectSsrfRefusal(() => assertSafeIp(`[${text}]`), `${cls} bracketed ip ${text}`)
        // Zone identifiers are never allowed.
        expectSsrfRefusal(() => assertSafeIp(`${text}%eth0`), `${cls} zone ${text}`)
        counter.tick()
      })
    }
  })

  it("refuses blocked hostnames, userinfo, backslashes, bad schemes, ports and control characters", async () => {
    const rng = root.fork(3)
    const publicHost = () => randomPublicHost(rng)
    const generators: ReadonlyArray<() => string> = [
      () => wrapUrl(rng, shuffleCase(rng, rng.pick(BLOCKED_EXACT)) + rng.pick(["", ".", ".."])),
      () => wrapUrl(rng, shuffleCase(rng, `${randomLabel(rng)}${rng.pick(BLOCKED_SUFFIXES)}`) + rng.pick(["", "."])),
      () => wrapUrl(rng, `${o4(rng)}.nip.io`),
      () => wrapUrl(rng, randomLabel(rng)),
      () => `https://${rng.pick(["user", "u:p", "", ":"])}@${publicHost()}/`,
      () => `https://${publicHost()}@${obfuscateV4(rng, randomBlockedV4(rng))}/`,
      () => `https://${publicHost()}\\@${publicHost()}/`,
      () => `https:\\\\${publicHost()}/`,
      () => `https://${publicHost()}\\.evil.com/`,
      () => `${rng.pick(["http", "ftp", "file", "gopher", "ws", "wss", "data", "javascript", "blob"])}://${publicHost()}/`,
      () => rng.pick(["javascript:alert(1)", "data:text/html,<b>", "file:///etc/passwd", "about:blank"]),
      () => `https://${publicHost()}:${rng.pick([80, 8080, 8443, 1, 65535, 22])}/`,
      () => {
        const u = `https://${publicHost()}/`
        const at = rng.int(0, u.length)
        return `${u.slice(0, at)}${rng.pick([" ", "\t", "\n", "\r", "\u0000", "\u007f", "\u000b"])}${u.slice(at)}`
      },
      () => rng.pick(["", "https://", "https:///", "https://:443/", "https://./", "https://../", "//example.com"]),
      () => `https://[${randomPublicV6(rng)}%25eth0]/`,
    ]
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("ssrf-host-blocked", i, () => {
        const url = rng.pick(generators)()
        expectSsrfRefusal(() => assertSafeOutboundUrl(url), JSON.stringify(url))
        counter.tick()
      })
    }
  })

  it("accepts clearly public hosts and IPs", async () => {
    const rng = root.fork(4)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("ssrf-public", i, async () => {
        const kind = rng.int(0, 2)
        let host: string
        let ip: string | undefined
        if (kind === 0) {
          host = shuffleCase(rng, randomPublicHost(rng)) + (rng.bool(0.1) ? "." : "")
        } else if (kind === 1) {
          const o = randomPublicV4(rng)
          host = o.join(".")
          ip = host
        } else {
          ip = randomPublicV6(rng)
          host = `[${ip}]`
        }
        const url = wrapUrl(rng, host)
        const parsed = assertSafeOutboundUrl(url)
        assertAcceptedUrlIsSafe(parsed, url)
        const viaEffect = await failureOf(validateOutboundUrl(url))
        expect(viaEffect.ok).toBe(true)
        if (ip !== undefined) {
          assertSafeIp(ip)
          assertSafeResolvedIp(url, ip)
        }
        // allowedHosts gates on the exact canonical hostname.
        const canonical = parsed.hostname.toLowerCase().replace(/\.+$/, "")
        expect(assertSafeOutboundUrl(url, { allowedHosts: [canonical.toUpperCase()] }).hostname).toBe(parsed.hostname)
        expectSsrfRefusal(() => assertSafeOutboundUrl(url, { allowedHosts: [`other-${canonical}`] }), `allowlist ${url}`)
        counter.tick()
      })
    }
  })

  it("never throws anything except SsrfViolationError on random and non-string input", async () => {
    const rng = root.fork(5)
    const nonStrings: ReadonlyArray<unknown> = [null, undefined, 42, {}, [], true, Symbol("s"), 10n, () => "https://x.com"]
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("ssrf-random", i, async () => {
        const raw: unknown = rng.bool(0.05)
          ? rng.pick(nonStrings)
          : rng.pick([
              rng.string(60),
              `https://${rng.string(30)}`,
              `https://${rng.string(12)}.${rng.pick(PUBLIC_TLDS)}${rng.string(10)}`,
              `https://[${rng.string(20)}]/`,
            ])
        const err = thrownBy(() => assertSafeOutboundUrl(raw as string))
        if (err === undefined) {
          assertAcceptedUrlIsSafe(assertSafeOutboundUrl(raw as string), raw as string)
        } else if (!(err instanceof SsrfViolationError)) {
          throw new Error(`assertSafeOutboundUrl(${String(raw)}) threw ${describeValue(err)}`)
        }
        const effect = await failureOf(validateOutboundUrl(raw as string))
        if (!effect.ok) expect(effect.error).toBeInstanceOf(SsrfViolationError)
        const ipErr = thrownBy(() => assertSafeIp(raw as string))
        if (ipErr !== undefined && !(ipErr instanceof SsrfViolationError)) {
          throw new Error(`assertSafeIp(${String(raw)}) threw ${describeValue(ipErr)}`)
        }
        counter.tick()
      })
    }
  })

  it("assertNotRedirectResponse refuses exactly the redirect responses", async () => {
    const rng = root.fork(6)
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("ssrf-redirect", i, () => {
        const status = rng.int(100, 599)
        const redirected = rng.bool(0.2)
        const location = rng.bool() ? `https://${randomPublicHost(rng)}/` : null
        const err = thrownBy(() =>
          assertNotRedirectResponse("https://example.com/", {
            status,
            redirected,
            headers: { get: (name: string) => (name === "location" ? location : null) },
          }),
        )
        const shouldRefuse = redirected || (status >= 300 && status < 400)
        if (shouldRefuse) expect(err).toBeInstanceOf(SsrfViolationError)
        else expect(err).toBeUndefined()
        counter.tick()
      })
    }
  })
})

function o4(rng: Rng): string {
  return randomBlockedV4(rng).join(".")
}

// ---------------------------------------------------------------------------
// Integrity verifier
// ---------------------------------------------------------------------------

const SAFE_SEGMENT_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-~"

function randomSegment(rng: Rng): string {
  for (;;) {
    let s = ""
    const len = rng.int(1, 10)
    for (let i = 0; i < len; i++) s += SAFE_SEGMENT_CHARS[rng.int(0, SAFE_SEGMENT_CHARS.length - 1)]!
    if (rng.bool(0.1)) s += rng.pick(["é", "𝔘", "%20", "%41"])
    if (s !== "." && s !== "..") return s
  }
}

function randomCanonicalPath(rng: Rng): string {
  return `/${Array.from({ length: rng.int(1, 4) }, () => randomSegment(rng)).join("/")}`
}

function hostilePath(rng: Rng): string {
  const segs = Array.from({ length: rng.int(1, 3) }, () => randomSegment(rng))
  const at = rng.int(0, segs.length)
  const insert = (s: string) => {
    const copy = [...segs]
    copy.splice(at, 0, s)
    return `/${copy.join("/")}`
  }
  const base = `/${segs.join("/")}`
  switch (rng.int(0, 15)) {
    case 0:
      return insert("..")
    case 1:
      return insert(".")
    case 2:
      return insert(shuffleCase(rng, "%2e%2e"))
    case 3:
      return insert(shuffleCase(rng, rng.pick(["%2e", ".%2e", "%2e.", "%2e%2e"])))
    case 4:
      return `${base}${shuffleCase(rng, rng.pick(["%2f", "%5c", "%00"]))}x`
    case 5:
      return base.replace("/", "\\")
    case 6:
      return `${base}\\x`
    case 7:
      return `${base}${String.fromCharCode(rng.int(0, 0x1f))}`
    case 8:
      return `${base}\u007f`
    case 9:
      return `${base}${rng.pick(["?", "#"])}x`
    case 10:
      return base.replace("/", "//")
    case 11:
      return `${base}/`
    case 12:
      return rng.pick(["/", "", "//", "///"])
    case 13:
      return `${base}//${randomSegment(rng)}`
    case 14:
      return `../${segs.join("/")}`
    default:
      return `/./${segs.join("/")}`
  }
}

function percentDecodeLoose(segment: string): string {
  return segment.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
}

function expectPathRefusal(raw: unknown): void {
  const err = thrownBy(() => normalizeCanonicalResourcePath(raw as string))
  if (err === undefined) throw new Error(`normalizeCanonicalResourcePath(${JSON.stringify(raw)}) accepted a hostile path`)
  if (!(err instanceof InvalidResourcePathError)) {
    throw new Error(`normalizeCanonicalResourcePath(${JSON.stringify(raw)}) threw ${describeValue(err)}`)
  }
}

function assertCanonicalPathProperties(normalized: string): void {
  expect(normalized.startsWith("/")).toBe(true)
  expect(normalizeCanonicalResourcePath(normalized)).toBe(normalized)
  expect(normalized.includes("//")).toBe(false)
  expect(normalized.includes("\\")).toBe(false)
  expect(/[\u0000-\u001f\u007f?#]/.test(normalized)).toBe(false)
  for (const seg of normalized.slice(1).split("/")) {
    expect(seg.length).toBeGreaterThan(0)
    expect(seg).not.toBe(".")
    expect(seg).not.toBe("..")
    const decoded = percentDecodeLoose(seg)
    // No segment may be a dot segment in any percent-encoding mix (".%2e", "%2E.", "%2e%2E", ...).
    expect(decoded === "." || decoded === "..").toBe(false)
  }
}

async function expectEffectFailure(
  effect: Effect.Effect<unknown, unknown>,
  ctor: abstract new (...args: never[]) => unknown,
  what: string,
): Promise<void> {
  const out = await failureOf(effect)
  if (out.ok) throw new Error(`${what}: expected ${ctor.name}, but verification succeeded (soft-fail)`)
  if (!(out.error instanceof ctor)) throw new Error(`${what}: expected ${ctor.name}, got ${describeValue(out.error)}`)
}

const ALGS: ReadonlyArray<SriAlgorithm> = ["sha256", "sha384", "sha512"]

interface SealedCase {
  readonly files: Map<string, Uint8Array>
  readonly canonicalPaths: ReadonlyArray<string>
  readonly bytesByCanonical: ReadonlyMap<string, Uint8Array>
  readonly manifest: AppManifest
  readonly integrity: string
  readonly appName: string
  readonly appVersion: string
  readonly creator: string | undefined
}

async function randomSealedCase(rng: Rng): Promise<SealedCase> {
  const canonicalPaths: Array<string> = []
  const seen = new Set<string>()
  const count = rng.int(1, 5)
  while (canonicalPaths.length < count) {
    const p = randomCanonicalPath(rng)
    if (!seen.has(p)) {
      seen.add(p)
      canonicalPaths.push(p)
    }
  }
  const files = new Map<string, Uint8Array>()
  const bytesByCanonical = new Map<string, Uint8Array>()
  for (const p of canonicalPaths) {
    const bytes = rng.bytes(rng.bool(0.1) ? 0 : rng.int(1, 120))
    files.set(rng.bool(0.3) ? p.slice(1) : p, bytes)
    bytesByCanonical.set(p, bytes)
  }
  const appName = `app${rng.int(0, 1_000_000)}`
  const appVersion = `${rng.int(0, 9)}.${rng.int(0, 9)}.${rng.int(0, 99)}`
  const creator = rng.bool() ? rng.hex(20) : undefined
  const caps = rng.subset(ALL_CAPABILITIES)
  const sealed = await sealManifest(files, {
    appName,
    appVersion,
    entrypoint: rng.pick(canonicalPaths),
    capabilities: rng.bool(0.2) ? [...caps, ...caps] : caps,
    algorithm: rng.pick(ALGS),
    ...(creator !== undefined ? { creator } : {}),
    ...(rng.bool(0.3) ? { sources: [randomSegment(rng)] } : {}),
  })
  return { files, canonicalPaths, bytesByCanonical, manifest: sealed.manifest, integrity: sealed.manifestIntegrity, appName, appVersion, creator }
}

describe("integrity/verifier.ts", () => {
  it("normalizeCanonicalResourcePath refuses every hostile class", async () => {
    const rng = root.fork(10)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("path-hostile", i, () => {
        expectPathRefusal(hostilePath(rng))
        counter.tick()
      })
    }
    for (const raw of [null, undefined, 42, {}, ["/a"]]) expectPathRefusal(raw)
  })

  it("normalizeCanonicalResourcePath canonicalizes idempotently", async () => {
    const rng = root.fork(11)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("path-canonical", i, () => {
        const p = rng.bool(0.5) ? randomCanonicalPath(rng) : rng.string(30)
        const raw = rng.bool(0.2) && p.startsWith("/") ? p.slice(1) : p
        const err = thrownBy(() => normalizeCanonicalResourcePath(raw))
        if (err !== undefined) {
          expect(err).toBeInstanceOf(InvalidResourcePathError)
        } else {
          const normalized = normalizeCanonicalResourcePath(raw)
          expect(normalized).toBe(raw.startsWith("/") ? raw : `/${raw}`)
          assertCanonicalPathProperties(normalized)
        }
        counter.tick()
      })
    }
    // Every percent-encoding mix of a dot segment is refused.
    for (const seg of [".%2e", "%2e.", ".%2E", "%2E.", "%2e%2E", "%2E", "%2e"]) {
      expectPathRefusal(`/a/${seg}/b`)
      expectPathRefusal(`${seg}/b`)
      counter.tick(2)
    }
  })

  it("computeSri and parseSriAlgorithm agree", async () => {
    const rng = root.fork(12)
    for (let i = 0; i < iterations(150); i++) {
      await fuzzCase("sri", i, async () => {
        const alg = rng.pick(ALGS)
        const bytes = rng.bytes(rng.int(0, 64))
        const sri = await computeSri(bytes, alg)
        expect(parseSriAlgorithm(sri)).toBe(alg)
        expect(await computeSri(new Uint8Array(bytes), alg)).toBe(sri)
        expect(parseSriAlgorithm(rng.string(40))).toBeUndefined()
        counter.tick()
      })
    }
  })

  it("sealManifest -> verifyManifest -> verifyResourceBytes round trips and every mutation hard-fails", async () => {
    const rng = root.fork(13)
    for (let i = 0; i < iterations(60); i++) {
      await fuzzCase("integrity", i, async () => {
        const c = await randomSealedCase(rng)
        const { manifest, integrity, appName } = c
        const verified = await failureOf(
          verifyManifest(manifest, appName, integrity, {
            expectedAppVersion: c.appVersion,
            ...(c.creator !== undefined ? { expectedCreator: c.creator.toUpperCase().replace("0X", "0x") } : {}),
          }),
        )
        if (!verified.ok) throw new Error(`sealed manifest failed verification: ${describeValue(verified.error)}`)
        expect(verified.value).toBe(manifest)
        counter.tick()
        for (const p of c.canonicalPaths) {
          const bytes = c.bytesByCanonical.get(p)!
          const ok = await failureOf(verifyResourceBytes(manifest, rng.bool(0.3) ? p.slice(1) : p, bytes))
          if (!ok.ok) throw new Error(`resource ${p} failed verification: ${describeValue(ok.error)}`)
          expect(ok.value).toBe(bytes)
          counter.tick()
        }

        // Every single-bit flip of one resource (exhaustive for small resources).
        const victim = rng.pick(c.canonicalPaths)
        const original = c.bytesByCanonical.get(victim)!
        const totalBits = original.length * 8
        const bitsToFlip =
          totalBits <= 64 * 8
            ? Array.from({ length: totalBits }, (_, b) => b)
            : Array.from({ length: 128 }, () => rng.int(0, totalBits - 1))
        for (const bit of bitsToFlip) {
          const flipped = new Uint8Array(original)
          flipped[bit >> 3] = flipped[bit >> 3]! ^ (1 << (bit & 7))
          await expectEffectFailure(verifyResourceBytes(manifest, victim, flipped), IntegrityMismatchError, `bit ${bit} of ${victim}`)
          counter.tick()
        }
        // Truncation and extension.
        await expectEffectFailure(
          verifyResourceBytes(manifest, victim, new Uint8Array([...original, rng.int(0, 255)])),
          IntegrityMismatchError,
          "extended",
        )
        if (original.length > 0) {
          await expectEffectFailure(verifyResourceBytes(manifest, victim, original.slice(1)), IntegrityMismatchError, "truncated")
        }
        counter.tick(2)

        // Swapped digests between two resources with different contents.
        if (c.canonicalPaths.length >= 2) {
          const [a, b] = rng.subset(c.canonicalPaths, 1).slice(0, 2) as [string, string]
          const ba = c.bytesByCanonical.get(a)!
          const bb = c.bytesByCanonical.get(b)!
          if (manifest.resources[a] !== manifest.resources[b]) {
            const swapped: AppManifest = {
              ...manifest,
              resources: { ...manifest.resources, [a]: manifest.resources[b]!, [b]: manifest.resources[a]! },
            }
            await expectEffectFailure(verifyManifest(swapped, appName, integrity), SelfClaimMismatchError, "swapped digests manifest")
            await expectEffectFailure(verifyResourceBytes(swapped, a, ba), IntegrityMismatchError, "swapped digest a")
            await expectEffectFailure(verifyResourceBytes(swapped, b, bb), IntegrityMismatchError, "swapped digest b")
            counter.tick(3)
          }
        }

        // Unlisted and non-canonical paths.
        for (let u = 0; u < 4; u++) {
          const p = randomCanonicalPath(rng)
          if (Object.prototype.hasOwnProperty.call(manifest.resources, p)) continue
          await expectEffectFailure(verifyResourceBytes(manifest, p, original), UnlistedResourceError, `unlisted ${p}`)
          counter.tick()
        }
        for (const p of ["/__proto__", "/constructor", "/toString", "/hasOwnProperty"]) {
          if (Object.prototype.hasOwnProperty.call(manifest.resources, p)) continue
          await expectEffectFailure(verifyResourceBytes(manifest, p, original), UnlistedResourceError, `unlisted ${p}`)
          counter.tick()
        }
        await expectEffectFailure(verifyResourceBytes(manifest, hostilePath(rng), original), InvalidResourcePathError, "hostile path")
        counter.tick()

        // Self-claim mutations.
        await expectEffectFailure(verifyManifest(manifest, `${appName}x`, integrity), SelfClaimMismatchError, "expected appName")
        await expectEffectFailure(
          verifyManifest(manifest, appName, integrity, { expectedAppVersion: `${c.appVersion}.1` }),
          SelfClaimMismatchError,
          "expected appVersion",
        )
        await expectEffectFailure(
          verifyManifest(manifest, appName, integrity, { expectedCreator: rng.hex(20) }),
          SelfClaimMismatchError,
          "expected creator",
        )
        await expectEffectFailure(
          verifyManifest(manifest, appName, rng.pick(["", "sha384-", "sha1-abc", rng.string(20)]), {}),
          IntegrityMismatchError,
          "malformed expected integrity",
        )
        counter.tick(4)
        const otherCanonical = c.canonicalPaths.find((p) => p !== manifest.entrypoint)
        const extraPath = randomCanonicalPath(rng)
        const mutations: ReadonlyArray<readonly [string, AppManifest]> = [
          ["appName", { ...manifest, appName: `${manifest.appName}z` }],
          ["appVersion", { ...manifest, appVersion: `${manifest.appVersion}-1` }],
          ["creator", { ...manifest, creator: rng.hex(20) }],
          ["resources+", { ...manifest, resources: { ...manifest.resources, [extraPath]: integrity } }],
          ["capabilities", { ...manifest, capabilities: [...manifest.capabilities, "app:publish" as Capability] }],
          ["sources", { ...manifest, sources: [...(manifest.sources ?? []), "evil"] }],
          ...(otherCanonical !== undefined
            ? ([["entrypoint", { ...manifest, entrypoint: otherCanonical }]] as const)
            : []),
          ...(c.canonicalPaths.length >= 2
            ? ([
                [
                  "resources-",
                  {
                    ...manifest,
                    resources: Object.fromEntries(
                      Object.entries(manifest.resources).filter(([k]) => k !== otherCanonical),
                    ),
                  },
                ],
              ] as const)
            : []),
        ]
        for (const [label, mutated] of mutations) {
          if (label === "resources+" && Object.prototype.hasOwnProperty.call(manifest.resources, extraPath)) continue
          // The claimed name must match for the integrity check to be the deciding gate.
          const expectedName = label === "appName" ? mutated.appName : appName
          await expectEffectFailure(verifyManifest(mutated, expectedName, integrity), SelfClaimMismatchError, `mutation ${label}`)
          counter.tick()
        }
      })
    }
  })

  it("sealManifest refuses duplicate canonical paths, hostile paths and a missing entrypoint", async () => {
    const rng = root.fork(14)
    for (let i = 0; i < iterations(120); i++) {
      await fuzzCase("seal-hostile", i, async () => {
        const p = randomCanonicalPath(rng)
        const kind = rng.int(0, 2)
        if (kind === 0) {
          const err = await rejectionOf(() =>
            sealManifest({ [p]: "a", [p.slice(1)]: "b" }, { appName: "a", appVersion: "1.0.0", entrypoint: p, capabilities: [] }),
          )
          expect(err).toBeInstanceOf(DuplicateCanonicalPathError)
        } else if (kind === 1) {
          const err = await rejectionOf(() =>
            sealManifest({ [p]: "a", [hostilePath(rng)]: "b" }, { appName: "a", appVersion: "1.0.0", entrypoint: p, capabilities: [] }),
          )
          expect(err).toBeInstanceOf(InvalidResourcePathError)
        } else {
          const other = `${p}x`
          const err = await rejectionOf(() =>
            sealManifest({ [p]: "a" }, { appName: "a", appVersion: "1.0.0", entrypoint: other, capabilities: [] }),
          )
          expect(err).toBeInstanceOf(UnlistedResourceError)
        }
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// Integrity Vite plugin scanners (sealHtml, extractModuleSpecifiers)
// ---------------------------------------------------------------------------

const HTML_PIN = "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const HTML_PINS = { "/app.js": HTML_PIN, "/favicon.ico": HTML_PIN } as const

function evilTag(rng: Rng): string {
  return rng.pick([
    '<script src="https://evil.example/x.js"></script>',
    "<SCRIPT SRC=https://evil.example/x.js></SCRIPT>",
    "<script src='//evil.example/x.js'></script>",
    '<script type="module" src="https://evil.example/m.js" async></script>',
    "<link rel=stylesheet href=https://evil.example/x.css>",
    '<link rel="modulepreload" href="//evil.example/p.js">',
  ])
}

/** Benign markup: no unpinned resource, no comment opener that could swallow later tags. */
function benignFiller(rng: Rng): string {
  const parts: Array<string> = []
  for (let k = rng.int(0, 4); k > 0; k--) {
    parts.push(
      rng.pick([
        '<div class="x">text</div>',
        "<p>hello &amp; bye</p>",
        '<meta charset="utf-8">',
        "<link rel=icon href=/favicon.ico>",
        '<link rel="icon" href="/favicon.ico">',
        '<span title="a > b">x</span>',
        "<!-- benign comment -->",
        "<!---->",
        '<script src="/app.js" data-note="a > b \'c\'"></script>',
        "<img alt=it's src=/favicon.ico>",
        "\n  ",
      ]),
    )
  }
  return parts.join("")
}

/** A construct after which the browser is back in normal markup, but a naive scanner is not. */
function scannerHider(rng: Rng): string {
  switch (rng.int(0, 5)) {
    case 0:
      return "<!-->"
    case 1:
      return "<!--->"
    case 2:
      return `<!-- ${rng.pick(["x", "a - b", "-", ""])} --!>`
    case 3:
      return `<link rel=icon href=/favicon.ico a=${rng.pick(["it's", "o'clock", 'say"hi', "x'\"y"])}>`
    case 4:
      return `<script src=/app.js a=${rng.pick(["it's", 'q"q'])}></script>`
    default:
      // A quoted value containing ">" must not end the tag early.
      return '<link rel=icon href="/favicon.ico" title="x > y \'z\'">'
  }
}

function expectSealRefusal(html: string): void {
  const err = thrownBy(() => sealHtml(html, HTML_PINS))
  if (err === undefined) throw new Error(`sealHtml accepted an unpinned external resource: ${JSON.stringify(html)}`)
  if (!(err instanceof Error) || !/non-same-origin/.test(err.message)) {
    throw new Error(`sealHtml threw the wrong error for ${JSON.stringify(html)}: ${describeValue(err)}`)
  }
}

const CONTROL_KEYWORDS = ["if", "while", "for", "with"] as const

function jsCondition(rng: Rng, keyword: string): string {
  if (keyword === "for") return rng.pick(["let i = 0; i < n; i++", "const k in o", "const v of xs", ";;"])
  return rng.pick(["x", "a.b(c)", "(y)", "i < n", "f(g(1))", "!done", "s.length"])
}

describe("integrity/vite-plugin.ts scanners", () => {
  it("sealHtml refuses an unpinned external resource hidden behind scanner-confusing markup", async () => {
    const rng = root.fork(15)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("seal-html-hidden", i, () => {
        const html =
          `<html><head>${benignFiller(rng)}<script src="/app.js"></script>${benignFiller(rng)}` +
          `${scannerHider(rng)}${benignFiller(rng)}${evilTag(rng)}${benignFiller(rng)}` +
          `${rng.bool() ? scannerHider(rng) : ""}${rng.bool() ? "<!-- -->" : ""}</head></html>`
        expectSealRefusal(html)
        counter.tick()
      })
    }
  })

  it("sealHtml seals pinned markup and leaves real comments alone", async () => {
    const rng = root.fork(16)
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("seal-html-benign", i, () => {
        // An external script inside a real comment is inert in the browser and in the scanner.
        const commented = rng.bool(0.6) ? `<!-- ${evilTag(rng)} -->` : ""
        const html =
          `<html><head>${benignFiller(rng)}<script src="/app.js"${rng.bool() ? ' data-x="a > b"' : ""}></script>` +
          `${benignFiller(rng)}${commented}${benignFiller(rng)}</head></html>`
        const err = thrownBy(() => sealHtml(html, HTML_PINS))
        if (err !== undefined) throw new Error(`sealHtml refused benign markup ${JSON.stringify(html)}: ${describeValue(err)}`)
        const sealed = sealHtml(html, HTML_PINS)
        expect(sealed).toContain(`integrity="${HTML_PIN}"`)
        expect(sealed).toContain('type="importmap"')
        // Sealing twice is refused.
        expect(() => sealHtml(sealed, HTML_PINS)).toThrow(Error)
        counter.tick()
      })
    }
  })

  it("extractModuleSpecifiers finds an import hidden after a regex literal that follows a control header", async () => {
    const rng = root.fork(17)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("module-spec-regex", i, () => {
        const keyword = rng.pick(CONTROL_KEYWORDS)
        const quote = rng.pick(["'", '"', "`"])
        const regexBody = rng.pick([quote, `a${quote}b`, `[${quote}]`, `${quote}+`, `\\/${quote}`])
        const evil = `https://evil.example/${i}.js`
        const prefix = rng.pick(["", "const a = 1;\n", "let x = f(y) / 2;\n", "// lead\n"])
        const after = rng.pick(["", ".test(y)", ".exec(s)", "g"])
        const sep = rng.pick(["; ", ";\n", "\n"])
        const importStmt = rng.pick([`import "${evil}"`, `import x from "${evil}"`, `export * from "${evil}"`, `import("${evil}")`])
        const src = `${prefix}${keyword} (${jsCondition(rng, keyword)}) /${regexBody}/${after}${sep}${importStmt}; //${quote}/`
        const specs = extractModuleSpecifiers(src)
        if (!specs.includes(evil)) throw new Error(`hidden import missed in ${JSON.stringify(src)}: got ${JSON.stringify(specs)}`)
        counter.tick()
      })
    }
  })

  it("extractModuleSpecifiers treats a slash after a call or parenthesized expression as division", async () => {
    const rng = root.fork(18)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("module-spec-division", i, () => {
        const lines: Array<string> = []
        const expected: Array<string> = []
        for (let k = rng.int(1, 4); k > 0; k--) {
          const lhs = rng.pick([
            `f(${rng.pick(["a", "1", "g(2)", '"/"'])})`,
            `(${rng.pick(["a", "a + b", "x / 2"])})`,
            `o.${rng.pick(["if", "while", "for", "with", "run"])}(a)`,
            "arr[0]",
            "x",
          ])
          const str = rng.pick(['"/"', "'a/b'", '"//x"', "'/*'", '"*/"', '"import \'https://evil.example/s.js\'"'])
          lines.push(`const r${k} = ${lhs} / ${rng.pick(["2", "b", "(c)"])}${rng.bool() ? " / z" : ""} + g(${str});`)
          const spec = `./ok${i}-${k}.js`
          expected.push(spec)
          lines.push(
            rng.pick([`import "${spec}";`, `import { a${k} } from "${spec}";`, `export * from "${spec}";`, `const m${k} = import("${spec}");`]),
          )
        }
        const src = lines.join(rng.pick(["\n", " "]))
        expect(extractModuleSpecifiers(src)).toEqual(expected)
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// Broker boundaries
// ---------------------------------------------------------------------------

/** No character in this alphabet can start any executable-sink pattern (`<`, `:` and `=` are absent). */
const CLEAN_ALPHABET = "abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,;!?/()[]{}'\"-_+*&^%$@~`|\\\u00e9"

function cleanText(rng: Rng, max: number): string {
  let s = ""
  const len = rng.int(0, max)
  for (let i = 0; i < len; i++) s += CLEAN_ALPHABET[rng.int(0, CLEAN_ALPHABET.length - 1)]!
  return s
}

function sinkVariant(rng: Rng): string {
  const sink = rng.pick([
    "<script>",
    "< script src=x>",
    "</script >",
    "javascript:",
    "javascript :",
    "vbscript:",
    "data:text/html,",
    "data : text/html",
    "data:application/xhtml+xml",
    "<iframe>",
    "< iframe src=x",
    "srcdoc=",
    '<img src="x" onerror=',
    "<body onload =",
    "<a href=x onclick=",
    "<div onmouseover=",
    "<input onfocus=",
  ])
  // A leading separator: attribute patterns such as `srcdoc=` anchor on a word boundary, and HTML
  // attributes are always preceded by whitespace, a quote or `/`.
  let out = ` ${shuffleCase(rng, sink)}`
  // NUL bytes inside the sink must not hide it.
  if (rng.bool(0.3)) {
    const at = rng.int(1, out.length - 1)
    out = `${out.slice(0, at)}\u0000${out.slice(at)}`
  }
  return out
}

function nestValue(rng: Rng, leaf: unknown, depth: number): unknown {
  let v: unknown = leaf
  for (let d = 0; d < depth; d++) {
    // `n` is written first so a random key equal to "n" cannot overwrite the nested value.
    v = rng.bool() ? [cleanText(rng, 5), v, rng.int(0, 9)] : { n: d, [cleanText(rng, 6) || "k"]: v }
  }
  return v
}

function expectSinkRefusal(body: () => unknown, what: string): void {
  const err = thrownBy(body)
  if (err === undefined) throw new Error(`${what}: executable sink was not detected`)
  if (!(err instanceof BrokerExecutableSinkError)) throw new Error(`${what}: threw ${describeValue(err)}`)
}

function streamResponse(chunks: ReadonlyArray<Uint8Array>, headers: Record<string, string>, nullBody: boolean): Response {
  if (nullBody) return new Response(null, { headers })
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!)
      else controller.close()
    },
  })
  return new Response(stream, { headers })
}

describe("broker.ts boundaries", () => {
  it("assertNoExecutableSink passes clean payloads and refuses every sink in raw text or parsed JSON", async () => {
    const rng = root.fork(20)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("sink", i, () => {
        const mode = rng.int(0, 3)
        if (mode === 0) {
          const text = cleanText(rng, 200)
          const parsed = nestValue(rng, cleanText(rng, 30), rng.int(0, 6))
          expect(thrownBy(() => assertNoExecutableSink("op", text, parsed))).toBeUndefined()
          expect(thrownBy(() => assertNoExecutableSink("op", JSON.stringify(parsed), parsed))).toBeUndefined()
        } else if (mode === 1) {
          const text = `${cleanText(rng, 80)}${sinkVariant(rng)}${cleanText(rng, 80)}`
          expectSinkRefusal(() => assertNoExecutableSink("op", text), JSON.stringify(text))
        } else if (mode === 2) {
          // Sink only visible after JSON decoding (escaped in the raw text).
          const sink = sinkVariant(rng)
          const parsed = nestValue(rng, rng.bool() ? `${cleanText(rng, 10)}${sink}` : { [sink]: 1 }, rng.int(0, 12))
          const raw = JSON.stringify(parsed).replace(/</g, "\\u003c").replace(/:/g, "\\u003a").replace(/=/g, "\\u003d")
          expectSinkRefusal(() => assertNoExecutableSink("op", raw, parsed), JSON.stringify(raw))
        } else {
          // Raw text sink even with a clean parsed value.
          expectSinkRefusal(
            () => assertNoExecutableSink("op", `${cleanText(rng, 40)}${sinkVariant(rng)}`, cleanText(rng, 10)),
            "raw sink with clean parsed",
          )
        }
        counter.tick()
      })
    }
  })

  it("assertNoExecutableSink fails closed past its node scan budget", async () => {
    const rng = root.fork(22)
    for (let i = 0; i < iterations(20); i++) {
      await fuzzCase("sink-node-cap", i, () => {
        // A JSON-escaped sink hidden behind more filler nodes than the walk visits must be refused,
        // never silently passed (regression for the former fail-open 10_000-node cap).
        const parsed: Array<unknown> = [`${cleanText(rng, 5)}${sinkVariant(rng)}`]
        for (let k = 0, n = rng.int(10_001, 12_000); k < n; k++) parsed.push(k)
        const raw = JSON.stringify(parsed).replace(/</g, "\\u003c").replace(/:/g, "\\u003a").replace(/=/g, "\\u003d")
        expectSinkRefusal(() => assertNoExecutableSink("op", raw, parsed), "node cap")
        counter.tick()
      })
    }
  })

  it("readBoundedResponseBody enforces the byte bound exactly", async () => {
    const rng = root.fork(21)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("bounded-body", i, async () => {
        const maxBytes = rng.pick([0, 1, 16, 1024, rng.int(0, 4096)])
        const nullBody = rng.bool(0.05)
        const size = nullBody
          ? 0
          : rng.pick([0, Math.max(0, maxBytes - 1), maxBytes, maxBytes + 1, maxBytes + rng.int(2, 300), rng.int(0, 2 * maxBytes + 2)])
        const body = rng.bytes(size)
        const chunks: Array<Uint8Array> = []
        for (let off = 0; off < size; ) {
          if (rng.bool(0.1)) chunks.push(new Uint8Array(0))
          const len = Math.min(size - off, rng.int(1, Math.max(1, rng.pick([1, 7, 64, size]))))
          chunks.push(body.slice(off, off + len))
          off += len
        }
        const headers: Record<string, string> = {}
        const headerKind = rng.int(0, 6)
        if (headerKind === 1) headers["content-length"] = String(size)
        else if (headerKind === 2) headers["content-length"] = String(rng.int(0, Math.max(0, size)))
        else if (headerKind === 3) headers["content-length"] = String(size + rng.int(1, 5000))
        else if (headerKind === 4) headers["content-length"] = rng.pick(["abc", "-1", "1e3", "0x10", "", " "])
        else if (headerKind === 5) headers["content-length"] = rng.pick(["99999999999999999999", String(Number.MAX_SAFE_INTEGER + 2)])
        else if (headerKind === 6) headers["content-length"] = ` ${String(rng.int(0, 2 * maxBytes + 2))} `

        const res = streamResponse(chunks, headers, nullBody)
        // Reference: the guard reads the header back from the Response, so model what it observes.
        const observed = res.headers.get("content-length")
        let refuse = size > maxBytes
        if (observed !== null && /^\d+$/.test(observed.trim())) {
          const declared = Number(observed.trim())
          if (!Number.isSafeInteger(declared) || declared > maxBytes) refuse = true
        }
        const controller = new AbortController()
        const err = await rejectionOf(() => readBoundedResponseBody(res, maxBytes, "op", controller))
        if (refuse) {
          if (!(err instanceof BrokerPayloadSizeError)) {
            throw new Error(`expected BrokerPayloadSizeError (size=${size}, max=${maxBytes}, cl=${String(observed)}), got ${describeValue(err)}`)
          }
          expect(controller.signal.aborted).toBe(true)
        } else {
          if (err !== undefined) throw new Error(`unexpected refusal (size=${size}, max=${maxBytes}): ${describeValue(err)}`)
          const res2 = streamResponse(chunks, headers, nullBody)
          const out = await readBoundedResponseBody(res2, maxBytes, "op")
          expect(out.byteLength).toBe(size)
          expect(out.byteLength).toBeLessThanOrEqual(maxBytes)
          expect(Buffer.from(out).equals(Buffer.from(body))).toBe(true)
        }
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// MCP JSON boundary
// ---------------------------------------------------------------------------

function randomSafeKey(rng: Rng): string {
  for (;;) {
    const k = rng.string(8)
    if (k !== "__proto__" && k !== "constructor" && k !== "prototype") return k
  }
}

function randomSafeJson(rng: Rng, depth: number, maxDepth: number): unknown {
  const leafOnly = depth >= maxDepth
  const kind = rng.int(0, leafOnly ? 3 : 5)
  switch (kind) {
    case 0:
      return null
    case 1:
      return rng.bool()
    case 2:
      return rng.pick([0, -0, 1.5, -42, Number.MAX_SAFE_INTEGER, 1e308, -1e-300, rng.int(-1e6, 1e6)])
    case 3:
      return rng.string(20)
    case 4:
      return Array.from({ length: rng.int(0, 4) }, () => randomSafeJson(rng, depth + 1, maxDepth))
    default: {
      const obj: Record<string, unknown> = rng.bool(0.1) ? (Object.create(null) as Record<string, unknown>) : {}
      for (let k = rng.int(0, 4); k > 0; k--) obj[randomSafeKey(rng)] = randomSafeJson(rng, depth + 1, maxDepth)
      return obj
    }
  }
}

class Point {
  constructor(readonly x: number) {}
}

function hostileJsonLeaf(rng: Rng): { readonly label: string; readonly make: () => unknown } {
  const options: ReadonlyArray<{ readonly label: string; readonly make: () => unknown }> = [
    { label: "function", make: () => () => 1 },
    { label: "symbol", make: () => Symbol("x") },
    { label: "bigint", make: () => 1n },
    { label: "undefined", make: () => undefined },
    { label: "NaN", make: () => Number.NaN },
    { label: "Infinity", make: () => rng.pick([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) },
    { label: "Date", make: () => new Date(0) },
    { label: "Map", make: () => new Map() },
    { label: "Set", make: () => new Set() },
    { label: "RegExp", make: () => /x/ },
    { label: "Uint8Array", make: () => new Uint8Array(2) },
    { label: "class", make: () => new Point(1) },
    { label: "Error", make: () => new Error("x") },
    { label: "getter", make: () => Object.defineProperty({}, "g", { get: () => 1, enumerable: true }) },
    { label: "__proto__", make: () => JSON.parse('{"__proto__": {"polluted": true}}') as unknown },
    { label: "constructor", make: () => ({ constructor: { prototype: { polluted: true } } }) },
    { label: "prototype", make: () => ({ prototype: 1 }) },
    { label: "symbol-key", make: () => ({ [Symbol("k")]: 1 }) },
    { label: "sparse", make: () => [1, , 3] },
    {
      label: "expando",
      make: () => Object.assign([1, 2], { extra: 1 }),
    },
    {
      label: "array-getter",
      make: () => Object.defineProperty([0], 0, { get: () => 1, enumerable: true }),
    },
    {
      label: "cycle",
      make: () => {
        const o: Record<string, unknown> = { a: 1 }
        o.self = rng.bool() ? o : [o]
        return o
      },
    },
  ]
  return rng.pick(options)
}

/** Places `leaf` at a random position inside `tree`, returning a new tree. */
function embed(rng: Rng, leaf: unknown, depth: number): unknown {
  if (depth === 0) return leaf
  // `z` is written first so a random key equal to "z" cannot overwrite the embedded leaf.
  return rng.bool() ? [rng.string(4), embed(rng, leaf, depth - 1)] : { z: 1, [randomSafeKey(rng)]: embed(rng, leaf, depth - 1) }
}

function expectJsonRefusal(value: unknown, options: Parameters<typeof assertSafeJsonValue>[1], what: string): void {
  const err = thrownBy(() => assertSafeJsonValue(value, options))
  if (err === undefined) throw new Error(`${what}: assertSafeJsonValue accepted a hostile value`)
  if (!(err instanceof UnsafeJsonBoundaryError)) throw new Error(`${what}: threw ${describeValue(err)}`)
}

describe("mcp/server.ts assertSafeJsonValue", () => {
  it("accepts random plain JSON and its round trip", async () => {
    const rng = root.fork(30)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("json-safe", i, () => {
        const v = randomSafeJson(rng, 0, rng.int(0, 8))
        assertSafeJsonValue(v)
        assertSafeJsonValue(JSON.parse(JSON.stringify(v)) as unknown)
        counter.tick()
      })
    }
  })

  it("refuses hostile leaves anywhere in the tree", async () => {
    const rng = root.fork(31)
    for (let i = 0; i < iterations(400); i++) {
      await fuzzCase("json-hostile", i, () => {
        const leaf = hostileJsonLeaf(rng)
        const value = embed(rng, leaf.make(), rng.int(0, 8))
        expectJsonRefusal(value, undefined, leaf.label)
        counter.tick()
      })
    }
  })

  it("enforces depth, size, array-length and node-count bounds exactly", async () => {
    const rng = root.fork(32)
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("json-bounds", i, () => {
        const roll = rng.int(0, 9)
        const mode = roll <= 2 ? 0 : roll <= 5 ? 1 : roll <= 8 ? 2 : 3
        if (mode === 0) {
          // Leaf at depth L; rejected iff L > maxDepth.
          const maxDepth = rng.bool(0.3) ? undefined : rng.int(0, 20)
          const limit = maxDepth ?? MAX_JSON_DEPTH
          const leafDepth = rng.pick([limit - 1, limit, limit + 1, rng.int(0, 40)])
          if (leafDepth < 0) return
          let v: unknown = rng.int(0, 9)
          for (let d = 0; d < leafDepth; d++) v = rng.bool() ? [v] : { k: v }
          const opts = maxDepth !== undefined ? { maxDepth } : undefined
          if (leafDepth > limit) expectJsonRefusal(v, opts, `depth ${leafDepth} > ${limit}`)
          else assertSafeJsonValue(v, opts)
        } else if (mode === 1) {
          // Serialized size; a plain ASCII string serializes to length + 2 bytes.
          const maxBytes = rng.int(2, 4096)
          const len = rng.pick([maxBytes - 3, maxBytes - 2, maxBytes - 1, rng.int(0, 2 * maxBytes)])
          if (len < 0) return
          const v = "a".repeat(len)
          if (len + 2 > maxBytes) expectJsonRefusal(v, { maxBytes }, `size ${len + 2} > ${maxBytes}`)
          else assertSafeJsonValue(v, { maxBytes })
        } else if (mode === 2) {
          const maxArrayLength = rng.bool(0.2) ? undefined : rng.int(0, 64)
          const limit = maxArrayLength ?? MAX_JSON_ARRAY_LENGTH
          const len = rng.pick([limit, limit + 1, rng.int(0, limit + 3)])
          const v = new Array<number>(len).fill(0)
          const opts = maxArrayLength !== undefined ? { maxArrayLength } : undefined
          if (len > limit) expectJsonRefusal(v, opts, `array ${len} > ${limit}`)
          else assertSafeJsonValue(v, opts)
          // Holey arrays of huge declared length must fail fast without iteration.
          expectJsonRefusal(new Array(2 ** 32 - 1), undefined, "huge holey array")
        } else {
          // DAG node explosion: shared children are re-walked and counted.
          const inner = new Array<number>(rng.int(400, 600)).fill(1)
          const outer = new Array<unknown>(rng.int(260, 400)).fill(inner)
          expectJsonRefusal(outer, { maxBytes: 64 * 1024 * 1024 }, "node explosion")
        }
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// Copy-on-write VFS
// ---------------------------------------------------------------------------

function vfsNormalize(raw: string): string | undefined {
  if (!raw.startsWith("/") || raw.includes("..") || raw.includes("\0")) return undefined
  return raw.replace(/\/+/g, "/")
}

function randomVfsPath(rng: Rng): string {
  const pool = ["/a", "/a/b", "/a//b", "//a", "/b/c.txt", "/b//c.txt", "/c", "/d/e/f", "/d/e//f"]
  const hostile = ["a", "", "/a/../b", "/..", "/a\0b", "relative/x", "/a/..hidden"]
  return rng.bool(0.12) ? rng.pick(hostile) : rng.pick(pool)
}

async function checkVfsAgainstModel(vfs: VfsServiceShape, model: ReadonlyMap<string, Uint8Array>, rng: Rng): Promise<void> {
  const listed = await Effect.runPromise(vfs.list())
  expect(listed).toEqual([...model.keys()].sort())
  const prefix = rng.pick(["/", "/a", "/b", "/d/e", "/zz"])
  expect(await Effect.runPromise(vfs.list(prefix))).toEqual([...model.keys()].filter((k) => k.startsWith(prefix)).sort())
}

describe("services/vfs.ts makeCowVfs", () => {
  it("random write/delete/read/snapshot/revert/fork sequences agree with a reference model", async () => {
    const rng = root.fork(40)
    let caseIndex = 0
    for (let seq = 0; seq < iterations(50); seq++) {
      const parent = new Map<string, Uint8Array>()
      for (const p of ["/a", "/b/c.txt"]) if (rng.bool()) parent.set(p, rng.bytes(rng.int(0, 8)))
      const parentCopy = new Map([...parent].map(([k, v]) => [k, new Uint8Array(v)] as const))
      let vfs = makeCowVfs(parent)
      let model = new Map<string, Uint8Array>(parent)
      const snaps: Array<{ readonly id: { readonly id: string; readonly createdAtMs: number }; readonly state: Map<string, Uint8Array> }> = []
      for (let step = 0; step < 40; step++) {
        await fuzzCase("vfs", caseIndex++, async () => {
          const raw = randomVfsPath(rng)
          const path = vfsNormalize(raw)
          switch (rng.int(0, 7)) {
            case 0:
            case 1: {
              const bytes = rng.bytes(rng.int(0, 16))
              const out = await failureOf(vfs.writeFile(raw, bytes))
              if (path === undefined) {
                expect(out.ok).toBe(false)
                if (!out.ok) expect(out.error).toBeInstanceOf(VfsError)
              } else {
                expect(out.ok).toBe(true)
                model.set(path, new Uint8Array(bytes))
                // Mutating the caller's buffer after the write must not change stored bytes.
                if (bytes.length > 0) bytes[0] = bytes[0]! ^ 0xff
              }
              break
            }
            case 2: {
              const out = await failureOf(vfs.deleteFile(raw))
              if (path === undefined) {
                expect(out.ok).toBe(false)
                if (!out.ok) expect(out.error).toBeInstanceOf(VfsError)
              } else {
                expect(out.ok).toBe(true)
                model.delete(path)
              }
              break
            }
            case 3: {
              const out = await failureOf(vfs.readFile(raw))
              const expected = path === undefined ? undefined : model.get(path)
              if (expected === undefined) {
                expect(out.ok).toBe(false)
                if (!out.ok) expect(out.error).toBeInstanceOf(VfsError)
              } else {
                if (!out.ok) throw new Error(`read ${raw} failed: ${describeValue(out.error)}`)
                expect(Buffer.from(out.value).equals(Buffer.from(expected))).toBe(true)
                // Mutating a read result must not change stored bytes.
                if (out.value.length > 0) out.value[0] = out.value[0]! ^ 0xff
              }
              break
            }
            case 4: {
              const id = await Effect.runPromise(vfs.snapshot())
              expect(snaps.some((s) => s.id.id === id.id)).toBe(false)
              snaps.push({ id, state: new Map(model) })
              break
            }
            case 5: {
              if (snaps.length === 0 || rng.bool(0.15)) {
                const out = await failureOf(vfs.revert({ id: `snap-missing-${rng.int(0, 1e6)}`, createdAtMs: 0 }))
                expect(out.ok).toBe(false)
                if (!out.ok) expect(out.error).toBeInstanceOf(VfsError)
              } else {
                const snap = rng.pick(snaps)
                await Effect.runPromise(vfs.revert(snap.id))
                model = new Map(snap.state)
              }
              break
            }
            case 6: {
              // Fork: the child starts from the merged view and is fully isolated from the parent.
              const child = await Effect.runPromise(vfs.forkOverlay())
              await checkVfsAgainstModel(child, model, rng)
              const anyPath = [...model.keys()][0]
              if (anyPath !== undefined) await Effect.runPromise(child.deleteFile(anyPath))
              await Effect.runPromise(child.writeFile("/fork-only", rng.bytes(3)))
              await checkVfsAgainstModel(vfs, model, rng)
              if (rng.bool(0.3)) {
                // Continue the sequence on the child.
                const childModel = new Map(model)
                if (anyPath !== undefined) childModel.delete(anyPath)
                childModel.set("/fork-only", await Effect.runPromise(child.readFile("/fork-only")))
                vfs = child
                model = childModel
                snaps.length = 0
              }
              break
            }
            default:
              await checkVfsAgainstModel(vfs, model, rng)
          }
          counter.tick()
        })
      }
      await checkVfsAgainstModel(vfs, model, rng)
      // The parent map handed to makeCowVfs is never mutated by overlay writes.
      expect([...parent.keys()]).toEqual([...parentCopy.keys()])
      for (const [k, v] of parentCopy) expect(Buffer.from(parent.get(k)!).equals(Buffer.from(v))).toBe(true)
    }
  })
})

// Keep HOSTILE_NUMBERS in play for numeric option fuzzing of the JSON bounds.
describe("hostile numeric options", () => {
  it("assertSafeJsonValue rejects non-finite numbers from the shared hostile list", async () => {
    let i = 0
    for (const n of HOSTILE_NUMBERS) {
      await fuzzCase("json-hostile-number", i++, () => {
        if (Number.isFinite(n)) assertSafeJsonValue({ n })
        else expectJsonRefusal({ n }, undefined, String(n))
        counter.tick()
      })
    }
  })
})
