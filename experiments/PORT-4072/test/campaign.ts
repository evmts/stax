/**
 * Runs every seeded regression through the repository's own suites and through the certificate.
 *
 *   bun test/campaign.ts --tree DIR --work EMPTY_DIR --cert FILE
 *
 * DIR is a checkout with dependencies installed and `formal/.lake/build/bin/stax-oracle` built.
 * Each mutant gets its own `@stax/*` links, so no class exists twice.
 * EMPTY_DIR must resolve the same dependencies (a sibling of DIR under one node_modules is enough).
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { MUTANTS, mutate } from "./mutants.ts"

const arg = (n: string): string => {
  const v = process.argv[process.argv.indexOf(`--${n}`) + 1]
  if (!process.argv.includes(`--${n}`) || v === undefined) throw new Error(`missing --${n}`)
  return resolve(v)
}
const tree = arg("tree")
const work = arg("work")
const cert = arg("cert")
const cli = join(import.meta.dirname, "../cli.ts")
const target = "packages/services/src/sqlite-sync.ts"
const SUITES: ReadonlyArray<readonly [string, string]> = [
  ["unit", "packages/services/src/sqlite-sync.test.ts"],
  ["model-fuzz", "fuzz/sync-journal.fuzz.test.ts"],
  ["lean-diff", "scripts/diff-oracle.test.ts"],
]
const totals: Record<string, { caught: number; ms: number }> = {}
const note = (name: string, caught: boolean, ms: number): string => {
  const t = (totals[name] ??= { caught: 0, ms: 0 })
  t.caught += caught ? 1 : 0
  t.ms += ms
  return `${name}=${caught ? "caught" : "MISSED"}(${ms.toFixed(0)}ms)`
}

for (const m of [{ id: "unchanged", from: "", to: "" }, ...MUTANTS]) {
  const dir = join(work, m.id)
  for (const part of ["packages/services", "packages/core", "packages/integrity", "packages/node", "packages/mcp", "fuzz", "scripts", "formal"]) {
    mkdirSync(join(dir, part, ".."), { recursive: true })
    cpSync(join(tree, part), join(dir, part), { recursive: true })
  }
  mkdirSync(join(dir, "node_modules/@stax"), { recursive: true })
  for (const p of ["core", "integrity", "mcp", "node", "services"]) {
    symlinkSync(join(dir, "packages", p), join(dir, "node_modules/@stax", p))
  }
  const source = readFileSync(join(tree, target), "utf8")
  writeFileSync(join(dir, target), m.id === "unchanged" ? source : mutate(source, m))
  const row: Array<string> = []
  for (const [name, file] of SUITES) {
    const t = performance.now()
    const run = spawnSync("bun", ["test", `./${file}`], { cwd: dir, encoding: "utf8" })
    if (m.id === "unchanged" && run.status !== 0) throw new Error(`${name} fails on unchanged source:\n${run.stderr}`)
    row.push(note(name, run.status !== 0, performance.now() - t))
  }
  const t = performance.now()
  const run = spawnSync("bun", [cli, "check", "--formal", join(tree, "formal"), "--cert", cert, "--impl", join(dir, target)], { encoding: "utf8" })
  if (run.status !== 0 && run.status !== 1) throw new Error(run.stderr)
  if (m.id === "unchanged" && run.status !== 0) throw new Error(`certificate fails on unchanged source:\n${run.stdout}`)
  row.push(note("certificate", run.status === 1, performance.now() - t))
  const steps = /shortest failing session \((\d+) steps\)/.exec(run.stdout)?.[1]
  console.log(`${m.id.padEnd(34)} ${row.join(" ")}${steps === undefined ? "" : ` shortest=${steps}`}`)
}
for (const [name, t] of Object.entries(totals)) {
  console.log(`total ${name.padEnd(12)} caught ${t.caught}/${MUTANTS.length} mean ${(t.ms / (MUTANTS.length + 1)).toFixed(0)} ms`)
}
