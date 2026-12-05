import { Data, Effect } from "effect"

export class SsrfViolationError extends Data.TaggedError("SsrfViolationError")<{
  readonly url: string
  readonly reason: string
}> {}

export const SsrfBlockedError = SsrfViolationError
export type SsrfBlockedError = SsrfViolationError

export interface SafeOutboundUrlOptions {
  /** Allow explicit allowlist of canonical hostnames (still blocked if private/loopback IP). */
  readonly allowedHosts?: ReadonlyArray<string>
  /** Permit explicit non-443 HTTPS ports (default false: only standard HTTPS port 443). */
  readonly allowNonStandardPorts?: boolean
}

const BLOCKED_EXACT_HOSTS = new Set([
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
])

const BLOCKED_HOST_SUFFIXES = [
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

function fail(url: string, reason: string): never {
  throw new SsrfViolationError({ url, reason })
}

/**
 * Checks whether a canonical 4-octet IPv4 address falls inside any non-public,
 * loopback, RFC1918 private, link-local / cloud metadata, CGNAT, multicast, or reserved range.
 */
export function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): string | undefined {
  if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) {
    return "Invalid IPv4 octet range"
  }
  if (a === 0) return "IPv4 unspecified/this-network (0.0.0.0/8) is blocked"
  if (a === 10) return "IPv4 RFC1918 private range (10.0.0.0/8) is blocked"
  if (a === 100 && b >= 64 && b <= 127) return "IPv4 CGNAT range (100.64.0.0/10) is blocked"
  if (a === 127) return "IPv4 loopback range (127.0.0.0/8) is blocked"
  if (a === 169 && b === 254) return "IPv4 link-local / cloud metadata range (169.254.0.0/16) is blocked"
  if (a === 172 && b >= 16 && b <= 31) return "IPv4 RFC1918 private range (172.16.0.0/12) is blocked"
  if (a === 192 && b === 0 && c === 0) return "IPv4 IETF protocol range (192.0.0.0/24) is blocked"
  if (a === 192 && b === 0 && c === 2) return "IPv4 TEST-NET-1 (192.0.2.0/24) is blocked"
  if (a === 192 && b === 88 && c === 99) return "IPv4 6to4 relay anycast (192.88.99.0/24) is blocked"
  if (a === 192 && b === 168) return "IPv4 RFC1918 private range (192.168.0.0/16) is blocked"
  if (a === 198 && (b === 18 || b === 19)) return "IPv4 benchmark range (198.18.0.0/15) is blocked"
  if (a === 198 && b === 51 && c === 100) return "IPv4 TEST-NET-2 (198.51.100.0/24) is blocked"
  if (a === 203 && b === 0 && c === 113) return "IPv4 TEST-NET-3 (203.0.113.0/24) is blocked"
  if (a >= 224 && a <= 239) return "IPv4 multicast range (224.0.0.0/4) is blocked"
  if (a >= 240) return "IPv4 reserved/broadcast range (240.0.0.0/4) is blocked"
  return undefined
}

function parseStrictCanonicalIpv4(host: string): readonly [number, number, number, number] | undefined {
  const parts = host.split(".")
  if (parts.length !== 4) return undefined
  const out: Array<number> = []
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return undefined
    const n = Number(part)
    if (n < 0 || n > 255) return undefined
    out.push(n)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

/**
 * Detects hex (`0x7f000001`), octal (`0177.0.0.1`), single-integer (`2130706433`),
 * and shortened dotted (`127.1`, `127.0.1`) IPv4 obfuscations directly on the raw authority host.
 */
function detectObfuscatedIp(rawHost: string): string | undefined {
  const cleaned = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost
  if (cleaned.length === 0) return "Empty hostname"

  // Single numeric / hex / octal integer host (e.g. 2130706433, 0x7f000001, 017700000001)
  if (/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(cleaned)) {
    return `Obfuscated numeric/hex/octal IP hostname "${rawHost}" is blocked`
  }

  const labels = cleaned.split(".")
  const allNumericLike = labels.every((l) => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(l))
  if (allNumericLike) {
    if (labels.length !== 4) {
      return `Shortened/obfuscated IPv4 hostname "${rawHost}" is blocked`
    }
    for (const label of labels) {
      if (/^0x/i.test(label)) {
        return `Hex-encoded IPv4 octet in "${rawHost}" is blocked`
      }
      if (label.length > 1 && label.startsWith("0")) {
        return `Octal-encoded IPv4 octet in "${rawHost}" is blocked`
      }
    }
  }

  return undefined
}

/**
 * Full RFC 4291 IPv6 parser supporting `::` compression and embedded IPv4 dotted quads
 * (e.g. `::ffff:127.0.0.1`, `::1`, `fe80::1`, `fc00::1`, `64:ff9b::169.254.169.254`).
 */
export function parseIpv6Hextets(rawAddress: string): Uint16Array | undefined {
  let addr = rawAddress.toLowerCase()
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1)
  }
  if (addr.length === 0 || addr.includes("%")) return undefined

  // Handle embedded IPv4 tail (e.g., ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = addr.lastIndexOf(":")
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Tail = addr.slice(lastColon + 1)
    const octets = parseStrictCanonicalIpv4(ipv4Tail)
    if (!octets) return undefined
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = addr.split("::")
  if (doubleColonParts.length > 2) return undefined

  const parseSegment = (segment: string): Array<number> | undefined => {
    if (segment === "") return []
    const items = segment.split(":")
    const vals: Array<number> = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return undefined
      vals.push(Number.parseInt(item, 16))
    }
    return vals
  }

  const out = new Uint16Array(8)
  if (doubleColonParts.length === 1) {
    const parts = parseSegment(doubleColonParts[0]!)
    if (!parts || parts.length !== 8) return undefined
    for (let i = 0; i < 8; i++) out[i] = parts[i]!
    return out
  }

  const head = parseSegment(doubleColonParts[0]!)
  const tail = parseSegment(doubleColonParts[1]!)
  if (!head || !tail) return undefined
  const missing = 8 - head.length - tail.length
  if (missing < 1) return undefined

  let idx = 0
  for (const h of head) out[idx++] = h
  idx += missing
  for (const t of tail) out[idx++] = t
  return out
}

export function isBlockedIpv6(rawAddress: string): string | undefined {
  let addr = rawAddress.toLowerCase()
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1)
  }
  if (addr.includes("%")) return "IPv6 zone identifiers are blocked"

  const h = parseIpv6Hextets(addr)
  if (!h) return "Malformed IPv6 address"

  const allZeroPrefix6 =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0

  // Unspecified ::
  if (allZeroPrefix6 && h[6] === 0 && h[7] === 0) {
    return "IPv6 unspecified address (::) is blocked"
  }
  // Loopback ::1
  if (allZeroPrefix6 && h[6] === 0 && h[7] === 1) {
    return "IPv6 loopback address (::1) is blocked"
  }
  // Deprecated IPv4-compatible ::/96
  if (allZeroPrefix6) {
    return "IPv6 IPv4-compatible prefix (::/96) is blocked"
  }
  // IPv4-mapped ::ffff:0:0/96 (e.g. ::ffff:127.0.0.1, ::ffff:7f00:1, ::ffff:169.254.169.254)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0xffff
  ) {
    const a = h[6]! >> 8
    const b = h[6]! & 0xff
    const c = h[7]! >> 8
    const d = h[7]! & 0xff
    const reason = isBlockedIpv4Octets(a, b, c, d)
    if (reason) return `IPv4-mapped IPv6 address blocked: ${reason}`
    return "IPv4-mapped IPv6 literal is blocked"
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0xffff &&
    h[5] === 0
  ) {
    return "IPv4-translated IPv6 prefix is blocked"
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    return "IPv6 NAT64 prefix (64:ff9b::) is blocked"
  }
  // 6to4 2002::/16 (can tunnel private IPv4 inside h[1], h[2])
  if (h[0] === 0x2002) {
    return "IPv6 6to4 tunneling prefix (2002::/16) is blocked"
  }
  // Teredo 2001:0000::/32
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return "IPv6 Teredo tunneling prefix (2001::/32) is blocked"
  }
  // Discard-only 0100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
    return "IPv6 discard-only prefix (100::/64) is blocked"
  }
  // Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0db8) {
    return "IPv6 documentation prefix (2001:db8::/32) is blocked"
  }
  // Unique Local Addresses fc00::/7 (fc00:: - fdff::, includes AWS fd00:ec2::254)
  if ((h[0]! & 0xfe00) === 0xfc00) {
    return "IPv6 ULA private range (fc00::/7) is blocked"
  }
  // Link-local fe80::/10
  if ((h[0]! & 0xffc0) === 0xfe80) {
    return "IPv6 link-local range (fe80::/10) is blocked"
  }
  // Deprecated site-local fec0::/10
  if ((h[0]! & 0xffc0) === 0xfec0) {
    return "IPv6 site-local range (fec0::/10) is blocked"
  }
  // Multicast ff00::/8
  if ((h[0]! & 0xff00) === 0xff00) {
    return "IPv6 multicast range (ff00::/8) is blocked"
  }

  return undefined
}

/**
 * Extracts raw authority host directly from an `https://...` URL string BEFORE WHATWG
 * URL canonicalization hides hex/octal/integer IPv4 obfuscations or credential smuggling.
 */
function extractRawAuthorityHost(rawUrl: string): { readonly host: string; readonly hasUserinfo: boolean; readonly hasBackslash: boolean } {
  const schemeEnd = rawUrl.indexOf("://")
  if (schemeEnd < 0) {
    return { host: "", hasUserinfo: false, hasBackslash: rawUrl.includes("\\") }
  }
  const rest = rawUrl.slice(schemeEnd + 3)
  let authorityEnd = rest.length
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!
    if (ch === "/" || ch === "?" || ch === "#") {
      authorityEnd = i
      break
    }
  }
  const authority = rest.slice(0, authorityEnd)
  const hasBackslash = authority.includes("\\")
  const hasUserinfo = authority.includes("@")
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]")
    return {
      host: close >= 0 ? authority.slice(0, close + 1) : authority,
      hasUserinfo,
      hasBackslash,
    }
  }
  const colon = authority.lastIndexOf(":")
  const host = colon >= 0 ? authority.slice(0, colon) : authority
  return { host, hasUserinfo, hasBackslash }
}

/**
 * Validates that a resolved IP address (e.g. from DNS or literal) is strictly public/routable.
 */
export function assertSafeResolvedIp(url: string, ip: string): void {
  if (typeof ip !== "string" || ip.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(ip)) {
    fail(url, `Invalid IP address "${String(ip)}"`)
  }
  const trimmed = ip.trim()
  if (trimmed.includes(":")) {
    const reason = isBlockedIpv6(trimmed)
    if (reason) fail(url, reason)
    return
  }
  const obf = detectObfuscatedIp(trimmed)
  if (obf) fail(url, obf)
  const octets = parseStrictCanonicalIpv4(trimmed)
  if (!octets) fail(url, `Invalid IP address "${ip}"`)
  const reason = isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3])
  if (reason) fail(url, reason)
}

/**
 * Validates that an IPv4/IPv6 address is strictly public/routable (throws SsrfBlockedError / SsrfViolationError).
 */
export function assertSafeIp(ip: string, url: string = ip): void {
  assertSafeResolvedIp(url, ip)
}

/**
 * Hard-fail outbound URL SSRF guard.
 * Rejects:
 * - Control chars, whitespace, backslashes, embedded userinfo (`user:pass@host`)
 * - Non-HTTPS schemes (`file:`, `data:`, `javascript:`, `http:`, `ftp:`, `gopher:`, etc.)
 * - Hex/octal/integer/shortened IP obfuscations (`0x7f000001`, `2130706433`, `0177.0.0.1`, `127.1`)
 * - IPv4 loopback (`127/8`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local/metadata (`169.254/16`), CGNAT (`100.64/10`), multicast/reserved
 * - IPv6 loopback (`::1`), ULA (`fc00::/7`), link-local (`fe80::/10`), IPv4-mapped (`::ffff:127.0.0.1`), NAT64, 6to4, Teredo, zone IDs
 * - Local/internal DNS suffixes (`localhost`, `*.local`, `*.internal`, `*.arpa`, single-label hosts)
 */
export function assertSafeOutboundUrl(rawUrl: string, options?: SafeOutboundUrlOptions): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    fail(String(rawUrl ?? ""), "Outbound URL must be a non-empty string")
  }
  if (/[\u0000-\u001f\u007f\s]/.test(rawUrl)) {
    fail(rawUrl, "Outbound URL must not contain whitespace or control characters")
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    fail(rawUrl, "Malformed outbound URL")
  }

  if (parsed.protocol !== "https:") {
    fail(rawUrl, `Scheme "${parsed.protocol}" is forbidden; only https: is permitted`)
  }

  if (parsed.username !== "" || parsed.password !== "") {
    fail(rawUrl, "Embedded URL credentials (userinfo) are forbidden")
  }

  const rawAuthority = extractRawAuthorityHost(rawUrl)
  if (rawAuthority.hasBackslash) {
    fail(rawUrl, "Backslash host-confusion sequence is forbidden")
  }
  if (rawAuthority.hasUserinfo) {
    fail(rawUrl, "Authority userinfo '@' is forbidden")
  }

  if (!options?.allowNonStandardPorts && parsed.port !== "" && parsed.port !== "443") {
    fail(rawUrl, `Non-standard port "${parsed.port}" is blocked`)
  }

  const rawHost = rawAuthority.host.toLowerCase()
  const host = parsed.hostname.toLowerCase()
  if (host.length === 0) {
    fail(rawUrl, "Missing hostname")
  }

  // Reject raw IP obfuscations BEFORE trusting WHATWG normalized hostname
  if (!rawHost.startsWith("[")) {
    const obfReason = detectObfuscatedIp(rawHost)
    if (obfReason) fail(rawUrl, obfReason)
  }

  // IPv6 literal check
  if (host.startsWith("[") || host.includes(":") || rawHost.startsWith("[")) {
    const v6Reason = isBlockedIpv6(host)
    if (v6Reason) fail(rawUrl, v6Reason)
    if (rawHost.startsWith("[")) {
      const rawV6Reason = isBlockedIpv6(rawHost)
      if (rawV6Reason) fail(rawUrl, rawV6Reason)
    }
  } else {
    // Check canonical IPv4 literal
    const octets = parseStrictCanonicalIpv4(host)
    if (octets) {
      const v4Reason = isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3])
      if (v4Reason) fail(rawUrl, v4Reason)
    } else {
      // DNS hostname checks
      const normalized = host.replace(/\.+$/, "")
      if (normalized.length === 0 || !normalized.includes(".")) {
        fail(rawUrl, `Single-label or empty internal hostname "${host}" is blocked`)
      }
      if (BLOCKED_EXACT_HOSTS.has(normalized)) {
        fail(rawUrl, `Hostname "${normalized}" is blocked`)
      }
      for (const suffix of BLOCKED_HOST_SUFFIXES) {
        if (normalized.endsWith(suffix)) {
          fail(rawUrl, `Internal/local hostname suffix "${suffix}" is blocked`)
        }
      }
      // Reject embedded IPv4 literals inside dot-separated wildcard/rebind domains (e.g., 127.0.0.1.example.com? Only check exact numeric labels if pure IP)
      if (/[^a-z0-9.-]/.test(normalized)) {
        fail(rawUrl, `Hostname "${normalized}" contains forbidden characters`)
      }
    }
  }

  if (options?.allowedHosts !== undefined) {
    const allowSet = new Set(options.allowedHosts.map((h) => h.toLowerCase().replace(/\.+$/, "")))
    const normalized = host.replace(/\.+$/, "")
    if (!allowSet.has(normalized)) {
      fail(rawUrl, `Hostname "${normalized}" is not in allowedHosts`)
    }
  }

  return parsed
}

/**
 * Rejects HTTP redirect responses (3xx or Location header with 3xx or fetch `redirected` flag).
 */
export function assertNotRedirectResponse(
  url: string,
  response: {
    readonly status: number
    readonly redirected?: boolean
    readonly headers?: { readonly get: (name: string) => string | null }
  },
): void {
  if (response.redirected) {
    fail(url, "Outbound HTTP redirects are strictly forbidden")
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers?.get("location")
    fail(
      url,
      location
        ? `Outbound HTTP redirect (${response.status}) to "${location}" is strictly forbidden`
        : `Outbound HTTP redirect (${response.status}) is strictly forbidden`,
    )
  }
}

export function validateOutboundUrl(
  rawUrl: string,
  options?: SafeOutboundUrlOptions,
): Effect.Effect<URL, SsrfViolationError> {
  return Effect.try({
    try: () => assertSafeOutboundUrl(rawUrl, options),
    catch: (err) =>
      err instanceof SsrfViolationError
        ? err
        : new SsrfViolationError({ url: rawUrl, reason: String(err) }),
  })
}
