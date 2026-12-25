/** bun experiments/PORT-4180/demo.ts : install, update, repair, and refuse, with wire bytes. */
import { Effect, Exit } from "effect"
import { acquireRelease } from "./acquire.ts"
import { httpMirror } from "./http-mirror.ts"
import { publishRelease } from "./seal.ts"
import { Link, noise, serveMirror, sourceText, type Faults } from "./testkit.ts"

const enc = new TextEncoder()
const app = "/assets/app.js"
const text = sourceText(12_000, 5)
const build = (code: string, version: string, previous: ReadonlyArray<ReadonlyMap<string, Uint8Array>> = []) =>
  publishRelease(new Map([["/index.html", enc.encode("<!doctype html>")], [app, enc.encode(code)]]),
    { appName: "demo", appVersion: version, capabilities: [] }, undefined, previous)

const v1 = await build(text, "1.0.0")
const v2 = await build(text.replace("combine(", "merge("), "1.0.1", [v1.files])

async function step(label: string, release: typeof v1, installed: ReadonlyMap<string, Uint8Array>, faults: ReadonlyArray<Faults>, objects = release.objects) {
  const servers = await Promise.all(faults.map((f) => serveMirror(objects, new Link(1_250_000, 40), f)))
  const exit = await Effect.runPromiseExit(acquireRelease({
    mirrors: servers.map((s) => httpMirror(s.url)),
    pin: { appName: "demo", manifestIntegrity: release.sealed.manifestIntegrity },
    installed,
  }))
  const exact = Exit.isSuccess(exit) && Buffer.from(exit.value.files.get(app)!).equals(Buffer.from(release.files.get(app)!))
  console.log(`${label.padEnd(46)} ${exact ? "exact bytes" : "REFUSED    "} ${String(servers.reduce((n, s) => n + s.stats.bytes, 0)).padStart(7)} wire bytes`)
  servers.forEach((s) => s.close())
}
const damaged = new Map(v1.files)
damaged.set(app, enc.encode(text.replace("export", "exporT")))

await step("install 1.0.0", v1, new Map(), [{}])
await step("update to 1.0.1", v2, v1.files, [{}])
await step("repair a damaged install", v1, damaged, [{}])
await step("install, both mirrors flip a bit per 90 kB", v1, new Map(), [{ corruptEvery: 90_000 }, { corruptEvery: 90_000 }])
const evil = new Map(v1.objects)
for (const name of [`${app}.br`, "/stax.pack"]) evil.set(name, noise(evil.get(name)!.length, 9))
await step("install, every mirror serves other bytes", v1, new Map(), [{}, {}], evil)
