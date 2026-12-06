#!/usr/bin/env node
// Runs all 6 Uphill metric collectors declared in .agents/uphill/uphill.yaml,
// computes 0-100 Lighthouse category scores + overall score, collects Lean 4 theorem
// inventory, benchmark telemetry, and trust provenance, and emits:
//   - apps/host/public/audit/report.json
//   - apps/host/public/audit/report.html (dark-first Paper theme + light toggle, zero external deps)

import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const UPHILL_YAML = path.join(ROOT, ".agents/uphill/uphill.yaml")
const BENCH_JSON = path.join(ROOT, "benchmarks/latest.json")
const FRONTEND_BENCH_JSON = path.join(ROOT, "benchmarks/frontend-latest.json")
const OUT_DIR = path.join(ROOT, "apps/host/public/audit")

function parseUphillYaml(text) {
  const categories = []
  let currentCat = null
  let currentMetric = null

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue
    const indent = rawLine.length - rawLine.trimStart().length
    const trimmed = rawLine.trim()
    const colon = trimmed.indexOf(":")
    if (colon < 0) continue
    const key = trimmed.slice(0, colon).trim()
    const val = trimmed.slice(colon + 1).trim().replace(/^["']|["']$/g, "")

    if (indent === 0) {
      currentCat = { id: key, title: key, description: "", run: "", metrics: {} }
      categories.push(currentCat)
      currentMetric = null
    } else if (indent === 2 && currentCat) {
      if (key === "title" || key === "description" || key === "run") {
        currentCat[key] = val
        currentMetric = null
      } else {
        currentMetric = { name: key, better: undefined, poor: undefined, description: "" }
        currentCat.metrics[key] = currentMetric
      }
    } else if (indent >= 4 && currentMetric) {
      if (key === "better" || key === "poor" || key === "description") {
        currentMetric[key] = val
      }
    }
  }
  return categories
}

function tokenizeMetricLine(line) {
  const tokens = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++
    if (i >= line.length) break
    if (line[i] === '"') {
      i++
      let buf = ""
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) {
          i++
          buf += line[i]
        } else {
          buf += line[i]
        }
        i++
      }
      if (i < line.length && line[i] === '"') i++
      tokens.push({ quoted: true, value: buf })
    } else {
      let start = i
      while (i < line.length && !/\s/.test(line[i])) i++
      tokens.push({ quoted: false, value: line.slice(start, i) })
    }
  }
  return tokens
}

function parseMetricLines(stdout) {
  const rows = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tokens = tokenizeMetricLine(line)
    if (tokens.length < 2) continue

    const name = tokens[0].value
    let idx = 1
    let item = null
    if (tokens[idx].quoted) {
      item = tokens[idx].value
      idx++
    }
    if (idx >= tokens.length) continue
    const value = tokens[idx].value
    idx++

    let target = null
    let note = null
    while (idx < tokens.length) {
      const kw = tokens[idx].value
      if (kw === "target" && idx + 1 < tokens.length) {
        target = tokens[idx + 1].value
        idx += 2
      } else if (kw === "note" && idx + 1 < tokens.length) {
        note = tokens[idx + 1].value
        idx += 2
      } else {
        idx++
      }
    }
    rows.push({ name, item, value, target, note })
  }
  return rows
}

function parseQuantity(raw) {
  if (raw === null || raw === undefined) return null
  const m = /^(-?\d+(?:\.\d+)?)\s*(B|kB|KB|KiB|MB|MiB|GB|ms|us|s|%)?$/.exec(String(raw).trim())
  if (!m) return null
  const num = Number(m[1])
  const unit = m[2] || ""
  switch (unit) {
    case "B":
      return num
    case "kB":
    case "KB":
      return num * 1_000
    case "KiB":
      return num * 1_024
    case "MB":
      return num * 1_000_000
    case "MiB":
      return num * 1_048_576
    case "GB":
      return num * 1_000_000_000
    case "s":
      return num * 1_000
    default:
      return num
  }
}

function scoreItem(row, meta) {
  if (row.value === "pass") {
    return { score: 100, status: "pass" }
  }
  if (row.value === "fail") {
    return { score: 0, status: "fail" }
  }

  const val = parseQuantity(row.value)
  const target = parseQuantity(row.target)
  const poor = parseQuantity(meta?.poor)
  const better = meta?.better || "lower"

  if (val === null || target === null) {
    return { score: 100, status: "pass" }
  }

  let score
  if (better === "higher") {
    const floor = poor !== null ? poor : 0
    if (val >= target) score = 100
    else if (val <= floor) score = 0
    else score = Math.round(((val - floor) / (target - floor)) * 100)
  } else {
    const ceiling = poor !== null ? poor : target * 2
    if (val <= target) score = 100
    else if (val >= ceiling) score = 0
    else score = Math.round(((ceiling - val) / (ceiling - target)) * 100)
  }

  const clamped = Math.max(0, Math.min(100, score))
  const status = clamped >= 90 ? "pass" : clamped >= 50 ? "warn" : "fail"
  return { score: clamped, status }
}

function detectCommitSha() {
  try {
    return execFileSync("jj", ["--no-pager", "log", "-r", "@-", "--no-graph", "-T", "commit_id.short()"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return "local"
  }
}

function collectLeanProofs() {
  const dir = path.join(ROOT, "formal/StaxFormal")
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".lean"))
    .sort()
    .map((file) => {
      const src = fs.readFileSync(path.join(dir, file), "utf8")
      const stripped = src.replace(/\/-[\s\S]*?-\//g, " ").replace(/--[^\n]*/g, " ")
      const theorems = [...stripped.matchAll(/^\s*(?:theorem|lemma)\s+([A-Za-z0-9_']+)/gm)].map((m) => m[1])
      const sorrys = (stripped.match(/\bsorry\b/g) || []).length
      return {
        module: `StaxFormal.${file.replace(/\.lean$/, "")}`,
        file: `formal/StaxFormal/${file}`,
        theorems,
        theoremCount: theorems.length,
        sorrys,
      }
    })
}

function readBenchmarkSummary() {
  if (!fs.existsSync(BENCH_JSON)) return null
  try {
    return JSON.parse(fs.readFileSync(BENCH_JSON, "utf8"))
  } catch {
    return null
  }
}

function readFrontendBenchmarkSummary() {
  if (!fs.existsSync(FRONTEND_BENCH_JSON)) return null
  try {
    return JSON.parse(fs.readFileSync(FRONTEND_BENCH_JSON, "utf8"))
  } catch {
    return null
  }
}

function resolveTrustProvenance() {
  const actor = (process.env.SMITHERS_ACTOR || process.env.GITHUB_ACTOR || "local-contributor").trim()
  const maintainers = (process.env.SMITHERS_MAINTAINERS || "roninjin10")
    .split(",")
    .map((s) => s.trim().toLowerCase())
  const controlled = process.env.SMITHERS_CONTROLLED_SANDBOX === "1"
  const hasWrite = Boolean(
    process.env.SMITHERS_CACHE_WRITE_TOKEN || process.env.SMITHERS_OBJECT_STORE_WRITE_TOKEN,
  )
  if (controlled && hasWrite) {
    return {
      tier: "trusted:sandbox",
      badge: "Trusted (Smithers Controlled Sandbox)",
      canWriteSharedCache: true,
      canSatisfyMergeGate: true,
      namespace: "trusted/main",
      actor,
    }
  }
  if (maintainers.includes(actor.toLowerCase()) && hasWrite) {
    return {
      tier: "trusted:maintainer",
      badge: "Trusted (Maintainer)",
      canWriteSharedCache: true,
      canSatisfyMergeGate: true,
      namespace: "trusted/main",
      actor,
    }
  }
  return {
    tier: "untrusted:contributor",
    badge: "Untrusted (Local / Contributor Run)",
    canWriteSharedCache: false,
    canSatisfyMergeGate: false,
    namespace: `untrusted/${(process.env.SMITHERS_CACHE_NAMESPACE || "local").replace(/[^a-z0-9._-]+/gi, "-").toLowerCase()}`,
    actor,
  }
}

function runCollector(runCmd) {
  const parts = runCmd.trim().split(/\s+/)
  const bin = parts[0] === "node" ? process.execPath : parts[0]
  const args = parts.slice(1)
  const res = spawnSync(bin, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, UPHILL_METRICS: "" },
    timeout: 90_000,
  })
  if (res.status !== 0) {
    throw new Error(`Collector failed (${runCmd}): ${(res.stderr || res.stdout || "").trim()}`)
  }
  return parseMetricLines(res.stdout || "")
}

if (!fs.existsSync(UPHILL_YAML)) {
  process.stderr.write("Missing .agents/uphill/uphill.yaml\n")
  process.exit(1)
}

const configCategories = parseUphillYaml(fs.readFileSync(UPHILL_YAML, "utf8"))
const categories = []
const opportunities = []

for (const catCfg of configCategories) {
  const rows = runCollector(catCfg.run)
  const grouped = new Map()
  for (const row of rows) {
    if (!grouped.has(row.name)) grouped.set(row.name, [])
    grouped.get(row.name).push(row)
  }

  const metrics = []
  for (const [metricName, metricRows] of grouped.entries()) {
    const meta = catCfg.metrics[metricName] || {}
    const items = metricRows.map((row) => {
      const scored = scoreItem(row, meta)
      if (scored.score < 100) {
        opportunities.push({
          category: catCfg.id,
          categoryTitle: catCfg.title,
          metric: metricName,
          item: row.item,
          score: scored.score,
          gain: 100 - scored.score,
          summary: `${metricName}${row.item ? ` (${row.item})` : ""}: ${row.value} -> ${row.target ?? "pass"}${row.note ? ` (${row.note})` : ""}`,
        })
      }
      return {
        item: row.item,
        value: row.value,
        target: row.target ?? (row.value === "pass" || row.value === "fail" ? "pass" : null),
        score: scored.score,
        status: scored.status,
        note: row.note,
      }
    })
    const metricScore =
      items.length > 0 ? Math.round(items.reduce((acc, it) => acc + it.score, 0) / items.length) : 0
    metrics.push({
      name: metricName,
      description: meta.description || "",
      score: metricScore,
      items,
    })
  }

  const catScore =
    metrics.length > 0 ? Math.round(metrics.reduce((acc, m) => acc + m.score, 0) / metrics.length) : 0
  categories.push({
    id: catCfg.id,
    title: catCfg.title,
    description: catCfg.description,
    score: catScore,
    metrics,
  })
}

const overallScore =
  categories.length > 0
    ? Math.round(categories.reduce((acc, c) => acc + c.score, 0) / categories.length)
    : 0

opportunities.sort((a, b) => b.gain - a.gain || a.category.localeCompare(b.category))

const commitSha = detectCommitSha()
const leanProofs = collectLeanProofs()
const benchmarks = readBenchmarkSummary()
const frontendBench = readFrontendBenchmarkSummary()
const trust = resolveTrustProvenance()
const generatedAt = new Date().toISOString()

const report = {
  schemaVersion: 1,
  repo: "evmts/stax",
  smithersUrl: "https://smithers.sh/evmts/stax",
  liveUrl: "https://stack.tevm.sh",
  commitSha,
  generatedAt,
  overallScore,
  trust,
  leanProofs,
  benchmarks: benchmarks
    ? {
        runtime: benchmarks.runtime,
        platform: benchmarks.platform,
        passed: benchmarks.passed,
        generatedAt: benchmarks.generatedAt,
        metrics: benchmarks.benchmarks,
      }
    : null,
  frontendBenchmarks: frontendBench
    ? {
        passed: frontendBench.passed,
        generatedAt: frontendBench.generatedAt,
        host: frontendBench.host,
        site: frontendBench.site,
        cssHygiene: frontendBench.cssHygiene,
      }
    : null,
  categories,
  opportunities: opportunities.slice(0, 12),
  digestSha256: "",
}

const canonical = JSON.stringify({ ...report, digestSha256: undefined })
report.digestSha256 = createHash("sha256").update(canonical).digest("hex")

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")

function tone(score) {
  if (score >= 90) return { color: "var(--tone-pass)", bg: "var(--tone-pass-bg)", label: "Good" }
  if (score >= 50) return { color: "var(--tone-warn)", bg: "var(--tone-warn-bg)", label: "Needs Work" }
  return { color: "var(--tone-fail)", bg: "var(--tone-fail-bg)", label: "Poor" }
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function gaugeSvg(score, size = 104) {
  const t = tone(score)
  const r = 44
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - Math.max(0, Math.min(100, score)) / 100)
  return `<svg width="${size}" height="${size}" viewBox="0 0 108 108" role="img" aria-label="Score ${score} out of 100">
    <circle cx="54" cy="54" r="${r}" fill="${t.bg}" stroke="var(--gauge-track)" stroke-width="7"/>
    <circle cx="54" cy="54" r="${r}" fill="none" stroke="${t.color}" stroke-width="7" stroke-linecap="round"
      stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" transform="rotate(-90 54 54)"/>
    <text x="54" y="61" text-anchor="middle" font-size="26" font-weight="600" fill="${t.color}" class="mono">${score}</text>
  </svg>`
}

const totalTheorems = leanProofs.reduce((acc, p) => acc + p.theoremCount, 0)
const totalSorrys = leanProofs.reduce((acc, p) => acc + p.sorrys, 0)

function renderBenchCards() {
  if (!report.benchmarks) return ""
  const b = report.benchmarks.metrics
  const cards = [
    {
      label: "SRI Hash (64 KB)",
      val: `${b["integrity/computeSri-64kb"]?.mbPerSec ?? 0} MB/s`,
      sub: `p95 ${b["integrity/computeSri-64kb"]?.p95Ms ?? 0} ms`,
    },
    {
      label: "SRI Hash (1 MiB)",
      val: `${b["integrity/computeSri-1mib"]?.mbPerSec ?? 0} MB/s`,
      sub: `p95 ${b["integrity/computeSri-1mib"]?.p95Ms ?? 0} ms`,
    },
    {
      label: "Verify Bytes (16 KB)",
      val: `${b["integrity/verifyResourceBytes"]?.p50Us ?? 0} us`,
      sub: `p95 ${b["integrity/verifyResourceBytes"]?.p95Us ?? 0} us`,
    },
    {
      label: "Node Read Router",
      val: `${((b["node/routeNodeRead"]?.opsPerSec ?? 0) / 1_000_000).toFixed(1)}M op/s`,
      sub: `p50 ${b["node/routeNodeRead"]?.p50Us ?? 0} us`,
    },
    {
      label: "ServiceRegistry",
      val: `${Math.round((b["services/ServiceRegistry.findByRdns"]?.opsPerSec ?? 0) / 1_000)}k op/s`,
      sub: `p50 ${b["services/ServiceRegistry.findByRdns"]?.p50Us ?? 0} us`,
    },
    {
      label: "Code-Mode MCP",
      val: `${b["mcp/run"]?.p50Ms ?? 0} ms`,
      sub: `p95 ${b["mcp/run"]?.p95Ms ?? 0} ms`,
    },
    {
      label: "Host Bundle (gz)",
      val: b["host/bundleSize"]?.built ? `${b["host/bundleSize"].gzipKb} KiB` : "unbuilt",
      sub: `budget <= ${Math.round((b["host/bundleSize"]?.budgetGzipBytes ?? 153600) / 1024)} KiB`,
    },
    ...(report.frontendBenchmarks
      ? [
          {
            label: "Host Entry JS (br)",
            val: `${(report.frontendBenchmarks.host.chunks.initialJsBrotliBytes / 1024).toFixed(1)} KiB`,
            sub: `FCP ${report.frontendBenchmarks.host.load.fcpMs} ms · max INP ${report.frontendBenchmarks.host.maxInpMs} ms`,
          },
          {
            label: "Site First Load",
            val: `${(report.frontendBenchmarks.site.load.firstLoadTransferBytes / 1024).toFixed(1)} KiB`,
            sub: `CLS ${report.frontendBenchmarks.site.load.cls} · max INP ${report.frontendBenchmarks.site.maxInpMs} ms`,
          },
          {
            label: "CSS Compositor",
            val: report.frontendBenchmarks.cssHygiene.passed ? "0 hazards" : "FAIL",
            sub: "GPU-only motion & containment",
          },
        ]
      : []),
  ]
  return `
    <section class="panel">
      <div class="panel-head">
        <div>
          <h2>Performance &amp; Footprint Benchmarks</h2>
          <p class="sub">${esc(report.benchmarks.runtime)} · ${esc(report.benchmarks.platform)} · measured from real workspace packages</p>
        </div>
        <span class="pill ${report.benchmarks.passed ? "pill-pass" : "pill-fail"}">${report.benchmarks.passed ? "All Budgets Green" : "Regression Detected"}</span>
      </div>
      <div class="bench-grid">
        ${cards
          .map(
            (c) => `<div class="mini-card">
          <div class="mini-label">${esc(c.label)}</div>
          <div class="mini-val mono">${esc(c.val)}</div>
          <div class="mini-sub mono">${esc(c.sub)}</div>
        </div>`,
          )
          .join("")}
      </div>
    </section>`
}

const html = `<!doctype html>
<html lang="en" data-theme="paper-dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Stax Backpressure Audit Report (${overallScore}/100)</title>
<style>
  :root,
  [data-theme="paper-dark"] {
    --bg: #0d1514;
    --surface: #13201e;
    --surface-muted: #192927;
    --ink: #f7f4ee;
    --ink-muted: #9eb3af;
    --border: #253b38;
    --gold: #c9a24b;
    --accent: #45c4b2;
    --gauge-track: rgba(158, 179, 175, 0.16);
    --tone-pass: #45c4b2;
    --tone-pass-bg: rgba(69, 196, 178, 0.12);
    --tone-warn: #d8a94a;
    --tone-warn-bg: rgba(216, 169, 74, 0.14);
    --tone-fail: #f87171;
    --tone-fail-bg: rgba(248, 113, 113, 0.14);
  }
  [data-theme="paper-light"] {
    --bg: #f7f4ee;
    --surface: #ffffff;
    --surface-muted: #efeae0;
    --ink: #0d1514;
    --ink-muted: #4b5a58;
    --border: #dcd4c5;
    --gold: #a67c24;
    --accent: #0f766e;
    --gauge-track: rgba(13, 21, 20, 0.10);
    --tone-pass: #0f766e;
    --tone-pass-bg: rgba(15, 118, 110, 0.10);
    --tone-warn: #a67c24;
    --tone-warn-bg: rgba(166, 124, 36, 0.12);
    --tone-fail: #b91c1c;
    --tone-fail-bg: rgba(185, 28, 28, 0.10);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--ink);
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .mono, code {
    font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  }
  code { font-size: 12px; }
  .proof-line { height: 1px; background: var(--gold); opacity: 0.7; }
  .wrap { max-width: 1140px; margin: 0 auto; padding: 28px 20px 64px; }
  header.top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    padding-bottom: 20px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 24px;
  }
  h1 { margin: 0 0 6px; font-size: 24px; font-weight: 600; letter-spacing: -0.02em; }
  h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { margin: 3px 0 0; font-size: 13px; color: var(--ink-muted); }
  .meta { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; color: var(--ink-muted); }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 500;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
  }
  .pill-pass { border-color: var(--tone-pass); color: var(--tone-pass); background: var(--tone-pass-bg); }
  .pill-warn { border-color: var(--tone-warn); color: var(--tone-warn); background: var(--tone-warn-bg); }
  .pill-fail { border-color: var(--tone-fail); color: var(--tone-fail); background: var(--tone-fail-bg); }
  .theme-btn {
    cursor: pointer;
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface-muted);
    color: var(--ink);
  }
  .theme-btn:hover { border-color: var(--accent); }
  .gauges {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(144px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .gauge-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px 10px;
    text-align: center;
    text-decoration: none;
    color: inherit;
    transition: border-color 120ms ease;
  }
  .gauge-card:hover { border-color: var(--gold); }
  .gauge-card.overall { border-color: var(--gold); }
  .gauge-title { margin-top: 8px; font-size: 13px; font-weight: 600; }
  .gauge-sub { margin-top: 2px; font-size: 11px; color: var(--ink-muted); }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 18px;
    justify-content: center;
    font-size: 12px;
    color: var(--ink-muted);
    margin-bottom: 24px;
  }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
    margin-bottom: 16px;
  }
  .panel-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 14px;
  }
  .proof-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
    gap: 10px;
  }
  .bench-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
    gap: 10px;
  }
  .mini-card {
    min-width: 0;
    background: var(--surface-muted);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 11px 12px;
    overflow-wrap: anywhere;
  }
  .mini-label { font-size: 11px; color: var(--ink-muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .mini-val { font-size: 17px; font-weight: 600; margin-top: 4px; color: var(--ink); }
  .mini-sub { font-size: 11px; color: var(--ink-muted); margin-top: 2px; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-top: 1px solid var(--border); vertical-align: top; }
  th {
    color: var(--ink-muted);
    font-weight: 600;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    border-top: none;
  }
  .status-pass { color: var(--tone-pass); font-weight: 600; }
  .status-warn { color: var(--tone-warn); font-weight: 600; }
  .status-fail { color: var(--tone-fail); font-weight: 600; }
  .opp-list { margin: 0; padding-left: 18px; font-size: 13px; }
  .opp-list li { margin-bottom: 6px; }
  footer.foot {
    margin-top: 24px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 10px;
    font-size: 12px;
    color: var(--ink-muted);
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
  <div class="proof-line" aria-hidden="true"></div>
  <div class="wrap">
    <header class="top">
      <div>
        <h1>Stax Uphill Lighthouse Audit</h1>
        <div class="meta">
          <span>Repo: <code>${esc(report.repo)}</code></span>
          <span>Commit: <code>${esc(report.commitSha)}</code></span>
          <span>Generated: <code>${esc(report.generatedAt)}</code></span>
          <span>SHA-256: <code>${esc(report.digestSha256.slice(0, 12))}</code></span>
        </div>
      </div>
      <div class="actions">
        <span class="pill ${trust.canSatisfyMergeGate ? "pill-pass" : "pill-warn"}">${esc(trust.badge)}</span>
        <span class="pill">Namespace: <code>${esc(trust.namespace)}</code></span>
        <button id="theme-toggle" class="theme-btn" type="button" aria-label="Toggle Paper light and dark theme">Paper Light</button>
      </div>
    </header>

    <section class="gauges" aria-label="Lighthouse category scores">
      <div class="gauge-card overall">
        ${gaugeSvg(overallScore)}
        <div class="gauge-title">Overall Stax</div>
        <div class="gauge-sub">6 categories</div>
      </div>
      ${categories
        .map(
          (c) => `<a class="gauge-card" href="#cat-${esc(c.id)}">
        ${gaugeSvg(c.score)}
        <div class="gauge-title">${esc(c.title)}</div>
        <div class="gauge-sub">${c.metrics.length} audits</div>
      </a>`,
        )
        .join("")}
    </section>

    <div class="legend">
      <span><i class="dot" style="background:var(--tone-fail)"></i>0-49 Poor</span>
      <span><i class="dot" style="background:var(--tone-warn)"></i>50-89 Needs Work</span>
      <span><i class="dot" style="background:var(--tone-pass)"></i>90-100 Good</span>
    </div>

    <section class="panel">
      <div class="panel-head">
        <div>
          <h2>Lean 4 Formal Verification (${totalTheorems} theorems, ${totalSorrys} sorrys)</h2>
          <p class="sub">Machine-checked invariants in <code>formal/StaxFormal/</code></p>
        </div>
        <span class="pill ${totalSorrys === 0 && leanProofs.length > 0 ? "pill-pass" : "pill-fail"}">${totalSorrys === 0 ? "0 sorrys verified" : `${totalSorrys} sorrys found`}</span>
      </div>
      <div class="proof-grid">
        ${leanProofs
          .map(
            (p) => `<div class="mini-card">
          <div class="mini-label">${esc(p.module)}</div>
          <div class="mini-val mono">${p.theoremCount} theorems</div>
          <div class="mini-sub mono">${p.sorrys} sorrys · ${esc(p.file)}</div>
        </div>`,
          )
          .join("")}
      </div>
    </section>

    ${renderBenchCards()}

    ${
      report.opportunities.length > 0
        ? `<section class="panel">
      <div class="panel-head">
        <div>
          <h2>Actionable Opportunities (${report.opportunities.length})</h2>
          <p class="sub">Audits below target sorted by Lighthouse score gain</p>
        </div>
      </div>
      <ul class="opp-list">
        ${report.opportunities
          .map(
            (o) => `<li><strong>${esc(o.categoryTitle)}</strong> · <code>${esc(o.summary)}</code> <span class="mono" style="color:var(--tone-warn)">(+${o.gain} pts)</span></li>`,
          )
          .join("")}
      </ul>
    </section>`
        : ""
    }

    ${categories
      .map(
        (cat) => `
    <section class="panel" id="cat-${esc(cat.id)}">
      <div class="panel-head">
        <div>
          <h2>${esc(cat.title)}</h2>
          <p class="sub">${esc(cat.description)}</p>
        </div>
        <span class="pill ${cat.score >= 90 ? "pill-pass" : cat.score >= 50 ? "pill-warn" : "pill-fail"} mono">${cat.score}/100</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Audit</th>
              <th>Scope</th>
              <th>Measured</th>
              <th>Target</th>
              <th>Score</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            ${cat.metrics
              .flatMap((m) =>
                m.items.map(
                  (it) => `<tr>
              <td><code>${esc(m.name)}</code></td>
              <td><code>${esc(it.item ?? "repo")}</code></td>
              <td><code>${esc(it.value)}</code></td>
              <td><code>${esc(it.target ?? "pass")}</code></td>
              <td class="status-${it.status} mono">${it.score}</td>
              <td style="color:var(--ink-muted)">${esc(it.note ?? m.description)}</td>
            </tr>`,
                ),
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </section>`,
      )
      .join("")}

    <footer class="foot">
      <span>Powered by Uphill &amp; Smithers · <a href="${esc(report.smithersUrl)}">Smithers Factory</a> · <a href="./report.json">Raw JSON</a></span>
      <span>Paper Theme · dark-first <code>#0d1514</code> / light <code>#f7f4ee</code> · zero external assets</span>
    </footer>
  </div>
<script>
(function () {
  var root = document.documentElement;
  var btn = document.getElementById("theme-toggle");
  var key = "stax-audit-theme";
  function apply(theme) {
    root.setAttribute("data-theme", theme);
    if (btn) btn.textContent = theme === "paper-dark" ? "Paper Light" : "Paper Dark";
  }
  try {
    var saved = localStorage.getItem(key);
    if (saved === "paper-light" || saved === "paper-dark") apply(saved);
  } catch (_) {}
  if (btn) {
    btn.addEventListener("click", function () {
      var next = root.getAttribute("data-theme") === "paper-dark" ? "paper-light" : "paper-dark";
      apply(next);
      try { localStorage.setItem(key, next); } catch (_) {}
    });
  }
})();
</script>
</body>
</html>
`

fs.writeFileSync(path.join(OUT_DIR, "report.html"), html, "utf8")
process.stdout.write(
  `Stax audit report built: overall=${overallScore}/100 (${categories.map((c) => `${c.id}=${c.score}`).join(", ")}) -> apps/host/public/audit/{report.json,report.html}\n`,
)
