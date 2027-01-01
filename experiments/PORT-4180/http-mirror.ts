import type { Mirror } from "./acquire.ts"

/** Any static host that honours `Range` works: object storage, a CDN, or an IPFS gateway. */
export function httpMirror(baseUrl: string): Mirror {
  const base = baseUrl.replace(/\/$/, "")
  return {
    name: base,
    async open(object, start, end, signal) {
      const ranged = start > 0 || end !== undefined
      const response = await fetch(`${base}${object}`, {
        signal,
        redirect: "error",
        ...(ranged ? { headers: { range: `bytes=${start}-${end === undefined ? "" : end - 1}` } } : {}),
      })
      if (response.status !== (ranged ? 206 : 200) || response.body === null) {
        await response.body?.cancel()
        throw new Error(`HTTP ${response.status} for ${object}`)
      }
      return response.body as unknown as AsyncIterable<Uint8Array>
    },
  }
}
