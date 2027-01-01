/**
 * STAX_ROOT=<checkout with `effect` installed> bun test experiments/PORT-4072
 * STAX_MUTANT_DIR=<dir that resolves `effect` and `@stax/core`> overrides where mutants are written.
 * STAX_ORACLE=<built stax-oracle> additionally regenerates the certificate from Lean.
 */
import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { CertificateError, decode, encode, generate, pinSources } from "../certificate.ts"
import { explore } from "../explore.ts"
import { concretize } from "../model.ts"
import { sqliteAdapter, type SqliteSyncModule } from "../sqlite-adapter.ts"
import { MUTANTS, mutate } from "./mutants.ts"

const root = process.env.STAX_ROOT ?? join(import.meta.dirname, "../../..")
const formal = join(root, "formal")
const storePath = join(root, "packages/services/src/sqlite-sync.ts")
const text = readFileSync(join(import.meta.dirname, "../sync-journal.cert"), "utf8")
const pins = pinSources(formal)
const cert = decode(text, pins)
const load = async (path: string) => sqliteAdapter((await import(pathToFileURL(path).href)) as SqliteSyncModule)
const production = await load(storePath)

describe("production store", () => {
  it("conforms for every session in the certificate", () => {
    const report = explore(cert, production)
    expect(report.counterexample).toBeUndefined()
    expect(report.verdict).toBe("conforms")
    expect(Object.values(report.waived).every((n) => n > 0)).toBe(true)
  }, 60_000)

  it("gives the same answer when states are replayed instead of restored", () => {
    const depth = Math.min(3, cert.depth)
    expect(explore(cert, production, { depth, replay: true })).toEqual(explore(cert, production, { depth }))
  }, 60_000)

  it("gives the same verdict without merging equal states", () => {
    const depth = Math.min(3, cert.depth)
    expect(explore(cert, production, { depth, merge: false }).verdict).toBe("conforms")
  }, 60_000)
})

describe("negative controls", () => {
  it("every waiver is load-bearing: removing one yields a counterexample", () => {
    for (const w of production.waivers) {
      const report = explore(cert, { ...production, waivers: production.waivers.filter((o) => o !== w) })
      expect(report.verdict).toBe("diverges")
    }
  }, 60_000)

  it("a waiver that never fires fails the run", () => {
    const extra = { id: "never", why: "", matches: () => false }
    const report = explore(cert, { ...production, waivers: [...production.waivers, extra] }, { depth: 2 })
    expect(report.verdict).toBe("unused-waiver")
  })

  it("rejects a flipped byte, a changed Lean source and a changed digest", () => {
    const middle = Math.floor(text.length / 2)
    const flipped = `${text.slice(0, middle)}${text[middle] === "A" ? "B" : "A"}${text.slice(middle + 1)}`
    expect(() => decode(flipped, pins)).toThrow(CertificateError)
    expect(() => decode(text, { ...pins, "StaxFormal/SyncJournal.lean": "0".repeat(64) })).toThrow(/stale/)
    expect(() => decode(`${text[0] === "0" ? "1" : "0"}${text.slice(1)}`, pins)).toThrow(/digest/)
  })

  // Mutant files stay in this ignored directory after the run. It resolves the store's dependencies.
  const dir = mkdtempSync(join(process.env.STAX_MUTANT_DIR ?? join(root, "packages/services/node_modules"), ".mutants-"))
  for (const m of MUTANTS) {
    it(`${m.blindSpot === undefined ? "finds a shortest failing session for" : "is known to miss"} ${m.id}`, async () => {
      const path = join(dir, `${m.id}.ts`)
      writeFileSync(path, mutate(readFileSync(storePath, "utf8"), m))
      const adapter = await load(path)
      const report = explore(cert, adapter)
      if (m.blindSpot !== undefined) {
        expect(report.verdict).toBe("conforms")
        return
      }
      expect(report.verdict).toBe("diverges")
      // Minimality: one step less finds nothing.
      const steps = report.counterexample!.steps.length
      if (steps > 1) expect(explore(cert, adapter, { depth: steps - 1 }).counterexample).toBeUndefined()
    }, 60_000)
  }
})

describe.if(process.env.STAX_ORACLE !== undefined)("against Lean", () => {
  it("regenerates the certificate byte for byte", () => {
    const { cert: fresh } = generate((commands) => {
      const run = spawnSync(process.env.STAX_ORACLE!, ["sync"], { input: `${commands.join("\n")}\n`, maxBuffer: 2 ** 31 - 1, encoding: "utf8" })
      return run.stdout.split("\n").filter((l) => l.length > 0)
    }, cert.depth, pins)
    expect(encode(fresh)).toBe(text)
  }, 60_000)
})

it("the certificate enables exactly the actions that have a concrete form", () => {
  cert.edges.forEach((row, s) => row.forEach((code, a) => {
    expect(code === -1).toBe(concretize(cert.states[s]!, cert.actions[a]!) === undefined)
  }))
})
