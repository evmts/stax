import { Context, Data, Effect, Layer } from "effect"
import {
  SsrfBlockedError,
  SsrfViolationError,
  assertNotRedirectResponse,
  assertSafeIp,
  assertSafeOutboundUrl,
  assertSafeResolvedIp,
} from "./ssrf.ts"

export type BrokerOpKind = "indexer" | "storage" | "external_api"

export interface BrokerOpDeclaration {
  readonly opId: string
  readonly kind: BrokerOpKind
  readonly endpointTemplate: string
  readonly method?: "GET" | "POST"
  readonly maxBytes: number
  /** Limit applied separately to DNS resolution and to the transport call. */
  readonly timeoutMs: number
  readonly schemaDigest: string
  readonly rateLimitPerMinute?: number
}

export interface BrokerGrantKey {
  readonly user: string
  readonly appId: string
  readonly releaseDigest: string
  readonly opId: string
}

export interface BrokerGrantRecord extends BrokerGrantKey {
  readonly grantedAtMs: number
  readonly expiresAtMs?: number
}

export interface BrokerProvenance {
  readonly source: BrokerOpKind
  readonly opId: string
  readonly targetOrigin: string
  readonly blockHash?: string
  readonly generation?: number
  readonly observedAt: number
  readonly releaseDigest: string
  readonly schemaDigest: string
  readonly bytes: number
}

export interface BrokerInvokeRequest {
  readonly user: string
  readonly appId: string
  readonly releaseDigest: string
  readonly opId: string
  readonly url?: string
  readonly templateParams?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly nowMs?: number
}

export interface BrokerResponse<TData = unknown> {
  readonly data: TData
  readonly provenance: BrokerProvenance
}

export interface BrokerTransportRequest {
  readonly url: string
  readonly method: "GET" | "POST"
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs: number
  readonly maxBytes?: number
  readonly opId?: string
  readonly pinnedIp?: string
}

export interface BrokerTransportResponse {
  readonly status: number
  readonly redirected?: boolean
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
  readonly resolvedIp?: string
  readonly blockHash?: string
  readonly generation?: number
}

export type BrokerTransport = (
  request: BrokerTransportRequest,
) => Promise<BrokerTransportResponse>

export type HostResolver = (hostname: string) => Promise<ReadonlyArray<string>>

export interface DataBrokerServiceOptions {
  readonly transport?: BrokerTransport
  readonly resolveHost?: HostResolver
  readonly defaultRateLimitPerMinute?: number
}

export class BrokerOpNotDeclaredError extends Data.TaggedError("BrokerOpNotDeclaredError")<{
  readonly appId: string
  readonly releaseDigest: string
  readonly opId: string
}> {}

export class BrokerOpRegistrationError extends Data.TaggedError("BrokerOpRegistrationError")<{
  readonly appId: string
  readonly releaseDigest: string
  readonly opId: string
  readonly reason: string
}> {}

export class BrokerGrantMissingError extends Data.TaggedError("BrokerGrantMissingError")<{
  readonly user: string
  readonly appId: string
  readonly releaseDigest: string
  readonly opId: string
  readonly reason: string
}> {}

export class BrokerRateLimitError extends Data.TaggedError("BrokerRateLimitError")<{
  readonly opId: string
  readonly limitPerMinute: number
  readonly currentCount: number
}> {}

export class BrokerPayloadSizeError extends Data.TaggedError("BrokerPayloadSizeError")<{
  readonly opId: string
  readonly maxBytes: number
  readonly actualBytes: number
}> {}

export class BrokerRedirectBlockedError extends Data.TaggedError("BrokerRedirectBlockedError")<{
  readonly url: string
  readonly status: number
  readonly location?: string
}> {}

export class BrokerExecutableSinkError extends Data.TaggedError("BrokerExecutableSinkError")<{
  readonly opId: string
  readonly pattern: string
  readonly reason: string
}> {}

export class BrokerUpstreamError extends Data.TaggedError("BrokerUpstreamError")<{
  readonly opId: string
  readonly status?: number
  readonly reason: string
}> {}

export type BrokerError =
  | SsrfViolationError
  | BrokerOpNotDeclaredError
  | BrokerOpRegistrationError
  | BrokerGrantMissingError
  | BrokerRateLimitError
  | BrokerPayloadSizeError
  | BrokerRedirectBlockedError
  | BrokerExecutableSinkError
  | BrokerUpstreamError

export interface DataBrokerServiceShape {
  readonly registerReleaseOps: (params: {
    readonly appId: string
    readonly releaseDigest: string
    readonly brokerOps: ReadonlyArray<BrokerOpDeclaration>
  }) => Effect.Effect<void, BrokerOpRegistrationError>
  readonly grantOp: (
    key: BrokerGrantKey,
    options?: { readonly nowMs?: number; readonly expiresAtMs?: number },
  ) => Effect.Effect<BrokerGrantRecord>
  readonly revokeOp: (key: BrokerGrantKey) => Effect.Effect<boolean>
  readonly hasGrant: (key: BrokerGrantKey, nowMs?: number) => Effect.Effect<boolean>
  readonly invoke: (request: BrokerInvokeRequest) => Effect.Effect<BrokerResponse, BrokerError>
}

export class DataBrokerService extends Context.Service<DataBrokerService, DataBrokerServiceShape>()(
  "@stax/services/DataBrokerService",
) {}

export const RuntimeDataBroker = DataBrokerService
export type RuntimeDataBroker = DataBrokerService

/**
 * Strict request header allowlist: ONLY benign content-negotiation / caching headers may pass.
 * Blocks all ambient auth, cookies, cloud metadata headers (`metadata-flavor`,
 * `x-aws-ec2-metadata-token`, `x-amz-security-token`, `x-google-metadata-request`),
 * forwarding headers, and arbitrary custom headers by default.
 */
export const ALLOWED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-language",
  "content-type",
  "cache-control",
  "if-none-match",
  "if-modified-since",
  "range",
])

const EXECUTABLE_SINK_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "<script", regex: /<\s*\/?\s*script\b/i },
  { name: "javascript:", regex: /javascript\s*:/i },
  { name: "vbscript:", regex: /vbscript\s*:/i },
  { name: "data:text/html", regex: /data\s*:\s*text\/html/i },
  { name: "data:application/xhtml+xml", regex: /data\s*:\s*application\/xhtml\+xml/i },
  { name: "iframe-srcdoc", regex: /<\s*iframe\b|\bsrcdoc\s*=/i },
  { name: "inline-event-handler", regex: /<[a-z][^>]*\bon(?:error|load|click|mouseover|focus)\s*=/i },
]

const textDecoder = new TextDecoder()

/** Upper bound on decoded JSON nodes that `assertNoExecutableSink` scans before it refuses. */
export const MAX_SINK_SCAN_NODES = 10_000

/**
 * Enforces the strict outbound request header allowlist and strips CR/LF/NUL injection attempts.
 */
export function stripAmbientHeaders(
  headers?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const clean: Record<string, string> = {}
  if (!headers) return clean
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (typeof rawKey !== "string" || typeof rawVal !== "string") continue
    const key = rawKey.trim().toLowerCase()
    if (key.length === 0) continue
    if (!ALLOWED_REQUEST_HEADERS.has(key)) continue
    // Reject CR/LF/NUL header injection
    if (/[\r\n\u0000]/.test(rawKey) || /[\r\n\u0000]/.test(rawVal)) continue
    clean[key] = rawVal
  }
  return clean
}

export const sanitizeBrokerRequestHeaders = stripAmbientHeaders

export function assertNoExecutableSink(opId: string, rawText: string, parsed?: unknown): void {
  // Strip null bytes so `java\0script:` or `<scr\0ipt` cannot bypass detection
  const normalized = rawText.replace(/\u0000/g, "")
  for (const rule of EXECUTABLE_SINK_PATTERNS) {
    if (rule.regex.test(normalized)) {
      throw new BrokerExecutableSinkError({
        opId,
        pattern: rule.name,
        reason: `Executable sink pattern "${rule.name}" detected in broker response payload`,
      })
    }
  }
  if (parsed !== undefined) {
    const stack: Array<unknown> = [parsed]
    let visitedNodes = 0
    while (stack.length > 0) {
      // Fail closed when the node budget runs out. Returning here would let a payload hide a
      // JSON-escaped sink (`\u003cscript`) behind more than MAX_SINK_SCAN_NODES filler values.
      if (visitedNodes >= MAX_SINK_SCAN_NODES) {
        throw new BrokerExecutableSinkError({
          opId,
          pattern: "scan-budget-exceeded",
          reason: `Decoded JSON payload exceeds the ${MAX_SINK_SCAN_NODES}-node executable sink scan budget`,
        })
      }
      const current = stack.pop()
      visitedNodes += 1
      if (typeof current === "string") {
        const cleanStr = current.replace(/\u0000/g, "")
        for (const rule of EXECUTABLE_SINK_PATTERNS) {
          if (rule.regex.test(cleanStr)) {
            throw new BrokerExecutableSinkError({
              opId,
              pattern: rule.name,
              reason: `Executable sink pattern "${rule.name}" detected in decoded JSON value`,
            })
          }
        }
      } else if (Array.isArray(current)) {
        for (const item of current) stack.push(item)
      } else if (current !== null && typeof current === "object") {
        for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
          stack.push(k)
          stack.push(v)
        }
      }
    }
  }
}

function releaseKey(appId: string, releaseDigest: string): string {
  return JSON.stringify([appId, releaseDigest])
}

/**
 * Strictly release-bound grant key using canonical JSON tuple encoding:
 * `JSON.stringify([user.toLowerCase(), appId, releaseDigest, opId])`.
 * Prevents `::` delimiter collision attacks and automatically invalidates prior grants
 * whenever `releaseDigest` changes.
 */
export function formatBrokerGrantKey(key: BrokerGrantKey): string {
  return JSON.stringify([key.user.toLowerCase(), key.appId, key.releaseDigest, key.opId])
}

function canonicalOpFingerprint(op: BrokerOpDeclaration): string {
  return JSON.stringify([
    op.opId,
    op.kind,
    op.endpointTemplate,
    op.method ?? "GET",
    op.maxBytes,
    op.timeoutMs,
    op.schemaDigest,
    op.rateLimitPerMinute ?? null,
  ])
}

function validateOpDeclaration(
  appId: string,
  releaseDigest: string,
  op: BrokerOpDeclaration,
): void {
  if (typeof op.opId !== "string" || op.opId.trim().length === 0) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: String(op.opId ?? ""),
      reason: "Broker opId must be a non-empty string",
    })
  }
  if (typeof op.endpointTemplate !== "string" || op.endpointTemplate.trim().length === 0) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason: `Broker op "${op.opId}" must declare a non-empty endpointTemplate`,
    })
  }
  if (!Number.isSafeInteger(op.maxBytes) || op.maxBytes <= 0) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason: `Broker op "${op.opId}" maxBytes must be a positive safe integer`,
    })
  }
  if (!Number.isSafeInteger(op.timeoutMs) || op.timeoutMs <= 0) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason: `Broker op "${op.opId}" timeoutMs must be a positive safe integer`,
    })
  }
  if (
    op.rateLimitPerMinute !== undefined &&
    (!Number.isSafeInteger(op.rateLimitPerMinute) || op.rateLimitPerMinute <= 0)
  ) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason: `Broker op "${op.opId}" rateLimitPerMinute must be a positive safe integer`,
    })
  }
  // Validate template skeleton is a safe HTTPS outbound URL (no unresolved invalid placeholders)
  const sampleUrl = op.endpointTemplate.replace(/\{[A-Za-z0-9_]+\}/g, "placeholder")
  if (/\{[^}]*\}/.test(sampleUrl) || sampleUrl.includes("{") || sampleUrl.includes("}")) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason: `Broker op "${op.opId}" has malformed endpointTemplate placeholders`,
    })
  }
  try {
    assertSafeOutboundUrl(sampleUrl)
  } catch (err) {
    throw new BrokerOpRegistrationError({
      appId,
      releaseDigest,
      opId: op.opId,
      reason:
        err instanceof Error
          ? `Unsafe endpointTemplate: ${err.message}`
          : `Unsafe endpointTemplate: ${String(err)}`,
    })
  }
}

function resolveBrokerTargetUrl(
  op: BrokerOpDeclaration,
  request: BrokerInvokeRequest,
): string {
  if (typeof op.endpointTemplate !== "string" || op.endpointTemplate.trim().length === 0) {
    throw new BrokerUpstreamError({
      opId: op.opId,
      reason: "Declared broker op is missing a non-empty endpointTemplate",
    })
  }
  const params = request.templateParams ?? {}
  const expanded = op.endpointTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, paramName: string) => {
    const val = params[paramName]
    if (val === undefined) {
      throw new BrokerUpstreamError({
        opId: op.opId,
        reason: `Missing required endpointTemplate parameter "${paramName}"`,
      })
    }
    const trimmed = val.trim()
    if (
      val.length === 0 ||
      val === "." ||
      val === ".." ||
      trimmed === "." ||
      trimmed === ".." ||
      /[\r\n\u0000\\@/?#]/.test(val) ||
      val.includes("..") ||
      /%2e/i.test(val) ||
      /%2f/i.test(val) ||
      /%5c/i.test(val)
    ) {
      throw new SsrfViolationError({
        url: op.endpointTemplate,
        reason: `Unsafe template parameter value for "${paramName}"`,
      })
    }
    return encodeURIComponent(val)
  })
  if (/\{[^}]+\}/.test(expanded)) {
    throw new BrokerUpstreamError({
      opId: op.opId,
      reason: "Unresolved endpointTemplate placeholders remain",
    })
  }
  if (request.url !== undefined && request.url !== expanded) {
    throw new SsrfViolationError({
      url: request.url,
      reason: "Explicit request URL does not match declared endpointTemplate",
    })
  }
  return expanded
}

/**
 * Streams a Fetch `Response` body with a hard byte cap:
 * - Rejects early if `Content-Length` exceeds `maxBytes`.
 * - Reads chunks via `response.body.getReader()`, cancelling the reader and aborting
 *   `controller` at the FIRST over-budget chunk (never calling unbounded `arrayBuffer()`).
 */
export async function readBoundedResponseBody(
  res: Response,
  maxBytes: number,
  opId: string,
  controller?: AbortController,
): Promise<Uint8Array> {
  const rawContentLength = res.headers.get("content-length")
  if (rawContentLength !== null) {
    const trimmed = rawContentLength.trim()
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed)
      if (!Number.isSafeInteger(declared) || declared > maxBytes) {
        if (res.body) {
          await res.body.cancel().catch(() => {})
        }
        controller?.abort()
        throw new BrokerPayloadSizeError({
          opId,
          maxBytes,
          actualBytes: Number.isSafeInteger(declared) ? declared : Number.MAX_SAFE_INTEGER,
        })
      }
    }
  }

  if (!res.body) {
    return new Uint8Array(0)
  }

  const reader = res.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        controller?.abort()
        throw new BrokerPayloadSizeError({
          opId,
          maxBytes,
          actualBytes: total,
        })
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore if reader already released/cancelled
    }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function defaultFetchTransport(
  req: BrokerTransportRequest,
  fetchFn: typeof fetch = fetch,
): Promise<BrokerTransportResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), req.timeoutMs)
  const maxBytes = req.maxBytes ?? 1_048_576
  const opId = req.opId ?? "broker"
  try {
    const init: RequestInit = {
      method: req.method,
      headers: req.headers,
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
      ...(req.body !== undefined ? { body: req.body } : {}),
    }
    const res = await fetchFn(req.url, init)
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v
    })

    // Do not buffer redirect bodies; immediately cancel stream and let broker fail closed
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      if (res.body) {
        await res.body.cancel().catch(() => {})
      }
      controller.abort()
      return {
        status: res.status,
        redirected: res.redirected,
        headers,
        body: new Uint8Array(0),
      }
    }

    const buf = await readBoundedResponseBody(res, maxBytes, opId, controller)
    const blockHash = headers["x-stax-block-hash"]
    const rawGen = headers["x-stax-generation"]
    const parsedGen = rawGen !== undefined && /^\d+$/.test(rawGen) ? Number(rawGen) : undefined
    return {
      status: res.status,
      redirected: res.redirected,
      headers,
      body: buf,
      ...(blockHash !== undefined ? { blockHash } : {}),
      ...(parsedGen !== undefined ? { generation: parsedGen } : {}),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Runs one phase of a broker op and rejects with a typed error once it exceeds `op.timeoutMs`. */
async function withOpTimeout<A>(op: BrokerOpDeclaration, run: () => Promise<A>): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new BrokerUpstreamError({
              opId: op.opId,
              reason: `Broker op timed out after ${op.timeoutMs}ms`,
            }),
          ),
        op.timeoutMs,
      )
    })
    return await Promise.race([run(), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function makeDataBrokerService(
  options?: DataBrokerServiceOptions,
): DataBrokerServiceShape {
  const transport = options?.transport ?? ((req) => defaultFetchTransport(req))
  const resolveHost = options?.resolveHost
  const defaultRateLimit = options?.defaultRateLimitPerMinute ?? 60

  const opsByRelease = new Map<string, Map<string, BrokerOpDeclaration>>()
  const grants = new Map<string, BrokerGrantRecord>()
  const rateWindows = new Map<string, Array<number>>()

  return {
    registerReleaseOps: ({ appId, releaseDigest, brokerOps }) =>
      Effect.try({
        try: () => {
          const rKey = releaseKey(appId, releaseDigest)
          const existing = opsByRelease.get(rKey)
          const staged = new Map<string, BrokerOpDeclaration>(existing ?? [])

          for (const op of brokerOps) {
            validateOpDeclaration(appId, releaseDigest, op)
            const prev = staged.get(op.opId)
            if (prev !== undefined) {
              if (canonicalOpFingerprint(prev) !== canonicalOpFingerprint(op)) {
                throw new BrokerOpRegistrationError({
                  appId,
                  releaseDigest,
                  opId: op.opId,
                  reason: `Conflicting re-registration for (${appId}, ${releaseDigest}, ${op.opId})`,
                })
              }
            }
            staged.set(op.opId, op)
          }

          opsByRelease.set(rKey, staged)
        },
        catch: (err) =>
          err instanceof BrokerOpRegistrationError
            ? err
            : new BrokerOpRegistrationError({
                appId,
                releaseDigest,
                opId: "",
                reason: err instanceof Error ? err.message : String(err),
              }),
      }),

    grantOp: (key, opts) =>
      Effect.sync(() => {
        const record: BrokerGrantRecord = {
          user: key.user.toLowerCase(),
          appId: key.appId,
          releaseDigest: key.releaseDigest,
          opId: key.opId,
          grantedAtMs: opts?.nowMs ?? Date.now(),
          ...(opts?.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
        }
        grants.set(formatBrokerGrantKey(key), record)
        return record
      }),

    revokeOp: (key) =>
      Effect.sync(() => grants.delete(formatBrokerGrantKey(key))),

    hasGrant: (key, nowMs) =>
      Effect.sync(() => {
        const record = grants.get(formatBrokerGrantKey(key))
        if (!record) return false
        const now = nowMs ?? Date.now()
        if (!Number.isSafeInteger(now) || now < 0) return false
        if (record.expiresAtMs !== undefined) {
          if (!Number.isSafeInteger(record.expiresAtMs) || now > record.expiresAtMs) return false
        }
        return true
      }),

    invoke: (request) =>
      Effect.gen(function* () {
        const now = request.nowMs ?? Date.now()
        if (!Number.isSafeInteger(now) || now < 0) {
          return yield* Effect.fail(
            new BrokerUpstreamError({
              opId: request.opId,
              reason: `Invalid invocation timestamp nowMs: ${String(now)}`,
            }),
          )
        }

        // 1. Closed manifest op check (release-pinned)
        const releaseOps = opsByRelease.get(releaseKey(request.appId, request.releaseDigest))
        const op = releaseOps?.get(request.opId)
        if (!op) {
          return yield* Effect.fail(
            new BrokerOpNotDeclaredError({
              appId: request.appId,
              releaseDigest: request.releaseDigest,
              opId: request.opId,
            }),
          )
        }

        // 2. Release-bound grant check keyed strictly by JSON tuple (user, appId, releaseDigest, opId)
        const gKey = formatBrokerGrantKey({
          user: request.user,
          appId: request.appId,
          releaseDigest: request.releaseDigest,
          opId: request.opId,
        })
        const grant = grants.get(gKey)
        if (!grant) {
          return yield* Effect.fail(
            new BrokerGrantMissingError({
              user: request.user,
              appId: request.appId,
              releaseDigest: request.releaseDigest,
              opId: request.opId,
              reason: "No release-bound broker grant for (user, appId, releaseDigest, opId)",
            }),
          )
        }
        if (
          grant.expiresAtMs !== undefined &&
          (!Number.isSafeInteger(grant.expiresAtMs) || now > grant.expiresAtMs)
        ) {
          return yield* Effect.fail(
            new BrokerGrantMissingError({
              user: request.user,
              appId: request.appId,
              releaseDigest: request.releaseDigest,
              opId: request.opId,
              reason: "Release-bound broker grant has expired",
            }),
          )
        }

        // 3. Sliding-window rate cap
        const limit = op.rateLimitPerMinute ?? defaultRateLimit
        const windowStart = now - 60_000
        const existingTimestamps = rateWindows.get(gKey) ?? []
        const recent = existingTimestamps.filter((ts) => ts > windowStart)
        if (recent.length >= limit) {
          rateWindows.set(gKey, recent)
          return yield* Effect.fail(
            new BrokerRateLimitError({
              opId: op.opId,
              limitPerMinute: limit,
              currentCount: recent.length,
            }),
          )
        }
        recent.push(now)
        rateWindows.set(gKey, recent)

        // 4. Target URL resolution + hard-fail SSRF guard
        const targetUrl = yield* Effect.try({
          try: () => resolveBrokerTargetUrl(op, request),
          catch: (err) =>
            err instanceof SsrfViolationError || err instanceof BrokerUpstreamError
              ? err
              : new BrokerUpstreamError({ opId: op.opId, reason: String(err) }),
        })

        const validatedUrl = yield* Effect.try({
          try: () => assertSafeOutboundUrl(targetUrl),
          catch: (err) =>
            err instanceof SsrfViolationError
              ? err
              : new SsrfBlockedError({ url: targetUrl, reason: String(err) }),
        })

        // 4b. Pre-connect DNS pinning: resolve host & validate EVERY IP BEFORE touching transport
        let pinnedIp: string | undefined
        if (resolveHost !== undefined) {
          const resolvedIps = yield* Effect.tryPromise({
            try: () => withOpTimeout(op, () => resolveHost(validatedUrl.hostname)),
            catch: (err) =>
              err instanceof SsrfViolationError || err instanceof BrokerUpstreamError
                ? err
                : new SsrfBlockedError({
                    url: validatedUrl.toString(),
                    reason: `Pre-connect DNS resolution failed for "${validatedUrl.hostname}": ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  }),
          })

          if (!Array.isArray(resolvedIps) || resolvedIps.length === 0) {
            return yield* Effect.fail(
              new SsrfBlockedError({
                url: validatedUrl.toString(),
                reason: `Pre-connect DNS resolution returned zero IPs for "${validatedUrl.hostname}"`,
              }),
            )
          }

          for (const candidateIp of resolvedIps) {
            yield* Effect.try({
              try: () => assertSafeIp(candidateIp, validatedUrl.toString()),
              catch: (err) =>
                err instanceof SsrfViolationError
                  ? err
                  : new SsrfBlockedError({
                      url: validatedUrl.toString(),
                      reason: err instanceof Error ? err.message : String(err),
                    }),
            })
          }

          pinnedIp = resolvedIps[0]!.trim()
        }

        // 5. Strict outbound request header allowlist (blocks auth, cookies, cloud metadata headers, etc.)
        const cleanHeaders = stripAmbientHeaders(request.headers)
        const method = op.method ?? "GET"

        // 6. Execute outbound transport with strict timeout + byte cap + pinnedIp
        const response = yield* Effect.tryPromise({
          try: () =>
            withOpTimeout(op, () =>
              transport({
                url: validatedUrl.toString(),
                method,
                headers: cleanHeaders,
                ...(request.body !== undefined ? { body: request.body } : {}),
                timeoutMs: op.timeoutMs,
                maxBytes: op.maxBytes,
                opId: op.opId,
                ...(pinnedIp !== undefined ? { pinnedIp } : {}),
              }),
            ),
          catch: (err) =>
            err instanceof BrokerPayloadSizeError ||
            err instanceof SsrfViolationError ||
            err instanceof BrokerUpstreamError
              ? err
              : new BrokerUpstreamError({
                  opId: op.opId,
                  reason: err instanceof Error ? err.message : String(err),
                }),
        })

        // 7. Reject DNS-rebound private IPs if reported post-connect by transport
        if (response.resolvedIp !== undefined) {
          yield* Effect.try({
            try: () => assertSafeResolvedIp(validatedUrl.toString(), response.resolvedIp!),
            catch: (err) =>
              err instanceof SsrfViolationError
                ? err
                : new SsrfBlockedError({ url: validatedUrl.toString(), reason: String(err) }),
          })
        }

        // 8. Strictly reject any HTTP redirect response
        const headerMap = new Map<string, string>()
        for (const [k, v] of Object.entries(response.headers)) {
          headerMap.set(k.toLowerCase(), v)
        }
        const location = headerMap.get("location")
        if (response.redirected || (response.status >= 300 && response.status < 400)) {
          yield* Effect.try({
            try: () =>
              assertNotRedirectResponse(validatedUrl.toString(), {
                status: response.status,
                ...(response.redirected !== undefined ? { redirected: response.redirected } : {}),
                headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
              }),
            catch: () =>
              new BrokerRedirectBlockedError({
                url: validatedUrl.toString(),
                status: response.status,
                ...(location !== undefined ? { location } : {}),
              }),
          })
        }

        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new BrokerUpstreamError({
              opId: op.opId,
              status: response.status,
              reason: `Upstream broker returned HTTP ${response.status}`,
            }),
          )
        }

        // 9. Strict byte cap on actual received body bytes
        const actualBytes = response.body.byteLength
        if (actualBytes > op.maxBytes) {
          return yield* Effect.fail(
            new BrokerPayloadSizeError({
              opId: op.opId,
              maxBytes: op.maxBytes,
              actualBytes,
            }),
          )
        }

        // 10. Decode payload & reject executable sinks
        const rawText = textDecoder.decode(response.body)
        const contentType = (headerMap.get("content-type") ?? "").toLowerCase()
        let parsedData: unknown = rawText
        if (
          contentType.includes("application/json") ||
          rawText.trim().startsWith("{") ||
          rawText.trim().startsWith("[")
        ) {
          try {
            parsedData = JSON.parse(rawText)
          } catch {
            if (contentType.includes("application/json")) {
              return yield* Effect.fail(
                new BrokerUpstreamError({
                  opId: op.opId,
                  reason: "Upstream declared application/json but returned invalid JSON",
                }),
              )
            }
          }
        }

        yield* Effect.try({
          try: () => assertNoExecutableSink(op.opId, rawText, parsedData),
          catch: (err) =>
            err instanceof BrokerExecutableSinkError
              ? err
              : new BrokerExecutableSinkError({
                  opId: op.opId,
                  pattern: "unknown",
                  reason: String(err),
                }),
        })

        // 11. Stamp response with verifiable provenance
        const blockHash = response.blockHash ?? headerMap.get("x-stax-block-hash")
        const rawHeaderGen = headerMap.get("x-stax-generation")
        const generation =
          response.generation ??
          (rawHeaderGen !== undefined && /^\d+$/.test(rawHeaderGen) ? Number(rawHeaderGen) : undefined)

        const provenance: BrokerProvenance = {
          source: op.kind,
          opId: op.opId,
          targetOrigin: validatedUrl.origin,
          ...(blockHash !== undefined ? { blockHash } : {}),
          ...(generation !== undefined ? { generation } : {}),
          observedAt: now,
          releaseDigest: request.releaseDigest,
          schemaDigest: op.schemaDigest,
          bytes: actualBytes,
        }

        return { data: parsedData, provenance }
      }),
  }
}

export const makeRuntimeDataBroker = makeDataBrokerService

export const DataBrokerServiceLayer = (
  options?: DataBrokerServiceOptions,
): Layer.Layer<DataBrokerService> =>
  Layer.sync(DataBrokerService, () => makeDataBrokerService(options))

export const RuntimeDataBrokerLayer = DataBrokerServiceLayer
