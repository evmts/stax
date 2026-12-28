import { Effect } from "effect"
import { makeInMemorySyncService, type SyncEvent } from "@stax/services"

export const STAX_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://smithers.sh https://*.smithers.sh",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
}

export interface StaxEdgeEnv {
  readonly PUBLIC_HOSTNAME?: string
  readonly STAX_ENV?: string
}

/**
 * SyncRoom Durable Object runtime enforcing `(cursor, generation)` fencing tokens
 * via `@stax/services`'s pure event-sourced SyncService.
 */
export class SyncRoom {
  private readonly sync = makeInMemorySyncService()

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === "/state") {
      const state = await Effect.runPromise(this.sync.state())
      return Response.json(state)
    }

    if (request.method === "POST" && url.pathname === "/advance-generation") {
      const generation = await Effect.runPromise(this.sync.advanceGeneration())
      return Response.json({ generation })
    }

    if (request.method === "POST" && url.pathname === "/append") {
      const event = (await request.json()) as SyncEvent<Readonly<Record<string, unknown>>>
      const res = await Effect.runPromise(
        this.sync.append(event).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        ),
      )
      if (!res.ok) {
        return Response.json(
          { error: res.error._tag, reason: res.error.reason },
          { status: 409 },
        )
      }
      return Response.json(res.value, { status: 200 })
    }

    return new Response("Not Found", { status: 404 })
  }
}

function edgeRoute(path: string) {
  switch (path) {
    case "/":
    case "/health":
    case "/mcp":
    case "/api/mcp":
      return path
    default:
      return "unmatched"
  }
}

function edgeResponse(route: ReturnType<typeof edgeRoute>, method: string, env: StaxEdgeEnv) {
  if (route === "unmatched") return { status: 404, body: { error: "not_found" } }
  if (route === "/mcp" || route === "/api/mcp") {
    return { status: 501, body: { error: "mcp_not_implemented" } }
  }
  if (method !== "GET" && method !== "HEAD") {
    return { status: 405, body: { error: "method_not_allowed" } }
  }

  const hostname = env.PUBLIC_HOSTNAME ?? "stack.tevm.sh"
  const body = route === "/health"
    ? { ok: true, service: "StaxEdge", hostname, environment: env.STAX_ENV ?? "dev" }
    : { service: "StaxEdge", hostname, message: "Stax local-first Ethereum edge gateway" }
  return { status: 200, body }
}

export async function handleStaxEdgeRequest(
  request: Request,
  env: StaxEdgeEnv = {},
): Promise<Response> {
  const start = performance.now()
  const route = edgeRoute(new URL(request.url).pathname)
  const method = request.method
  const requestId = crypto.randomUUID()
  let status = 500
  try {
    const result = edgeResponse(route, method, env)
    const headers = new Headers(STAX_SECURITY_HEADERS)
    headers.set("content-type", "application/json")
    headers.set("cache-control", "no-store")
    headers.set("x-request-id", requestId)
    if (result.status === 405) headers.set("allow", "GET, HEAD")

    const response = new Response(method === "HEAD" ? null : JSON.stringify(result.body), {
      status: result.status,
      headers,
    })
    status = response.status
    return response
  } finally {
    // Keep identifiers for log correlation only. Never record the supplied URL or headers.
    try {
      console.info({
        event: "stax.edge.request",
        request_id: requestId,
        method: ["GET", "HEAD", "POST", "OPTIONS"].includes(method) ? method : "OTHER",
        route,
        status,
        duration_ms: performance.now() - start,
      })
    } catch {
      // Logging must never replace a response or obscure the original exception.
    }
  }
}

export default {
  fetch: handleStaxEdgeRequest,
}
