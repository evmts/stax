/**
 * Usage: bun experiments/PORT-4155/demo.ts
 * Finds one transaction in a 64 MiB sealed snapshot. The first mirror serves garbage for the snapshot.
 */
import { memoryCache } from "./cache.ts"
import { packPath } from "./format.ts"
import { find, hashOf, ledger, type ReadAt } from "./ledger.ts"
import { startMirror } from "./mirror.ts"
import { VerifiedReader } from "./reader.ts"
import { sealApp, type SealedApp } from "./seal.ts"
import { PART, partPath, splitReader } from "./whole-file.ts"

const PATH = "/ledger.bin"
const link = { megabitsPerSecond: 50, roundTripMs: 40 }
const html = { "/index.html": Buffer.from("<!doctype html>") }
const release = { appName: "explorer", appVersion: "1.0.0" }
const data = ledger(1 << 20)
const parts: Record<string, Uint8Array> = {}
for (let at = 0; at < data.length; at += PART) parts[partPath(at / PART)] = data.subarray(at, at + PART)
const split = await sealApp({ ...html, ...parts }, { ...release, chunked: [] })
const chunked = await sealApp({ ...html, [PATH]: data }, { ...release, chunked: [PATH] })

async function show(name: string, app: SealedApp, garbage: string[], open: (mirrors: string[]) => Promise<ReadAt>) {
  const files = new Map(app.files)
  for (const path of garbage) files.set(path, Buffer.alloc(files.get(path)!.length, 0x41))
  const [hostile, honest] = [startMirror(files, { link }), startMirror(app.files, { link })]
  const started = performance.now()
  const answer = await find(hashOf(123_456), data.length, await open([hostile.url, honest.url]))
  const ms = performance.now() - started
  const bytes = hostile.take().bytes + honest.take().bytes
  console.log(`${name}: block ${answer?.block}, ${answer?.wei} wei, ${ms.toFixed(0)} ms, ${(bytes / 1024).toFixed(0)} KiB of ${data.length / 1024} KiB`)
  hostile.stop()
  honest.stop()
}

await show("parts in today's manifest", split, Object.keys(parts), async (mirrors) => splitReader(split.manifest, mirrors))
await show("new chunk index format", chunked, [packPath(PATH)], async (mirrors) => {
  const reader = await VerifiedReader.open({ ...chunked, appName: "explorer", mirrors, cache: memoryCache() })
  return (offset, length) => reader.read(PATH, offset, length)
})
