/** Loopback mirror with a modeled link. The model covers one round trip per request and shared bandwidth. */
import { gzipSync } from "node:zlib"

export interface Link {
  readonly megabitsPerSecond: number
  readonly roundTripMs: number
}

export interface Behavior {
  readonly link?: Link
  /** Flip one bit at this offset of this path. */
  readonly tamper?: { readonly path: string; readonly offset: number }
  readonly ignoreRange?: boolean
  /** Close the body, or go silent, after this many bytes. */
  readonly truncateAt?: number
  readonly stallAt?: number
}

const gzipped = new WeakMap<Uint8Array, Uint8Array>()

/** Compress ahead of time, as a CDN would, so that a benchmark never times it. */
export function precompress(file: Uint8Array): Uint8Array {
  let small = gzipped.get(file)
  if (!small) gzipped.set(file, (small = gzipSync(file, { level: 9 })))
  return small
}

export function startMirror(files: ReadonlyMap<string, Uint8Array>, behavior: Behavior = {}) {
  let sent = 0
  let requests = 0
  let free = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      requests++
      const path = new URL(request.url).pathname
      let body = files.get(path)
      if (!body) return new Response(null, { status: 404 })
      if (behavior.tamper?.path === path) {
        body = Uint8Array.from(body)
        body[behavior.tamper.offset]! ^= 1
      }
      const headers: Record<string, string> = {}
      let status = 200
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
      if (range && !behavior.ignoreRange) {
        body = body.subarray(Number(range[1]), Number(range[2]) + 1)
        status = 206
      } else if (request.headers.get("x-want-gzip")) {
        body = precompress(body)
      }
      const { link } = behavior
      if (link) await Bun.sleep(link.roundTripMs)
      const bytes = body
      let at = 0
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (behavior.stallAt !== undefined && at >= behavior.stallAt) return new Promise(() => {})
            if (at >= bytes.length || at >= (behavior.truncateAt ?? Infinity)) return controller.close()
            const part = bytes.slice(at, at + 16384)
            at += part.length
            if (link) {
              const now = performance.now()
              free = Math.max(free, now) + (part.length * 8) / (link.megabitsPerSecond * 1000)
              // Timers have a floor near 1 ms, so sleep only once the schedule is meaningfully ahead.
              if (free - now > 2) await Bun.sleep(free - now)
            }
            if (cancelled) return
            sent += part.length
            controller.enqueue(part)
          },
          cancel() {
            cancelled = true
          },
        },
        { highWaterMark: 0 },
      )
      return new Response(stream, { status, headers })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    /** Body bytes handed to the socket, and requests, since the last call. */
    take() {
      const usage = { bytes: sent, requests }
      sent = 0
      requests = 0
      return usage
    },
    stop: () => server.stop(true),
  }
}
