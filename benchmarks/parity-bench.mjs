#!/usr/bin/env bun
// Stax parity benchmark: warm and cold latency with a zero-tolerance correctness gate.
//
//   bun benchmarks/parity-bench.mjs            # table
//   bun benchmarks/parity-bench.mjs --json     # machine-readable
//   STAX_BENCH_ROUNDS=40 bun benchmarks/parity-bench.mjs
//
// What it measures
//   warm  One timed batch over the full input set, in this process, after the JIT has seen the
//         target. Reported per operation.
//   cold  The first call of the target in a brand-new `bun` process (module load excluded, JIT
//         and caches cold). One fresh process per sample.
//   Warm and cold samples are interleaved round by round, so slow drift on a shared host hits
//   both series equally.
//
// What it gates (exit code 1)
//   Parity. Every benchmark target is a production function with an INDEPENDENT reference
//   implementation in this file (node:crypto for digests and HMACs, a decision table for the
//   router, a set model for capabilities and scopes, a predicate for sync fencing). Before any
//   timing, every input runs through both and the results must be identical. After timing, the
//   outputs produced inside the timed loops are compared with the reference again. One
//   mismatch fails the run. Tolerance is zero.
//
// What it does not gate
//   Wall-clock numbers. They depend on the host, so they are reported with
//   min / median / p95 / p99 / IQR and never compared with a hard-coded budget here.
//   `bun run bench` keeps the absolute latency budgets.

import { createHash, createHmac } from "node:crypto"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Exit } from "effect"

import { ALL_CAPABILITIES } from "../packages/core/src/index.ts"
import { computeSri } from "../packages/integrity/src/index.ts"
import { sanitizeMcpScopes } from "../packages/mcp/src/index.ts"
import { routeNodeRead } from "../packages/node/src/index.ts"
import {
  applyFencedEvent,
  computeCanonicalEnvelopeDigest,
  createSimulationAttestation,
  intersectCapabilities,
  verifySimulationAttestation,
} from "../packages/services/src/index.ts"

const SELF = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SELF), "..")
const ROUNDS = Math.max(5, Number(process.env.STAX_BENCH_ROUNDS ?? 25))
const SEED = 0x5eed1e55

// ---------------------------------------------------------------------------
// Deterministic inputs
// ---------------------------------------------------------------------------

function rngOf(seed) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (t ^ (t >>> 14)) >>> 0
  }
  return {
    next,
    int: (min, max) => min + (next() % (max - min + 1)),
    bool: (p = 0.5) => next() / 0x1_0000_0000 < p,
    pick: (xs) => xs[next() % xs.length],
    hex: (bytes) => {
      let out = "0x"
      for (let i = 0; i < bytes; i++) out += (next() & 0xff).toString(16).padStart(2, "0")
      return out
    },
    bytes: (n) => {
      const out = new Uint8Array(n)
      for (let i = 0; i < n; i++) out[i] = next() & 0xff
      return out
    },
  }
}

const ADDRESS = "0x1111111111111111111111111111111111111111"
const SECRET = "parity-bench-attestation-secret"

// ---------------------------------------------------------------------------
// Independent reference implementations
// ---------------------------------------------------------------------------

// routeNodeRead as a decision table keyed by (mode, kind), written from the documented
// routing rules and not from the production switch.
function refRoute(req, st) {
  if (req.kind === "address_history") return "minimal_indexer"
  const local = st.mode === "trusted_local"
  const fork = st.mode === "trusted_fork"
  const miss = local ? "local_evm" : fork ? "fork_engine" : "light_client_verified"
  if (req.kind === "mutable_account") return st.inEpochCache ? "lru_cache" : miss
  if (req.kind === "immutable_bytecode") {
    if (st.inImmutableCache) return "lru_cache"
    const preFork =
      fork && st.forkBlockNumber !== undefined && req.blockNumber !== undefined && req.blockNumber <= st.forkBlockNumber
    return preFork ? "upstream_rpc" : miss
  }
  // block_by_number
  if (fork) {
    const postFork = req.blockNumber > (st.forkBlockNumber ?? 0n)
    if (postFork) return st.inEpochCache ? "lru_cache" : "fork_engine"
    return st.inImmutableCache ? "lru_cache" : "upstream_rpc"
  }
  return st.inImmutableCache ? "lru_cache" : miss
}

function refIntersect(manifest, grant) {
  const out = []
  for (const c of manifest) if (grant.indexOf(c) !== -1 && out.indexOf(c) === -1) out.push(c)
  return out.sort()
}

function refSanitize(tier, scopes) {
  const out = []
  for (const raw of scopes) {
    if (typeof raw !== "string") continue
    const s = raw.trim().toLowerCase()
    if (s === "" || s === "person:only") continue
    if (tier === "untrusted:contributor" && (s === "cache:write" || s === "artifact:write")) continue
    if (!out.includes(s)) out.push(s)
  }
  return out.sort()
}

function refFenceAccepts(state, event) {
  if (!Number.isSafeInteger(event.generation) || !Number.isSafeInteger(event.cursor)) return false
  if (event.generation < state.generation) return false
  if (event.generation === state.generation) return event.cursor === state.cursor + 1
  return event.cursor > state.cursor
}

function refSri(bytes) {
  return `sha384-${createHash("sha384").update(bytes).digest("base64")}`
}

function refEnvelopeDigest(e) {
  const canonical = JSON.stringify([
    "stax:unsigned-tx-envelope:v1",
    e.account.toLowerCase(),
    e.chainId,
    e.txType,
    e.nonce,
    e.to.toLowerCase(),
    e.value.toString(10),
    e.calldata.toLowerCase(),
    e.gasLimit.toString(10),
    e.maxFeePerGas.toString(10),
    e.maxPriorityFeePerGas.toString(10),
    e.simulationBlockHash.toLowerCase(),
    e.expiresAt,
  ])
  return `0x${createHash("sha256").update(canonical).digest("hex")}`
}

// trustTierFor, restated from its documented rule: any override or local chain is T0,
// a pinned upstream fork or a replayed witness is T1, proof backed execution is T2.
function refTrustTier(kind, overridden) {
  if (overridden || kind === "local_evm") return "T0"
  return kind === "proven" ? "T2" : "T1"
}

function refAttestation(r) {
  const payload = JSON.stringify([
    "stax:simulation-receipt-attestation:v2",
    r.receiptId,
    r.verifierTag,
    r.executionKind,
    r.trustTier,
    r.stateOverridden,
    r.txDigest.toLowerCase(),
    r.chainId,
    r.forkBlockNumber.toString(10),
    r.blockHash.toLowerCase(),
    r.envelopeDigest.toLowerCase(),
    r.gasUsed.toString(10),
    r.succeeded,
    r.simulatedAtMs,
    r.expiresAtMs,
    r.expiresAt,
    r.assetDeltas.map((d) => [d.asset, d.deltaWei.toString(10)]),
  ])
  return `0x${createHmac("sha256", SECRET).update(payload).digest("hex")}`
}

// ---------------------------------------------------------------------------
// Targets: { name, inputs, run(input) -> comparable string, ref(input) -> comparable string }
// ---------------------------------------------------------------------------

function buildTargets() {
  const targets = []

  {
    const r = rngOf(SEED ^ 1)
    const modes = ["trusted_local", "trusted_fork", "light_client"]
    const inputs = []
    for (let i = 0; i < 4096; i++) {
      const hasFork = r.bool(0.8)
      const fb = BigInt(r.pick([0, 1, 100, r.int(2, 1_000_000)]))
      const kind = r.pick(["block_by_number", "immutable_bytecode", "mutable_account", "address_history"])
      const bn = fb + BigInt(r.pick([-2, -1, 0, 1, 2, 50]))
      const blockNumber = bn < 0n ? 0n : bn
      const req =
        kind === "block_by_number"
          ? { kind, blockNumber }
          : kind === "immutable_bytecode"
            ? r.bool(0.7)
              ? { kind, address: ADDRESS, blockNumber }
              : { kind, address: ADDRESS }
            : { kind, address: ADDRESS }
      const st = {
        mode: r.pick(modes),
        ...(hasFork ? { forkBlockNumber: fb } : {}),
        epoch: r.int(0, 9),
        inImmutableCache: r.bool(),
        inEpochCache: r.bool(),
      }
      inputs.push([req, st])
    }
    targets.push({
      name: "node/routeNodeRead",
      inputs,
      run: ([req, st]) => routeNodeRead(req, st),
      ref: ([req, st]) => refRoute(req, st),
    })
  }

  {
    const r = rngOf(SEED ^ 2)
    const inputs = []
    for (let i = 0; i < 2048; i++) {
      const manifest = ALL_CAPABILITIES.filter(() => r.bool(r.pick([0.2, 0.5, 0.9])))
      const base = ALL_CAPABILITIES.filter(() => r.bool(r.pick([0.2, 0.5, 0.9])))
      const grant = r.bool(0.3) ? [...base, ...base].reverse() : base
      inputs.push([manifest, grant])
    }
    targets.push({
      name: "services/intersectCapabilities",
      inputs,
      run: ([m, g]) => intersectCapabilities(m, g).join(","),
      ref: ([m, g]) => refIntersect(m, g).join(","),
    })
  }

  {
    const r = rngOf(SEED ^ 3)
    const pool = ["wiki:read", "node:read", "mcp:run", "cache:write", "artifact:write", "person:only", " Wiki:Read ", "PERSON:ONLY", "", "  "]
    const tiers = ["trusted:owner", "trusted:agent", "untrusted:contributor"]
    const inputs = []
    for (let i = 0; i < 2048; i++) {
      const scopes = []
      const n = r.int(0, 10)
      for (let k = 0; k < n; k++) scopes.push(r.pick(pool))
      inputs.push([r.pick(tiers), scopes])
    }
    targets.push({
      name: "mcp/sanitizeMcpScopes",
      inputs,
      run: ([t, s]) => sanitizeMcpScopes(t, s).join(","),
      ref: ([t, s]) => refSanitize(t, s).join(","),
    })
  }

  {
    const r = rngOf(SEED ^ 4)
    const inputs = []
    for (let i = 0; i < 2048; i++) {
      const state = { generation: r.int(1, 5), cursor: r.int(0, 1000), projection: 0, events: [] }
      const event = {
        generation: state.generation + r.pick([-1, 0, 0, 0, 1, 2]),
        cursor: state.cursor + r.pick([-1, 0, 1, 1, 1, 2, 7]),
        actor: "bench",
        payload: i,
        timestampMs: i,
      }
      inputs.push([state, event])
    }
    const project = (acc, e) => acc + e.payload
    targets.push({
      name: "services/applyFencedEvent",
      inputs,
      run: ([state, event]) => {
        const exit = Effect.runSyncExit(applyFencedEvent(state, event, project))
        return Exit.isSuccess(exit) ? `ok:${exit.value.generation}:${exit.value.cursor}:${exit.value.projection}` : "refused"
      },
      ref: ([state, event]) =>
        refFenceAccepts(state, event) ? `ok:${event.generation}:${event.cursor}:${state.projection + event.payload}` : "refused",
    })
  }

  {
    const r = rngOf(SEED ^ 5)
    const inputs = []
    for (let i = 0; i < 64; i++) inputs.push(r.bytes(r.pick([0, 1, 64, 4096, 65536])))
    targets.push({
      name: "integrity/computeSri(sha384)",
      inputs,
      async: true,
      run: (bytes) => computeSri(bytes, "sha384"),
      ref: (bytes) => refSri(bytes),
    })
  }

  const envelopes = []
  {
    const r = rngOf(SEED ^ 6)
    for (let i = 0; i < 256; i++) {
      envelopes.push({
        account: r.bool() ? ADDRESS : ADDRESS.toUpperCase().replace("0X", "0x"),
        chainId: r.pick([1, 8453, 84532]),
        txType: r.pick(["eip1559", "eip2930", "eip4844", "eip7702"]),
        nonce: r.int(0, 1_000_000),
        to: r.hex(20),
        value: BigInt(r.next()) * BigInt(r.next()),
        calldata: r.hex(r.int(0, 200)),
        gasLimit: BigInt(21_000 + r.int(0, 1_000_000)),
        maxFeePerGas: BigInt(r.next()),
        maxPriorityFeePerGas: BigInt(r.int(0, 1_000_000)),
        simulationBlockHash: r.hex(32),
        expiresAt: 1_700_000_000_000 + r.int(0, 1_000_000),
      })
    }
    targets.push({
      name: "services/computeCanonicalEnvelopeDigest",
      inputs: envelopes,
      async: true,
      run: (e) => computeCanonicalEnvelopeDigest(e),
      ref: (e) => refEnvelopeDigest(e),
    })
  }

  {
    const r = rngOf(SEED ^ 7)
    const receipts = envelopes.map((e, i) => {
      const executionKind = r.pick(["local_evm", "witness_reexecution", "local_fork_lazy", "proven"])
      const stateOverridden = r.bool(0.25)
      return {
      receiptId: `sim-${i}`,
      txDigest: r.hex(32),
      chainId: e.chainId,
      forkBlockNumber: BigInt(r.int(1, 30_000_000)),
      gasUsed: BigInt(21_000 + r.int(0, 500_000)),
      succeeded: r.bool(0.9),
      assetDeltas: r.bool() ? [{ asset: "ETH", deltaWei: -BigInt(r.next()) }] : [],
      simulatedAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
      verifierTag: "zevm-local-fork",
      executionKind,
      trustTier: refTrustTier(executionKind, stateOverridden),
      stateOverridden,
      blockHash: e.simulationBlockHash,
      envelopeDigest: r.hex(32),
      expiresAt: e.expiresAt,
      }
    })
    targets.push({
      name: "services/createSimulationAttestation",
      inputs: receipts,
      async: true,
      run: (rcpt) => createSimulationAttestation(rcpt, SECRET),
      ref: (rcpt) => refAttestation(rcpt),
    })
    // Verification parity: the production verifier must accept the reference HMAC and must
    // reject it after a one-field change, including the v2 trust fields.
    const tamper = [
      (a) => ({ ...a, gasUsed: a.gasUsed + 1n }),
      (a) => ({ ...a, trustTier: a.trustTier === "T2" ? "T1" : "T2" }),
      (a) => ({ ...a, stateOverridden: !a.stateOverridden }),
      (a) => ({ ...a, executionKind: a.executionKind === "proven" ? "local_evm" : "proven" }),
    ]
    const signed = receipts.map((rcpt, i) => {
      const attested = { ...rcpt, attestation: refAttestation(rcpt) }
      return i % 2 === 0 ? [attested, true] : [tamper[((i - 1) / 2) % tamper.length](attested), false]
    })
    targets.push({
      name: "services/verifySimulationAttestation",
      inputs: signed,
      async: true,
      run: async ([rcpt]) => String(await verifySimulationAttestation(rcpt, SECRET)),
      ref: ([, expected]) => String(expected),
    })
  }

  return targets
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function quantile(sorted, q) {
  if (sorted.length === 0) return Number.NaN
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length
  const variance = sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, sorted.length - 1)
  const q1 = quantile(sorted, 0.25)
  const q3 = quantile(sorted, 0.75)
  return {
    samples: sorted.length,
    min: sorted[0],
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    iqr: q3 - q1,
    mean,
    stddev: Math.sqrt(variance),
  }
}

// ---------------------------------------------------------------------------
// Cold child: one first call in a fresh process
// ---------------------------------------------------------------------------

async function coldChild(name) {
  const target = buildTargets().find((t) => t.name === name)
  if (!target) throw new Error(`unknown target ${name}`)
  const input = target.inputs[0]
  const t0 = Bun.nanoseconds()
  const out = target.async ? await target.run(input) : target.run(input)
  const ns = Bun.nanoseconds() - t0
  const expected = target.ref(input)
  process.stdout.write(JSON.stringify({ ns, parity: String(out) === String(expected) }))
}

function spawnCold(name) {
  const proc = Bun.spawnSync(["bun", SELF, "--cold-child", name], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) {
    throw new Error(`cold child for ${name} exited ${proc.exitCode}: ${Buffer.from(proc.stderr).toString("utf8")}`)
  }
  return JSON.parse(Buffer.from(proc.stdout).toString("utf8"))
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const json = process.argv.includes("--json")
  const targets = buildTargets()
  const report = []
  let mismatches = 0
  let parityChecks = 0

  for (const target of targets) {
    // 1. Zero-tolerance parity gate over every input, before any timing.
    const expected = target.inputs.map((input) => String(target.ref(input)))
    for (let i = 0; i < target.inputs.length; i++) {
      const got = String(target.async ? await target.run(target.inputs[i]) : target.run(target.inputs[i]))
      parityChecks += 1
      if (got !== expected[i]) {
        mismatches += 1
        if (mismatches <= 10) {
          console.error(`PARITY MISMATCH ${target.name} input #${i}: production=${got} reference=${expected[i]}`)
        }
      }
    }

    // 2. Interleaved cold and warm sampling.
    const warm = []
    const cold = []
    const outputs = new Array(target.inputs.length)
    for (let round = 0; round < ROUNDS; round++) {
      const child = spawnCold(target.name)
      parityChecks += 1
      if (!child.parity) {
        mismatches += 1
        console.error(`PARITY MISMATCH ${target.name} in cold child (round ${round})`)
      }
      cold.push(child.ns)

      const t0 = Bun.nanoseconds()
      if (target.async) {
        for (let i = 0; i < target.inputs.length; i++) outputs[i] = await target.run(target.inputs[i])
      } else {
        for (let i = 0; i < target.inputs.length; i++) outputs[i] = target.run(target.inputs[i])
      }
      warm.push((Bun.nanoseconds() - t0) / target.inputs.length)

      // 3. The outputs produced inside the timed loop are checked too.
      for (let i = 0; i < outputs.length; i++) {
        parityChecks += 1
        if (String(outputs[i]) !== expected[i]) {
          mismatches += 1
          if (mismatches <= 10) console.error(`PARITY MISMATCH ${target.name} timed round ${round} input #${i}`)
        }
      }
    }
    report.push({ name: target.name, inputs: target.inputs.length, warmNsPerOp: summarize(warm), coldNsFirstCall: summarize(cold) })
  }

  const summary = {
    schemaVersion: 1,
    runtime: `bun ${Bun.version}`,
    platform: `${process.platform}-${process.arch}`,
    rounds: ROUNDS,
    benchmarks: report.length,
    parityChecks,
    parityMismatches: mismatches,
    passed: mismatches === 0,
    results: report,
  }

  if (json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    const us = (ns) => (ns / 1000).toFixed(ns < 10_000 ? 3 : 1).padStart(10)
    console.log(`Stax parity benchmark (${summary.runtime}, ${summary.platform}, ${ROUNDS} interleaved rounds)`)
    console.log("-".repeat(118))
    console.log(`${"target".padEnd(42)} ${"series".padEnd(5)} ${"min us".padStart(10)} ${"median us".padStart(10)} ${"p95 us".padStart(10)} ${"p99 us".padStart(10)} ${"IQR us".padStart(10)} ${"n".padStart(4)}`)
    for (const r of report) {
      for (const [label, s] of [["warm", r.warmNsPerOp], ["cold", r.coldNsFirstCall]]) {
        console.log(`${(label === "warm" ? r.name : "").padEnd(42)} ${label.padEnd(5)} ${us(s.min)} ${us(s.median)} ${us(s.p95)} ${us(s.p99)} ${us(s.iqr)} ${String(s.samples).padStart(4)}`)
      }
    }
    console.log("-".repeat(118))
    console.log(`warm = per-operation time of one batch in a JIT-warm process. cold = first call in a fresh process.`)
    console.log(`[stax-bench] benchmarks=${summary.benchmarks} rounds=${ROUNDS} parity_checks=${parityChecks} parity_mismatches=${mismatches}`)
  }

  if (mismatches !== 0) {
    console.error(`PARITY GATE FAILED: ${mismatches} mismatch(es) across ${parityChecks} checks (tolerance is zero)`)
    process.exit(1)
  }
  if (!json) console.log("parity gate ok: 0 mismatches (tolerance is zero)")
}

const coldIdx = process.argv.indexOf("--cold-child")
if (coldIdx !== -1) {
  await coldChild(process.argv[coldIdx + 1])
} else {
  await main()
}
