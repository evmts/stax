/**
 *   bun cli.ts generate --formal DIR --oracle BIN --depth N --out FILE     (needs a built stax-oracle)
 *   bun cli.ts check    --formal DIR --cert FILE --impl sqlite-sync.ts [--depth N] [--strict] [--no-merge] [--replay]
 *
 * Exit status: 0 conforms, 1 diverges, 2 unusable input (stale or damaged certificate, bad arguments).
 * `--strict` drops the reviewed waivers and so shows the first difference between Lean and the store.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { decode, encode, generate, pinSources } from "./certificate.ts"
import { explore } from "./explore.ts"
import { sqliteAdapter, type SqliteSyncModule } from "./sqlite-adapter.ts"

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? undefined : process.argv[i + 1]
}
function need(name: string): string {
  const v = flag(name)
  if (v === undefined) throw new Error(`missing --${name}`)
  return v
}
function depthFlag(): number | undefined {
  const v = flag("depth")
  if (v === undefined) return undefined
  if (!/^[1-9]\d*$/.test(v)) throw new Error(`--depth must be a positive integer, got ${v}`)
  return Number(v)
}

async function main(): Promise<number> {
  const started = performance.now()
  const ms = (): string => `${(performance.now() - started).toFixed(0)} ms`
  switch (process.argv[2]) {
    case "generate": {
      const bin = need("oracle")
      const { cert, stats } = generate((commands) => {
        const run = spawnSync(bin, ["sync"], { input: `${commands.join("\n")}\n`, maxBuffer: 2 ** 31 - 1, encoding: "utf8" })
        if (run.status !== 0) throw new Error(`oracle failed: ${run.error?.message ?? run.stderr}`)
        return run.stdout.split("\n").filter((l) => l.length > 0)
      }, depthFlag() ?? 4, pinSources(need("formal")))
      const text = encode(cert)
      writeFileSync(need("out"), text)
      console.log(`certificate depth=${cert.depth} states=${cert.states.length} leanCommands=${stats.oracleCommands} bytes=${text.length} in ${ms()}`)
      return 0
    }
    case "check": {
      const cert = decode(readFileSync(need("cert"), "utf8"), pinSources(need("formal")))
      const module = (await import(pathToFileURL(resolve(need("impl"))).href)) as SqliteSyncModule
      const adapter = sqliteAdapter(module)
      const depth = depthFlag()
      const report = explore(cert, process.argv.includes("--strict") ? { ...adapter, waivers: [] } : adapter, {
        ...(depth === undefined ? {} : { depth }),
        merge: !process.argv.includes("--no-merge"),
        replay: process.argv.includes("--replay"),
      })
      console.log(`${report.verdict} depth=${report.depth} sessions=${report.sessionsCovered} transitions=${report.transitions} states=${report.productStates} waived=${JSON.stringify(report.waived)} in ${ms()}`)
      if (report.counterexample !== undefined) {
        console.log(`shortest failing session (${report.counterexample.steps.length} steps):`)
        report.counterexample.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`))
        console.log(`  => ${report.counterexample.problem}`)
      }
      return report.verdict === "conforms" ? 0 : 1
    }
    default:
      throw new Error("usage: cli.ts generate|check (see the header of cli.ts)")
  }
}

main().then(
  (code) => { process.exitCode = code },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 2
  },
)
