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

export async function handleStaxEdgeRequest(
  request: Request,
  env: StaxEdgeEnv = {},
): Promise<Response> {
  const url = new URL(request.url)
  const hostname = env.PUBLIC_HOSTNAME ?? "stack.tevm.sh"

  if (url.pathname === "/health") {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "StaxEdge",
        hostname,
        environment: env.STAX_ENV ?? "dev",
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...STAX_SECURITY_HEADERS,
        },
      },
    )
  }

  return new Response(
    JSON.stringify({
      service: "StaxEdge",
      hostname,
      message: "Stax local-first Ethereum edge gateway",
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...STAX_SECURITY_HEADERS,
      },
    },
  )
}

export default {
  fetch: handleStaxEdgeRequest,
}
