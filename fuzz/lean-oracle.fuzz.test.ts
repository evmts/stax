// Lean <-> TypeScript differential oracle fuzzer.
//
// The native `stax-oracle` binary is compiled from the Lean 4 models in
// formal/StaxFormal. This fuzzer drives the production TypeScript code and the
// Lean models with the same randomized transitions and requires identical
// observable results on every one:
//
//   wallet      WalletService approve / sign / direct sign / raw sign, in both
//               signing scopes, vs StaxFormal.Wallet (exact typed refusal,
//               approval id, expiry, signing admissibility)
//   capability  intersectCapabilities, revocation, personOnly authorization
//               vs StaxFormal.Capabilities
//   sync        applyFencedEvent over long fenced histories
//               vs StaxFormal.SyncJournal.appendFrame
//
// Zero discrepancies are tolerated. The Lean side runs in ONE subprocess over
// one batch, so all domains share a single oracle state machine.
//
// Requires the oracle binary: (cd formal && lake build)
// Reproduce a failure: STAX_FUZZ_SEED=<seed> bun test fuzz/lean-oracle.fuzz.test.ts

import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Exit } from "effect"
import { ALL_CAPABILITIES, type Capability } from "../packages/core/src/index.ts"
import {
  applyFencedEvent,
  intersectCapabilities,
  requireCapability,
  type SyncState,
} from "../packages/services/src/index.ts"
import { FUZZ_SEED, Rng, VectorCounter, iterations } from "./_harness.ts"
import { WalletSession } from "./_wallet-cases.ts"

const ORACLE_BIN = resolve(import.meta.dir, "../formal/.lake/build/bin/stax-oracle")

interface Vector {
  readonly domain: "wallet" | "capability" | "sync"
  /** Signing scope of the wallet session, for wallet vectors. */
  readonly scope?: string
  readonly label: string
  readonly command: string
  readonly expected: string
}

const counter = new VectorCounter("lean-oracle")
afterAll(() => counter.report())

function runOracle(commands: ReadonlyArray<string>): ReadonlyArray<string> {
  if (!existsSync(ORACLE_BIN)) {
    throw new Error(`Lean oracle binary not found at ${ORACLE_BIN}. Run: (cd formal && lake build)`)
  }
  const proc = Bun.spawnSync([ORACLE_BIN, "batch"], {
    stdin: Buffer.from(`${commands.join("\n")}\n`, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`stax-oracle exited ${proc.exitCode}: ${Buffer.from(proc.stderr).toString("utf8")}`)
  }
  const lines = Buffer.from(proc.stdout).toString("utf8").split("\n").filter((l) => l.length > 0)
  if (lines.length !== commands.length) {
    throw new Error(`stax-oracle printed ${lines.length} lines for ${commands.length} commands`)
  }
  return lines
}

async function walletVectors(rng: Rng): Promise<Array<Vector>> {
  const out: Array<Vector> = []
  const sessions = iterations(120)
  const steps = 55
  for (let s = 0; s < sessions; s++) {
    const session = new WalletSession(rng.fork(s))
    out.push({ domain: "wallet", label: `s${s}-reset`, command: session.resetCommand(), expected: "ok" })
    for (let i = 0; i < steps; i++) {
      const step = await session.step()
      out.push({
        domain: "wallet",
        scope: session.scope,
        label: `s${s}-${i}-${step.kind} faults=[${step.faults.join(",")}]`,
        command: step.command,
        expected: step.outcome,
      })
    }
  }
  return out
}

async function capabilityVectors(rng: Rng): Promise<Array<Vector>> {
  const out: Array<Vector> = []
  const n = iterations(2_000)
  // Capability names contain ":" but never "," or tab, so they survive the CSV protocol.
  for (let i = 0; i < n; i++) {
    const manifest = rng.subset(ALL_CAPABILITIES, rng.pick([0.2, 0.5, 0.9]))
    const grant = rng.subset(ALL_CAPABILITIES, rng.pick([0.2, 0.5, 0.9]))
    // Duplicates and shuffled order must not change the result set.
    const noisyGrant = rng.bool(0.3) ? [...grant, ...rng.subset(grant, 0.5)].reverse() : grant
    const effective = intersectCapabilities(manifest, noisyGrant)

    // Lean keeps manifest order. TypeScript sorts. Compare as sorted lists on both sides by
    // sending Lean a sorted manifest, which makes its filter output sorted as well.
    const sortedManifest = [...manifest].sort()
    out.push({
      domain: "capability",
      label: `intersect-${i}`,
      command: `capability\tintersect\t${sortedManifest.join(",")}\t${noisyGrant.join(",")}`,
      expected: `ok\t${effective.join(",")}`,
    })

    if (grant.length > 0) {
      const revoked: Capability = rng.pick(grant)
      const after = intersectCapabilities(
        manifest,
        noisyGrant.filter((c) => c !== revoked),
      )
      const stillAllowed = await Effect.runPromiseExit(requireCapability(after, revoked))
      if (Exit.isSuccess(stillAllowed)) {
        throw new Error(`capability ${revoked} survived revocation (case ${i})`)
      }
      out.push({
        domain: "capability",
        label: `revoke-${i}`,
        command: `capability\trevoke\t${sortedManifest.join(",")}\t${noisyGrant.join(",")}\t${revoked}`,
        expected: `ok\t${after.join(",")}`,
      })
    }

    // requireCapability agrees with membership in the effective set for every capability.
    const probe: Capability = rng.pick(ALL_CAPABILITIES)
    const allowed = Exit.isSuccess(await Effect.runPromiseExit(requireCapability(effective, probe)))
    if (allowed !== (manifest.includes(probe) && grant.includes(probe))) {
      throw new Error(`requireCapability(${probe}) disagrees with manifest ∩ grant (case ${i})`)
    }
    const personOnly = rng.bool()
    const trigger = rng.bool() ? "agent" : "user"
    out.push({
      domain: "capability",
      label: `authorize-${i}`,
      command: `capability\tauthorize\tflow-${i}\t${personOnly ? "1" : "0"}\t${trigger}`,
      expected: personOnly && trigger === "agent" ? "err:personOnlyRejected" : "ok",
    })
  }
  return out
}

async function syncVectors(rng: Rng): Promise<Array<Vector>> {
  const out: Array<Vector> = []
  const histories = iterations(60)
  const steps = 60
  let opSeq = 0
  for (let h = 0; h < histories; h++) {
    let state: SyncState<number> = { generation: 1, cursor: 0, projection: 0, events: [] }
    out.push({
      domain: "sync",
      label: `h${h}-reset`,
      command: `sync\treset\tg${h}`,
      expected: `ok\t0\t1\tg${h}\t0\t0`,
    })
    for (let i = 0; i < steps; i++) {
      // Mostly valid next events, with stale generations, duplicate and skipped cursors,
      // generation bumps with and without cursor progress.
      const roll = rng.int(0, 99)
      let generation = state.generation
      let cursor = state.cursor + 1
      if (roll < 55) {
        // valid same-generation append
      } else if (roll < 65) {
        generation = state.generation + rng.int(1, 3)
        cursor = state.cursor + rng.int(1, 5)
      } else if (roll < 73) {
        generation = Math.max(0, state.generation - rng.int(1, 2))
      } else if (roll < 82) {
        cursor = state.cursor - rng.int(0, Math.min(3, state.cursor))
      } else if (roll < 90) {
        cursor = state.cursor + rng.int(2, 6)
      } else {
        generation = state.generation + rng.int(1, 2)
        cursor = state.cursor - rng.int(0, Math.min(2, state.cursor))
      }

      const blockHash = `b${h}-${i}`
      const event = { cursor, generation, actor: "fuzz", payload: i, timestampMs: i }
      const exit = await Effect.runPromiseExit(applyFencedEvent(state, event, (acc: number, e) => acc + e.payload))
      const opId = `op-${opSeq++}`
      const command = `sync\tappend\t${cursor}\t${generation}\t${blockHash}\t${opId}\tp${i}`
      if (Exit.isSuccess(exit)) {
        state = exit.value
        // Lean prints cursor, generation, head hash, event count, pending intents, then payloads.
        // The summary prefix is the comparable part: payload rendering is Lean-specific.
        out.push({
          domain: "sync",
          label: `h${h}-${i}-accept`,
          command,
          expected: `ok\t${state.cursor}\t${state.generation}\t${blockHash}\t${state.events.length}\t0`,
        })
      } else {
        const stale = generation < state.generation
        out.push({
          domain: "sync",
          label: `h${h}-${i}-reject`,
          command,
          expected: `err:${stale ? "staleGeneration" : "nonMonotonicCursor"}\t${state.cursor}\t${state.generation}`,
        })
      }
    }
  }
  return out
}

describe("fuzz: Lean 4 differential oracle (wallet, capability, sync)", () => {
  let vectors: Array<Vector> = []
  let outputs: ReadonlyArray<string> = []

  beforeAll(async () => {
    const root = new Rng(FUZZ_SEED)
    vectors = [
      ...(await walletVectors(root.fork(11))),
      ...(await capabilityVectors(root.fork(12))),
      ...(await syncVectors(root.fork(13))),
    ]
    outputs = runOracle(vectors.map((v) => v.command))
  }, 180_000)

  function check(domain: Vector["domain"]): {
    readonly total: number
    readonly accepted: number
    readonly acceptedByScope: Readonly<Record<string, number>>
  } {
    let total = 0
    let accepted = 0
    const acceptedByScope: Record<string, number> = {}
    for (let i = 0; i < vectors.length; i++) {
      const v = vectors[i]
      if (v === undefined || v.domain !== domain) continue
      const actual = outputs[i] ?? ""
      total += 1
      // Sync lines carry Lean-only trailing columns. Compare the columns TypeScript predicts.
      const matches =
        domain === "sync" ? actual === v.expected || actual.startsWith(`${v.expected}\t`) : actual === v.expected
      if (!matches) {
        throw new Error(
          `Lean/TypeScript discrepancy (STAX_FUZZ_SEED=${FUZZ_SEED}) at ${v.label}\n  command : ${v.command}\n  ts      : ${v.expected}\n  lean    : ${actual}`,
        )
      }
      if (v.expected.startsWith("ok")) {
        accepted += 1
        if (v.scope !== undefined) acceptedByScope[v.scope] = (acceptedByScope[v.scope] ?? 0) + 1
      }
    }
    counter.tick(total)
    return { total, accepted, acceptedByScope }
  }

  it("wallet: 0 discrepancies against StaxFormal.Wallet", () => {
    const { total, accepted, acceptedByScope } = check("wallet")
    expect(total).toBeGreaterThanOrEqual(iterations(120) * 55)
    // Both the accept path and the refuse path must be exercised, in both signing scopes.
    expect(accepted).toBeGreaterThan(total / 20)
    expect(total - accepted).toBeGreaterThan(total / 20)
    expect(acceptedByScope.canonical ?? 0).toBeGreaterThan(0)
    expect(acceptedByScope.local_dev ?? 0).toBeGreaterThan(0)
    console.log(`[stax-fuzz] lean-oracle detail domain=wallet transitions=${total} accepted=${accepted}`)
  })

  it("capability: 0 discrepancies against StaxFormal.Capabilities", () => {
    const { total, accepted } = check("capability")
    expect(total).toBeGreaterThanOrEqual(iterations(2_000) * 2)
    console.log(`[stax-fuzz] lean-oracle detail domain=capability transitions=${total} accepted=${accepted}`)
  })

  it("sync: 0 discrepancies against StaxFormal.SyncJournal", () => {
    const { total, accepted } = check("sync")
    expect(total).toBeGreaterThanOrEqual(iterations(60) * 60)
    expect(accepted).toBeGreaterThan(total / 4)
    expect(total - accepted).toBeGreaterThan(total / 10)
    console.log(`[stax-fuzz] lean-oracle detail domain=sync transitions=${total} accepted=${accepted}`)
  })

  it("runs at least 10,000 randomized transitions at scale 1", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(Math.min(10_000, iterations(10_000)))
    console.log(`[stax-fuzz] lean-oracle detail total=${vectors.length}`)
  })
})
