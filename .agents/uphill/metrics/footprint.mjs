import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  discoverWorkspacePackages,
  emit,
  fileBytes,
  formatBytes,
  readText,
  ROOT,
  walkFiles,
} from "./_lib.mjs"

const workspacePkgs = discoverWorkspacePackages()

for (const pkg of workspacePkgs) {
  const files = walkFiles(join(ROOT, pkg, "src"), [".vibe", ".ts", ".mjs"]).filter(
    (f) => !f.includes(".test.") && !f.includes(".proof."),
  )
  let bytes = 0
  let maxLines = 0
  let maxFile = ""
  for (const f of files) {
    bytes += fileBytes(f)
    const lines = readText(f).split(/\r?\n/).length
    if (lines > maxLines) {
      maxLines = lines
      maxFile = f
    }
  }
  emit("pkg-source-bytes", formatBytes(bytes), { item: pkg, target: "180kB" })
  emit("max-source-file-lines", maxLines, {
    item: pkg,
    target: 700,
    note: maxLines > 700 ? `${maxFile} (${maxLines} lines)` : undefined,
  })
}

const assetsDir = join(ROOT, "apps/host/dist/assets")
if (existsSync(assetsDir)) {
  let gzipBytes = 0
  let rawBytes = 0
  let assetCount = 0
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = join(assetsDir, entry.name)
    const buf = readFileSync(full)
    rawBytes += buf.byteLength
    gzipBytes += gzipSync(buf, { level: 9 }).byteLength
    assetCount++
  }
  emit("host-dist-gzip-bytes", formatBytes(gzipBytes), {
    target: "150kB",
    note: `${assetCount} built asset(s), ${formatBytes(rawBytes)} raw -> ${formatBytes(gzipBytes)} gz`,
  })
}

const benchFile = join(ROOT, "benchmarks/latest.json")
if (existsSync(benchFile)) {
  try {
    const bench = JSON.parse(readFileSync(benchFile, "utf8"))
    const ok = bench.passed === true && Array.isArray(bench.regressions) && bench.regressions.length === 0
    const verify = bench.benchmarks?.["integrity/verifyResourceBytes"]
    const mcp = bench.benchmarks?.["mcp/run"]
    const route = bench.benchmarks?.["node/routeNodeRead"]
    emit("bench-regression-gate", ok ? "pass" : "fail", {
      note: ok
        ? `all budgets passed (${route?.opsPerSec ?? 0} routeNodeRead op/s, verify p95=${verify?.p95Us ?? 0}us)`
        : `${bench.regressions?.length ?? 1} benchmark regression(s)`,
    })
    if (verify && typeof verify.p95Us === "number") {
      emit("bench-verify-sri-p95-us", Math.round(verify.p95Us), {
        target: 3000,
        note: `16 KiB SHA-384 verifyResourceBytes p50=${verify.p50Us}us p95=${verify.p95Us}us`,
      })
    }
    if (mcp && typeof mcp.p95Ms === "number") {
      emit("bench-mcp-run-p95-ms", Number(mcp.p95Ms.toFixed(2)), {
        target: 10,
        note: `Code-Mode MCP run cell p50=${mcp.p50Ms}ms p95=${mcp.p95Ms}ms`,
      })
    }
  } catch {
    emit("bench-regression-gate", "fail", { note: "benchmarks/latest.json invalid JSON" })
  }
} else {
  emit("bench-regression-gate", "fail", { note: "missing benchmarks/latest.json; run bun benchmarks/bench.mjs" })
}
