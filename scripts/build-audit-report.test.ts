import { expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

interface Item {
  item: string
  score: number
  status: string
}

interface Report {
  overallScore: number
  categories: {
    id: string
    score: number
    metrics: { name: string; score: number; items: Item[] }[]
  }[]
  opportunities: { category: string; item: string; gain: number; score: number }[]
}

// The CLI resolves both inputs and outputs relative to its own file. Run an
// unchanged copy with plain metric files as collectors and no inherited secrets.
function buildReport(categories: { id: string; config?: string; rows: string[] }[]): Report {
  const root = mkdtempSync(join(tmpdir(), "stax-report-"))
  try {
    mkdirSync(join(root, "scripts"))
    mkdirSync(join(root, ".agents/uphill"), { recursive: true })
    const script = "scripts/build-audit-report.mjs"
    copyFileSync(join(import.meta.dir, "build-audit-report.mjs"), join(root, script))
    const yaml = categories.map(({ id, config, rows }) => {
      writeFileSync(join(root, id + ".txt"), rows.join("\n"))
      return `${id}:\n  run: /bin/cat ${id}.txt\n${config ?? ""}`
    })
    writeFileSync(join(root, ".agents/uphill/uphill.yaml"), yaml.join("\n"))
    execFileSync(Bun.which("node")!, [script], { cwd: root, env: { PATH: root } })
    return JSON.parse(readFileSync(join(root, "apps/host/public/audit/report.json"), "utf8"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// Use the installed Stax toolchain through elan, or a standalone Lean on PATH.
function scoreOracle(queries: string[]): string[] {
  const elan = Bun.which("elan") ?? join(homedir(), ".elan/bin/elan")
  const args = ["-DwarningAsError=true", "--run", join(import.meta.dir, "AuditScore.lean")]
  const useElan = existsSync(elan)
  if (useElan) args.unshift("run", "leanprover/lean4:v4.35.0", "lean")
  const output = execFileSync(useElan ? elan : "lean", args, {
    input: queries.join("\n") + "\n",
    encoding: "utf8",
  })
  return output.trim().split("\n")
}

it("matches Lean in both directions and across equivalent unit scales", () => {
  // Equality is bounded. At width 40, for example, JS computes (23 / 40) * 100
  // just below 57.5, while the exact model rounds that tie up to 58.
  const points: { width: number; step: number }[] = []
  for (let width = 1; width <= 32; width++) {
    for (let step = -1; step <= width + 1; step++) points.push({ width, step })
  }
  const expected = scoreOracle(points.map(({ width, step }) => `${width} ${Math.max(0, step)}`))
  expect(expected).toHaveLength(624)

  // Each metric spans all widths, from one step worse than poor to one past
  // target. The scale theorem lets all six encodings use the same oracle.
  const config: string[] = []
  const rows: string[] = []
  const names: string[] = []
  for (const direction of ["higher", "lower"]) {
    const sign = direction === "higher" ? 1 : -1
    for (const [unit, small, factor] of [["", "", 1], ["s", "ms", 1000], ["KiB", "B", 1024]] as const) {
      const name = `${direction}-${unit || "raw"}`
      names.push(name)
      config.push(`  ${name}:\n    better: ${direction}\n    poor: 40${unit}`)
      for (const { width, step } of points) {
        const value = (40 + sign * step) * factor
        const target = 40 + sign * width
        rows.push(`${name} "width=${width} step=${step}" ${value}${small} target ${target}${unit}`)
      }
    }
  }
  const report = buildReport([{ id: "scores", config: config.join("\n"), rows }])
  const metrics = report.categories[0]!.metrics
  expect(metrics.map(m => m.name)).toEqual(names)
  for (const { name, items } of metrics) {
    expect(items).toHaveLength(points.length)
    points.forEach(({ width, step }, i) => {
      const { item, score, status } = items[i]!
      const label = `width=${width} step=${step}`
      expect([item, `${score} ${status}`], `${name} ${label}`).toEqual([label, expected[i]!])
    })
  }
}, 30_000)

it("classifies half-point ties after rounding and omits a rounded 100 from opportunities", () => {
  const report = buildReport([
    {
      id: "coverage",
      config: "  count:\n    better: higher",
      rows: [98, 99, 178, 179, 199].map(n => `count "case ${n}" ${n} target 200`),
    },
  ])
  const items = report.categories[0]!.metrics[0]!.items
  expect(items.map(({ score, status }) => [score, status])).toEqual([
    [49, "fail"], [50, "warn"], [89, "warn"], [90, "pass"], [100, "pass"],
  ])
  expect(report.opportunities.map(o => o.gain)).toEqual([51, 50, 11, 10])
})

it("normalizes units, rounds at each aggregation level and ranks gains across categories", () => {
  const report = buildReport([
    {
      id: "speed",
      rows: [
        'latency "cold start" 1.11s target 1000ms',
        'size "bundle" 1.536kB target 1KiB',
        'latency "warm start" 1100ms target 1s',
        'latency "cached" 0.5s target 1s',
      ],
    },
    {
      id: "checks",
      rows: ['gate "types" pass', 'gate "tests" fail', 'gate "lint" pass'],
    },
  ])
  const [speed, checks] = report.categories
  expect(speed!.metrics[0]!.items.map(({ item, score, status }) => [item, score, status])).toEqual([
    ["cold start", 89, "warn"],
    ["warm start", 90, "pass"],
    ["cached", 100, "pass"],
  ])
  expect(speed!.metrics.map(m => [m.name, m.score])).toEqual([["latency", 93], ["size", 50]])
  expect(checks!.metrics[0]!.score).toBe(67)
  expect(report.categories.map(c => [c.id, c.score])).toEqual([["speed", 72], ["checks", 67]])
  expect(report.overallScore).toBe(70)
  expect(report.opportunities.map(o => [o.category, o.item, o.score, o.gain])).toEqual([
    ["checks", "tests", 0, 100],
    ["speed", "bundle", 50, 50],
    ["speed", "cold start", 89, 11],
    ["speed", "warm start", 90, 10],
  ])
})

it("breaks equal gains by category before cutting the list to twelve", () => {
  const config = "  ratio:\n    better: higher"
  const leaders = Array.from({ length: 11 }, (_, i) => `ratio "r${i}" ${i} target 100`)
  const report = buildReport([
    { id: "zeta", config, rows: ['ratio "z" 80 target 100', ...leaders] },
    { id: "alpha", config, rows: ['ratio "a" 80 target 100'] },
  ])
  expect(report.opportunities.map(o => o.item)).toEqual([
    "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "a",
  ])
})
