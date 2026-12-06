#!/usr/bin/env bun
// Real performance and footprint benchmark suite for Stax workspace packages.
// Runs high-resolution warmup + percentile measurements, writes benchmarks/latest.json,
// and exits non-zero if any regression exceeds its declared budget.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { Effect } from "effect"

import { computeSri, sealManifest, verifyResourceBytes } from "../packages/integrity/src/index.ts"
import { ExecutionEngine, makeStaxNode, routeNodeRead } from "../packages/node/src/index.ts"
import { ExecutionEngineLocal } from "../packages/node/src/execution-engine-local.ts"
import { makeInMemoryServiceRegistry } from "../packages/services/src/index.ts"
import { createStaxMcpServer } from "../packages/mcp/src/index.ts"

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, "..")
const OUT_FILE = join(__dirname, "latest.json")

const BUDGETS = {
  computeSri64kbMaxP95Ms: 8.0,
  computeSri64kbMinMbPerSec: 25.0,
  computeSri1mibMaxP95Ms: 30.0,
  computeSri1mibMinMbPerSec: 50.0,
  verifyResourceBytesMaxP95Us: 3_000.0,
  routeNodeReadMinOpsPerSec: 1_000_000,
  serviceRegistryFindMinOpsPerSec: 50_000,
  mcpRunMaxP95Ms: 25.0,
  // Sum of every asset, including the lazy runtime chunk. That chunk now carries the ZEVM
  // WebAssembly engine inlined as base64 (about 290 KiB gzipped), which is the real EVM the
  // host executes simulations in. The first-load budget lives in frontend-perf.mjs.
  hostBundleMaxGzipBytes: 420 * 1024,
}

function makeDeterministicPayload(sizeBytes) {
  const buf = new Uint8Array(sizeBytes)
  let state = 0x9e3779b9
  for (let i = 0; i < sizeBytes; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    buf[i] = (state >>> 24) & 0xff
  }
  return buf
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function round(n, digits = 3) {
  const factor = 10 ** digits
  return Math.round(n * factor) / factor
}

async function benchAsyncSamples(fn, warmupCount, sampleCount) {
  for (let i = 0; i < warmupCount; i++) {
    await fn(i)
  }
  const samplesMs = new Array(sampleCount)
  const totalStart = performance.now()
  for (let i = 0; i < sampleCount; i++) {
    const t0 = performance.now()
    await fn(i)
    samplesMs[i] = performance.now() - t0
  }
  const totalMs = performance.now() - totalStart
  samplesMs.sort((a, b) => a - b)
  const meanMs = totalMs / sampleCount
  return {
    samples: sampleCount,
    totalMs: round(totalMs, 3),
    meanMs: round(meanMs, 4),
    p50Ms: round(percentile(samplesMs, 50), 4),
    p95Ms: round(percentile(samplesMs, 95), 4),
    p99Ms: round(percentile(samplesMs, 99), 4),
    opsPerSec: Math.round(sampleCount / (totalMs / 1000)),
  }
}

function benchSyncBatched(fn, warmupOps, batchSize, batches) {
  let sink = 0
  for (let i = 0; i < warmupOps; i++) {
    sink ^= fn(i)
  }
  const perOpUs = new Array(batches)
  const totalStart = performance.now()
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now()
    for (let i = 0; i < batchSize; i++) {
      sink ^= fn(b * batchSize + i)
    }
    const elapsedMs = performance.now() - t0
    perOpUs[b] = (elapsedMs * 1000) / batchSize
  }
  const totalMs = performance.now() - totalStart
  perOpUs.sort((a, b) => a - b)
  const totalOps = batchSize * batches
  return {
    sink,
    samples: totalOps,
    batches,
    batchSize,
    totalMs: round(totalMs, 3),
    p50Us: round(percentile(perOpUs, 50), 4),
    p95Us: round(percentile(perOpUs, 95), 4),
    opsPerSec: Math.round(totalOps / (totalMs / 1000)),
  }
}

function measureHostBundleSize() {
  const assetsDir = join(ROOT, "apps/host/dist/assets")
  if (!existsSync(assetsDir)) {
    return {
      built: false,
      rawBytes: 0,
      gzipBytes: 0,
      gzipKb: 0,
      budgetGzipBytes: BUDGETS.hostBundleMaxGzipBytes,
      files: [],
      passed: true,
      note: "apps/host/dist/assets not built; skipped size gate",
    }
  }

  const entries = readdirSync(assetsDir)
    .map((name) => join(assetsDir, name))
    .filter((full) => statSync(full).isFile())
    .sort()

  let rawBytes = 0
  let gzipBytes = 0
  const files = []

  for (const full of entries) {
    const raw = readFileSync(full)
    const gz = gzipSync(raw, { level: 9 })
    rawBytes += raw.byteLength
    gzipBytes += gz.byteLength
    files.push({
      path: relative(ROOT, full),
      rawBytes: raw.byteLength,
      gzipBytes: gz.byteLength,
    })
  }

  const passed = gzipBytes <= BUDGETS.hostBundleMaxGzipBytes
  return {
    built: true,
    rawBytes,
    gzipBytes,
    gzipKb: round(gzipBytes / 1024, 2),
    budgetGzipBytes: BUDGETS.hostBundleMaxGzipBytes,
    files,
    passed,
    note: passed
      ? `${round(gzipBytes / 1024, 2)} KiB gz <= ${round(BUDGETS.hostBundleMaxGzipBytes / 1024, 0)} KiB budget`
      : `${round(gzipBytes / 1024, 2)} KiB gz exceeds ${round(BUDGETS.hostBundleMaxGzipBytes / 1024, 0)} KiB budget`,
  }
}

async function main() {
  const regressions = []

  // 1. integrity/computeSri on 64 KB and 1 MiB payloads
  const payload64kb = makeDeterministicPayload(64 * 1024)
  const sri64 = await benchAsyncSamples(() => computeSri(payload64kb, "sha384"), 20, 200)
  const sri64MbPerSec = round((payload64kb.byteLength / (1024 * 1024)) / (sri64.meanMs / 1000), 1)
  const sri64Pass =
    sri64.p95Ms <= BUDGETS.computeSri64kbMaxP95Ms &&
    sri64MbPerSec >= BUDGETS.computeSri64kbMinMbPerSec
  if (!sri64Pass) {
    regressions.push(
      `integrity/computeSri-64kb failed budget (p95=${sri64.p95Ms}ms, throughput=${sri64MbPerSec} MB/s)`,
    )
  }

  const payload1mib = makeDeterministicPayload(1024 * 1024)
  const sri1m = await benchAsyncSamples(() => computeSri(payload1mib, "sha384"), 8, 60)
  const sri1mMbPerSec = round((payload1mib.byteLength / (1024 * 1024)) / (sri1m.meanMs / 1000), 1)
  const sri1mPass =
    sri1m.p95Ms <= BUDGETS.computeSri1mibMaxP95Ms &&
    sri1mMbPerSec >= BUDGETS.computeSri1mibMinMbPerSec
  if (!sri1mPass) {
    regressions.push(
      `integrity/computeSri-1mib failed budget (p95=${sri1m.p95Ms}ms, throughput=${sri1mMbPerSec} MB/s)`,
    )
  }

  // 2. integrity/verifyResourceBytes latency (p50/p95 us)
  const payload16kb = makeDeterministicPayload(16 * 1024)
  const sealed = await sealManifest(
    {
      "/index.html": new TextEncoder().encode("<!doctype html><html><body>stax</body></html>"),
      "/assets/app.js": payload16kb,
    },
    {
      appName: "bench-app",
      appVersion: "1.0.0",
      capabilities: ["node:read"],
    },
  )
  const verifyRes = await benchAsyncSamples(
    () => Effect.runPromise(verifyResourceBytes(sealed.manifest, "/assets/app.js", payload16kb)),
    30,
    300,
  )
  const verifyP50Us = round(verifyRes.p50Ms * 1000, 1)
  const verifyP95Us = round(verifyRes.p95Ms * 1000, 1)
  const verifyPass = verifyP95Us <= BUDGETS.verifyResourceBytesMaxP95Us
  if (!verifyPass) {
    regressions.push(
      `integrity/verifyResourceBytes failed budget (p95=${verifyP95Us}us > ${BUDGETS.verifyResourceBytesMaxP95Us}us)`,
    )
  }

  // 3. node/routeNodeRead throughput (ops/sec)
  const addr = "0x1111111111111111111111111111111111111111"
  const routeRequests = [
    { kind: "mutable_account", address: addr },
    { kind: "immutable_bytecode", address: addr, blockNumber: 24_000_000n },
    { kind: "block_by_number", blockNumber: 25_000_100n },
    { kind: "address_history", address: addr },
  ]
  const routeStates = [
    { mode: "trusted_fork", forkBlockNumber: 25_000_000n, epoch: 3, inImmutableCache: false, inEpochCache: false },
    { mode: "trusted_fork", forkBlockNumber: 25_000_000n, epoch: 3, inImmutableCache: true, inEpochCache: true },
    { mode: "trusted_local", epoch: 1, inImmutableCache: false, inEpochCache: false },
    { mode: "light_client", epoch: 1, inImmutableCache: false, inEpochCache: false },
  ]
  const routeRes = benchSyncBatched(
    (i) => {
      const target = routeNodeRead(routeRequests[i & 3], routeStates[(i >>> 2) & 3])
      return target.length
    },
    20_000,
    2_000,
    200,
  )
  const routePass = routeRes.opsPerSec >= BUDGETS.routeNodeReadMinOpsPerSec
  if (!routePass) {
    regressions.push(
      `node/routeNodeRead failed budget (${routeRes.opsPerSec} ops/s < ${BUDGETS.routeNodeReadMinOpsPerSec} ops/s)`,
    )
  }

  // 4. services/ServiceRegistry.findByRdns throughput (ops/sec)
  const registry = makeInMemoryServiceRegistry()
  const rdnsList = [
    "sh.tevm.stax.wallet",
    "sh.tevm.stax.explorer",
    "sh.tevm.stax.node",
    "sh.tevm.stax.vfs",
    "sh.tevm.stax.sync",
    "sh.tevm.stax.notify",
  ]
  for (let i = 0; i < rdnsList.length; i++) {
    Effect.runSync(
      registry.announce(
        {
          info: {
            uuid: `00000000-0000-4000-8000-00000000000${i + 1}`,
            name: `Stax Service ${i + 1}`,
            icon: "data:image/svg+xml,<svg/>",
            rdns: rdnsList[i],
          },
          version: "0.1.0",
          capabilities: ["node:read"],
        },
        { id: i + 1 },
      ),
    )
  }
  const registryRes = benchSyncBatched(
    (i) => {
      const found = Effect.runSync(registry.findByRdns(rdnsList[i % rdnsList.length]))
      return found ? 1 : 0
    },
    5_000,
    500,
    160,
  )
  const registryPass = registryRes.opsPerSec >= BUDGETS.serviceRegistryFindMinOpsPerSec
  if (!registryPass) {
    regressions.push(
      `services/ServiceRegistry.findByRdns failed budget (${registryRes.opsPerSec} ops/s < ${BUDGETS.serviceRegistryFindMinOpsPerSec} ops/s)`,
    )
  }

  // 5. mcp/run cell execution latency (p50/p95 ms)
  // The MCP server reads through a real engine-backed node on the local development chain.
  const engine = await Effect.runPromise(Effect.gen(function* () {
    return yield* ExecutionEngine
  }).pipe(Effect.provide(ExecutionEngineLocal)))
  const mcpNode = makeStaxNode({ mode: "trusted_local", chainId: 8453 }, engine)
  const mcpServer = createStaxMcpServer({ workspaceRoot: ROOT, node: mcpNode })
  const mcpCell = [
    `const r = await ctx.call("node/read", { kind: "mutable_account", address: "${addr}" })`,
    `return done({ target: r.target, chainId: r.chainId })`,
  ].join("\n")
  const mcpRes = await benchAsyncSamples(() => mcpServer.runCode(mcpCell, "agent"), 10, 80)
  const mcpPass = mcpRes.p95Ms <= BUDGETS.mcpRunMaxP95Ms
  if (!mcpPass) {
    regressions.push(
      `mcp/run failed budget (p95=${mcpRes.p95Ms}ms > ${BUDGETS.mcpRunMaxP95Ms}ms)`,
    )
  }

  // 6. host/bundleSize (gzipped bytes of apps/host/dist/assets/*)
  const bundleRes = measureHostBundleSize()
  if (!bundleRes.passed) {
    regressions.push(`host/bundleSize failed budget (${bundleRes.note})`)
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
    platform: `${process.platform}-${process.arch}`,
    budgets: BUDGETS,
    passed: regressions.length === 0,
    regressions,
    benchmarks: {
      "integrity/computeSri-64kb": {
        payloadBytes: payload64kb.byteLength,
        algorithm: "sha384",
        p50Ms: sri64.p50Ms,
        p95Ms: sri64.p95Ms,
        opsPerSec: sri64.opsPerSec,
        mbPerSec: sri64MbPerSec,
        budgetMaxP95Ms: BUDGETS.computeSri64kbMaxP95Ms,
        budgetMinMbPerSec: BUDGETS.computeSri64kbMinMbPerSec,
        passed: sri64Pass,
      },
      "integrity/computeSri-1mib": {
        payloadBytes: payload1mib.byteLength,
        algorithm: "sha384",
        p50Ms: sri1m.p50Ms,
        p95Ms: sri1m.p95Ms,
        opsPerSec: sri1m.opsPerSec,
        mbPerSec: sri1mMbPerSec,
        budgetMaxP95Ms: BUDGETS.computeSri1mibMaxP95Ms,
        budgetMinMbPerSec: BUDGETS.computeSri1mibMinMbPerSec,
        passed: sri1mPass,
      },
      "integrity/verifyResourceBytes": {
        payloadBytes: payload16kb.byteLength,
        p50Us: verifyP50Us,
        p95Us: verifyP95Us,
        opsPerSec: verifyRes.opsPerSec,
        budgetMaxP95Us: BUDGETS.verifyResourceBytesMaxP95Us,
        passed: verifyPass,
      },
      "node/routeNodeRead": {
        samples: routeRes.samples,
        p50Us: routeRes.p50Us,
        p95Us: routeRes.p95Us,
        opsPerSec: routeRes.opsPerSec,
        budgetMinOpsPerSec: BUDGETS.routeNodeReadMinOpsPerSec,
        passed: routePass,
      },
      "services/ServiceRegistry.findByRdns": {
        samples: registryRes.samples,
        p50Us: registryRes.p50Us,
        p95Us: registryRes.p95Us,
        opsPerSec: registryRes.opsPerSec,
        budgetMinOpsPerSec: BUDGETS.serviceRegistryFindMinOpsPerSec,
        passed: registryPass,
      },
      "mcp/run": {
        samples: mcpRes.samples,
        p50Ms: mcpRes.p50Ms,
        p95Ms: mcpRes.p95Ms,
        opsPerSec: mcpRes.opsPerSec,
        budgetMaxP95Ms: BUDGETS.mcpRunMaxP95Ms,
        passed: mcpPass,
      },
      "host/bundleSize": bundleRes,
    },
  }

  mkdirSync(__dirname, { recursive: true })
  writeFileSync(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`, "utf8")

  const lines = [
    `Stax Benchmarks (${report.runtime}, ${report.platform})`,
    `------------------------------------------------------------------------`,
    `integrity/computeSri (64 KB)   : ${String(sri64MbPerSec).padStart(7)} MB/s | p50=${sri64.p50Ms}ms | p95=${sri64.p95Ms}ms | ${sri64Pass ? "PASS" : "FAIL"}`,
    `integrity/computeSri (1 MiB)   : ${String(sri1mMbPerSec).padStart(7)} MB/s | p50=${sri1m.p50Ms}ms | p95=${sri1m.p95Ms}ms | ${sri1mPass ? "PASS" : "FAIL"}`,
    `integrity/verifyResourceBytes  : ${String(verifyRes.opsPerSec).padStart(7)} op/s | p50=${verifyP50Us}us | p95=${verifyP95Us}us | ${verifyPass ? "PASS" : "FAIL"}`,
    `node/routeNodeRead             : ${String(routeRes.opsPerSec).padStart(9)} op/s | p50=${routeRes.p50Us}us | p95=${routeRes.p95Us}us | ${routePass ? "PASS" : "FAIL"}`,
    `services/ServiceRegistry.find  : ${String(registryRes.opsPerSec).padStart(9)} op/s | p50=${registryRes.p50Us}us | p95=${registryRes.p95Us}us | ${registryPass ? "PASS" : "FAIL"}`,
    `mcp/run (Code-Mode cell)       : ${String(mcpRes.opsPerSec).padStart(7)} op/s | p50=${mcpRes.p50Ms}ms | p95=${mcpRes.p95Ms}ms | ${mcpPass ? "PASS" : "FAIL"}`,
    `host/bundleSize                : ${bundleRes.built ? `${bundleRes.gzipKb} KiB gz (${bundleRes.gzipBytes} B)` : "not built"} | ${bundleRes.passed ? "PASS" : "FAIL"}`,
    `------------------------------------------------------------------------`,
    `Wrote benchmarks/latest.json (${report.passed ? "ALL BUDGETS PASSED" : `${regressions.length} REGRESSION(S)`})`,
  ]
  process.stdout.write(`${lines.join("\n")}\n`)

  if (!report.passed) {
    for (const msg of regressions) {
      process.stderr.write(`REGRESSION: ${msg}\n`)
    }
    process.exit(1)
  }
}

await main()
