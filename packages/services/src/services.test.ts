import { describe, expect, it, spyOn } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ALL_CAPABILITIES, JournalIntegrityError, NodeReadError, SyncFencingError, type Capability } from "@stax/core"
import {
  ApprovalExpiredError,
  EnvelopeMismatchError,
  ExplorerService,
  ExplorerServiceMemory,
  makeMemoryExplorerService,
  JournalStore,
  JournalStoreMemory,
  OpaqueRawSignRefusedError,
  ServiceRegistry,
  ServiceRegistryMemory,
  SettlementAdapter,
  SettlementAdapterReference,
  SyncService,
  SyncServiceMemory,
  UnsupportedTxTypeError,
  VfsService,
  VfsServiceMemory,
  WalletService,
  SIMULATION_EXECUTION_KINDS,
  WalletServiceMemory,
  computeCanonicalEnvelopeDigest,
  computeTxDigest,
  createSimulationAttestation,
  envelopeToTransactionRequest,
  formatTokenUnits,
  intersectCapabilities,
  makeInMemoryJournalStore,
  makeInMemoryServiceRegistry,
  makeInMemorySyncService,
  makeMemoryWalletService,
  signingRefusalReason,
  trustTierFor,
  normalizeTransactionEnvelope,
  requireCapability,
  resolveIndexedContract,
  resolveIndexedToken,
  verifySimulationAttestation,
  checkSimulationAttestation,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
  type UnsignedTransactionEnvelope,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"
const OPENING_HASH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const STATE_HASH_1 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const STATE_HASH_2 = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

async function makeAttestedReceipt(
  unsigned: SimulationReceiptUnsigned,
  secret?: string,
): Promise<SimulationReceipt> {
  const attestation = await createSimulationAttestation(unsigned, secret)
  return { ...unsigned, attestation }
}

describe("@stax/services", () => {
  it("ServiceRegistry announces, replays on subscribe, finds by RDNS, and cleans up on unsubscribe", async () => {
    const events: Array<string> = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* ServiceRegistry
        const descriptor = {
          info: { uuid: "u-wallet-1", name: "Stax Wallet", icon: "data:image/svg+xml;base64,AA==", rdns: "sh.tevm.stax.wallet" },
          version: "1.0.0",
          capabilities: ["wallet:read", "wallet:sign"] as ReadonlyArray<Capability>,
        }
        const revoke = yield* reg.announce(descriptor, { kind: "wallet-port" })
        const unsub = yield* reg.subscribe((ev) => {
          events.push(`${ev._tag}:${ev._tag === "Announced" ? ev.service.descriptor.info.rdns : ev.rdns}`)
        })
        const found = yield* reg.findByRdns("sh.tevm.stax.wallet")
        expect(found?.descriptor.info.uuid).toBe("u-wallet-1")

        // After unsubscribe, future revocations must NOT invoke listener
        unsub()
        revoke()
        const afterRevoke = yield* reg.findByRdns("sh.tevm.stax.wallet")
        expect(afterRevoke).toBeUndefined()
      }).pipe(Effect.provide(ServiceRegistryMemory)),
    )
    expect(events).toEqual(["Announced:sh.tevm.stax.wallet"])
  })

  it("ServiceRegistry ignores stale disposers after UUID re-registration (Astra M8)", async () => {
    const events: Array<string> = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* ServiceRegistry
        const unsub = yield* reg.subscribe((ev) => {
          events.push(
            ev._tag === "Announced"
              ? `Announced:${(ev.service.provider as { ver: number }).ver}`
              : `Revoked:${ev.uuid}`,
          )
        })

        const desc = {
          info: { uuid: "u-shared", name: "Wallet", icon: "data:image/svg+xml;base64,AA==", rdns: "sh.tevm.stax.wallet" },
          version: "1.0.0",
          capabilities: ["wallet:read"] as ReadonlyArray<Capability>,
        }
        const revokeV1 = yield* reg.announce(desc, { ver: 1 })
        const revokeV2 = yield* reg.announce({ ...desc, version: "2.0.0" }, { ver: 2 })

        // Calling stale disposer from v1 MUST NOT delete v2 or emit a spurious Revoked event
        revokeV1()
        const active = yield* reg.findByRdns<{ ver: number }>("sh.tevm.stax.wallet")
        expect(active?.provider.ver).toBe(2)
        expect(events).toEqual(["Announced:1", "Announced:2"])

        // Only active disposer revokes v2
        revokeV2()
        expect(yield* reg.findByRdns("sh.tevm.stax.wallet")).toBeUndefined()
        expect(events).toEqual(["Announced:1", "Announced:2", "Revoked:u-shared"])
        unsub()
      }).pipe(Effect.provide(ServiceRegistryMemory)),
    )
  })

  it("property: capability intersection is strictly a subset of manifest ∩ userGrant", async () => {
    let seed = 0xdeadbeef
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    for (let i = 0; i < 128; i++) {
      const manifest = ALL_CAPABILITIES.filter(() => (next() & 1) === 1)
      const userGrant = ALL_CAPABILITIES.filter(() => (next() & 1) === 1)
      const granted = intersectCapabilities(manifest, userGrant)
      for (const c of granted) {
        expect(manifest.includes(c)).toBe(true)
        expect(userGrant.includes(c)).toBe(true)
      }
      for (const c of ALL_CAPABILITIES) {
        const exit = await Effect.runPromiseExit(requireCapability(granted, c))
        if (manifest.includes(c) && userGrant.includes(c)) {
          expect(Exit.isSuccess(exit)).toBe(true)
        } else {
          expect(Exit.isFailure(exit)).toBe(true)
        }
      }
    }
  })

  it("WalletService enforces SimulationReceipt + personOnly + sender match + attestation + safe ints and never exposes key material", async () => {
    const now = 1_765_000_000_000
    const expiresAt = now + 60_000
    const tx = {
      chainId: 8453,
      from: ALICE,
      to: BOB,
      data: "0x",
      valueWei: 1_000_000_000_000_000n,
      nonce: 1,
      gasLimit: 21_000n,
    }
    const txDigest = await computeTxDigest(tx)
    const canonicalEnvelope = normalizeTransactionEnvelope(tx, STATE_HASH_1, expiresAt)
    const envelopeDigest = await computeCanonicalEnvelopeDigest(canonicalEnvelope)
    const validReceipt = await makeAttestedReceipt({
      receiptId: "sim-001",
      txDigest,
      chainId: 8453,
      forkBlockNumber: 25_000_000n,
      gasUsed: 21_000n,
      succeeded: true,
      assetDeltas: [{ asset: "ETH", deltaWei: -tx.valueWei }],
      simulatedAtMs: now - 1000,
      expiresAtMs: expiresAt,
      expiresAt,
      verifierTag: "zevm-local-fork" as const,
      executionKind: "local_fork_lazy" as const,
      trustTier: "T1" as const,
      stateOverridden: false,
      blockHash: STATE_HASH_1,
      simulationBlockHash: STATE_HASH_1,
      envelopeDigest,
      canonicalEnvelopeDigest: envelopeDigest,
    })

    expect(await verifySimulationAttestation(validReceipt)).toBe(true)

    await Effect.runPromise(
      Effect.gen(function* () {
        const wallet = yield* WalletService
        // Missing simulation -> rejected
        const missing = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: undefined, trigger: "user", nowMs: now }),
        )
        expect(Exit.isFailure(missing)).toBe(true)

        // H4: Mismatched tx.from rejected with EnvelopeMismatchError BEFORE simulation verification
        const mismatchedFrom = yield* Effect.exit(
          wallet.signTransaction({
            tx: { ...tx, from: BOB },
            simulation: undefined,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(mismatchedFrom)).toBe(true)
        if (Exit.isFailure(mismatchedFrom)) {
          expect(Cause.squash(mismatchedFrom.cause)).toBeInstanceOf(EnvelopeMismatchError)
        }

        // Agent trigger -> personOnly rejected even with valid simulation
        const agent = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: validReceipt, trigger: "agent", nowMs: now }),
        )
        expect(Exit.isFailure(agent)).toBe(true)

        // Reverted simulation -> rejected
        const revertedReceipt = yield* Effect.promise(() =>
          makeAttestedReceipt({ ...validReceipt, succeeded: false }),
        )
        const reverted = yield* Effect.exit(
          wallet.signTransaction({
            tx,
            simulation: revertedReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(reverted)).toBe(true)

        // H3: estimator_only receipt unconditionally rejected even with valid attestation!
        const estimatorOnly = yield* Effect.promise(() =>
          makeAttestedReceipt({ ...validReceipt, executionKind: "estimator_only" as never }),
        )
        const estimatorExit = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: estimatorOnly, trigger: "user", nowMs: now }),
        )
        expect(Exit.isFailure(estimatorExit)).toBe(true)

        // H3: Forged attestation rejected!
        const forgedAttestation = yield* Effect.exit(
          wallet.signTransaction({
            tx,
            simulation: {
              ...validReceipt,
              attestation: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(forgedAttestation)).toBe(true)

        // H3: Missing/empty blockHash or zero blockHash rejected!
        const emptyBlockHash = yield* Effect.exit(
          wallet.signTransaction({
            tx,
            simulation: { ...validReceipt, blockHash: "" },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(emptyBlockHash)).toBe(true)

        // M7: NaN / Infinity rejected on chainId, nonce, expiresAt, nowMs!
        for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5]) {
          const badChain = yield* Effect.exit(
            wallet.signTransaction({
              tx: { ...tx, chainId: badNum },
              simulation: validReceipt,
              trigger: "user",
              nowMs: now,
            }),
          )
          expect(Exit.isFailure(badChain)).toBe(true)

          const badNonce = yield* Effect.exit(
            wallet.signTransaction({
              tx: { ...tx, nonce: badNum },
              simulation: validReceipt,
              trigger: "user",
              nowMs: now,
            }),
          )
          expect(Exit.isFailure(badNonce)).toBe(true)

          const badExp = yield* Effect.exit(
            wallet.signTransaction({
              tx: { ...tx, expiresAt: badNum },
              simulation: validReceipt,
              trigger: "user",
              nowMs: now,
            }),
          )
          expect(Exit.isFailure(badExp)).toBe(true)

          const badNow = yield* Effect.exit(
            wallet.signTransaction({
              tx,
              simulation: validReceipt,
              trigger: "user",
              nowMs: badNum,
            }),
          )
          expect(Exit.isFailure(badNow)).toBe(true)
        }

        // Expired simulation -> rejected
        const expired = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: validReceipt, trigger: "user", nowMs: now + 90_000 }),
        )
        expect(Exit.isFailure(expired)).toBe(true)

        // Valid simulation + user trigger -> signed
        const signed = yield* wallet.signTransaction({
          tx,
          simulation: validReceipt,
          trigger: "user",
          nowMs: now,
        })
        expect(signed.signer).toBe(ALICE)
        expect(signed.txDigest).toBe(txDigest)
        expect(signed.canonicalEnvelopeDigest).toBe(envelopeDigest)
        expect(signed.signature.startsWith("0x")).toBe(true)
      }).pipe(Effect.provide(WalletServiceMemory(ALICE))),
    )

    // M7: computeTxDigest & computeCanonicalEnvelopeDigest reject NaN/Infinity directly (no JSON null collision!)
    await expect(computeTxDigest({ ...tx, nonce: Number.NaN })).rejects.toThrow()
    await expect(computeTxDigest({ ...tx, chainId: Number.POSITIVE_INFINITY })).rejects.toThrow()
    await expect(
      computeCanonicalEnvelopeDigest({ ...canonicalEnvelope, expiresAt: Number.NaN }),
    ).rejects.toThrow()
    await expect(
      computeCanonicalEnvelopeDigest({ ...canonicalEnvelope, expiresAt: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow()

    // Explicit attestation secret mismatch rejected
    const customWallet = makeMemoryWalletService({
      account: ALICE,
      simulationAttestationSecret: "host-only-secret-xyz",
    })
    const wrongKeyExit = await Effect.runPromiseExit(
      customWallet.signTransaction({ tx, simulation: validReceipt, trigger: "user", nowMs: now }),
    )
    expect(Exit.isFailure(wrongKeyExit)).toBe(true)
  })

  it("WalletService canonical envelope binding rejects opaque raw signing, unknown txTypes, expired approvals, estimator_only/forged receipts, and ALL 256 single-field mutations", async () => {
    const now = 1_765_000_000_000
    const baseEnvelope: UnsignedTransactionEnvelope = {
      account: ALICE,
      chainId: 8453,
      txType: "eip1559",
      nonce: 7,
      to: BOB,
      value: 250_000_000_000_000_000n,
      calldata: "0xa9059cbb0000000000000000000000002222222222222222222222222222222222222222",
      gasLimit: 65_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 150_000_000n,
      simulationBlockHash: STATE_HASH_1,
      expiresAt: now + 30_000,
    }
    const baseDigest = await computeCanonicalEnvelopeDigest(baseEnvelope)
    const txDigest = await computeTxDigest(envelopeToTransactionRequest(baseEnvelope))
    const receipt = await makeAttestedReceipt({
      receiptId: "sim-env-001",
      txDigest,
      envelopeDigest: baseDigest,
      canonicalEnvelopeDigest: baseDigest,
      blockHash: STATE_HASH_1,
      simulationBlockHash: STATE_HASH_1,
      chainId: 8453,
      forkBlockNumber: 25_000_001n,
      gasUsed: 48_000n,
      succeeded: true,
      assetDeltas: [{ asset: "ETH", deltaWei: -baseEnvelope.value }],
      simulatedAtMs: now - 500,
      expiresAtMs: now + 60_000,
      expiresAt: now + 30_000,
      verifierTag: "zevm-local-fork" as const,
      executionKind: "local_fork_lazy" as const,
      trustTier: "T1" as const,
      stateOverridden: false,
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const wallet = yield* WalletService

        // 1. Opaque raw signing unconditionally refused
        const rawExit = yield* Effect.exit(wallet.opaqueRawSign(STATE_HASH_1))
        expect(Exit.isFailure(rawExit)).toBe(true)
        if (Exit.isFailure(rawExit)) {
          expect(Cause.squash(rawExit.cause)).toBeInstanceOf(OpaqueRawSignRefusedError)
        }

        // 2. Unknown txType rejected
        const badTypeExit = yield* Effect.exit(
          wallet.approveEnvelope({
            envelope: { ...baseEnvelope, txType: "legacy-opaque-0xff" },
            simulation: receipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(badTypeExit)).toBe(true)
        if (Exit.isFailure(badTypeExit)) {
          expect(Cause.squash(badTypeExit.cause)).toBeInstanceOf(UnsupportedTxTypeError)
        }

        // 2b. estimator_only and forged attestation rejected in approveEnvelope
        const estReceipt = yield* Effect.promise(() =>
          makeAttestedReceipt({ ...receipt, executionKind: "estimator_only" as never }),
        )
        const estApprove = yield* Effect.exit(
          wallet.approveEnvelope({
            envelope: baseEnvelope,
            simulation: estReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(estApprove)).toBe(true)

        const forgedApprove = yield* Effect.exit(
          wallet.approveEnvelope({
            envelope: baseEnvelope,
            simulation: { ...receipt, attestation: "0x" + "aa".repeat(32) },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(forgedApprove)).toBe(true)

        // 2c. NaN / Infinity expiresAt rejected in approveEnvelope
        const nanApprove = yield* Effect.exit(
          wallet.approveEnvelope({
            envelope: { ...baseEnvelope, expiresAt: Number.NaN },
            simulation: receipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(nanApprove)).toBe(true)

        // 3. Approve canonical envelope
        const approval = yield* wallet.approveEnvelope({
          envelope: baseEnvelope,
          simulation: receipt,
          trigger: "user",
          nowMs: now,
        })
        expect(approval.canonicalEnvelopeDigest).toBe(baseDigest)

        // 3b. signApprovedEnvelope rejects forged or estimator_only override simulation
        const badSignSim = yield* Effect.exit(
          wallet.signApprovedEnvelope({
            envelope: baseEnvelope,
            approval,
            simulation: estReceipt,
            trigger: "user",
            nowMs: now + 100,
          }),
        )
        expect(Exit.isFailure(badSignSim)).toBe(true)

        // 4. Exact unmodified broadcast envelope signs cleanly
        const okSigned = yield* wallet.signApprovedEnvelope({
          envelope: baseEnvelope,
          approval,
          trigger: "user",
          nowMs: now + 1_000,
        })
        expect(okSigned.canonicalEnvelopeDigest).toBe(baseDigest)
        expect(okSigned.approvalId).toBe(approval.approvalId)

        // 5. Expired approval rejected
        const expiredExit = yield* Effect.exit(
          wallet.signApprovedEnvelope({
            envelope: baseEnvelope,
            approval,
            trigger: "user",
            nowMs: baseEnvelope.expiresAt + 1,
          }),
        )
        expect(Exit.isFailure(expiredExit)).toBe(true)
        if (Exit.isFailure(expiredExit)) {
          expect(Cause.squash(expiredExit.cause)).toBeInstanceOf(ApprovalExpiredError)
        }

        // 6. 256-iteration single-field mutation fuzz campaign across ALL 12 envelope fields
        let seed = 0x9e3779b9
        const next = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          return seed
        }
        const altTxTypes = ["eip2930", "eip4844", "eip7702"] as const

        for (let i = 0; i < 256; i++) {
          const fieldIdx = i % 12
          const delta = (next() % 1000) + 1
          let mutated: UnsignedTransactionEnvelope = { ...baseEnvelope }
          switch (fieldIdx) {
            case 0:
              mutated = { ...baseEnvelope, account: BOB }
              break
            case 1:
              mutated = { ...baseEnvelope, chainId: baseEnvelope.chainId + delta }
              break
            case 2:
              mutated = { ...baseEnvelope, txType: altTxTypes[delta % altTxTypes.length]! }
              break
            case 3:
              mutated = { ...baseEnvelope, nonce: baseEnvelope.nonce + delta }
              break
            case 4:
              mutated = {
                ...baseEnvelope,
                to: `0x${delta.toString(16).padStart(40, "3")}`,
              }
              break
            case 5:
              mutated = { ...baseEnvelope, value: baseEnvelope.value + BigInt(delta) }
              break
            case 6:
              mutated = {
                ...baseEnvelope,
                calldata: `${baseEnvelope.calldata}${delta.toString(16).padStart(4, "0")}`,
              }
              break
            case 7:
              mutated = { ...baseEnvelope, gasLimit: baseEnvelope.gasLimit + BigInt(delta) }
              break
            case 8:
              mutated = { ...baseEnvelope, maxFeePerGas: baseEnvelope.maxFeePerGas + BigInt(delta) }
              break
            case 9:
              mutated = {
                ...baseEnvelope,
                maxPriorityFeePerGas: baseEnvelope.maxPriorityFeePerGas + BigInt(delta),
              }
              break
            case 10:
              mutated = {
                ...baseEnvelope,
                simulationBlockHash: `0x${delta.toString(16).padStart(64, "c")}`,
              }
              break
            case 11:
              mutated = { ...baseEnvelope, expiresAt: baseEnvelope.expiresAt + delta }
              break
          }

          const exit = yield* Effect.exit(
            wallet.signApprovedEnvelope({
              envelope: mutated,
              approval,
              trigger: "user",
              nowMs: now + 500,
            }),
          )
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            expect(Cause.squash(exit.cause)).toBeInstanceOf(EnvelopeMismatchError)
          }
        }
      }).pipe(Effect.provide(WalletServiceMemory(ALICE))),
    )
  })

  it("VfsService supports Copy-on-Write overlays and snapshot/revert isolation", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const vfs = yield* VfsService
        yield* vfs.writeFile("/app/index.html", new TextEncoder().encode("<h1>v1</h1>"))
        const snap = yield* vfs.snapshot()
        const fork = yield* vfs.forkOverlay()
        yield* fork.writeFile("/app/index.html", new TextEncoder().encode("<h1>forked</h1>"))
        yield* fork.writeFile("/app/extra.js", new TextEncoder().encode("console.log(1)"))

        // Base remains untouched by forked CoW overlay
        const baseContent = new TextDecoder().decode(yield* vfs.readFile("/app/index.html"))
        expect(baseContent).toBe("<h1>v1</h1>")
        expect(yield* vfs.list("/app")).toEqual(["/app/index.html"])
        expect(yield* fork.list("/app")).toEqual(["/app/extra.js", "/app/index.html"])

        // Snapshot revert restores previous overlay state
        yield* vfs.writeFile("/app/index.html", new TextEncoder().encode("<h1>v2</h1>"))
        yield* vfs.revert(snap)
        expect(new TextDecoder().decode(yield* vfs.readFile("/app/index.html"))).toBe("<h1>v1</h1>")
      }).pipe(Effect.provide(VfsServiceMemory)),
    )
  })

  it("SyncService enforces (cursor, generation) fencing tokens and serializes concurrent async appends (Astra M7)", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sync = yield* SyncService
        const s1 = yield* sync.append({ cursor: 1, generation: 1, actor: ALICE, payload: { a: 1 }, timestampMs: 100 })
        expect(s1.projection).toEqual({ a: 1 })

        // Out-of-order cursor rejected
        const badCursor = yield* Effect.exit(
          sync.append({ cursor: 3, generation: 1, actor: ALICE, payload: { b: 2 }, timestampMs: 101 }),
        )
        expect(Exit.isFailure(badCursor)).toBe(true)

        // Generation advance fences stale generation writes
        const gen2 = yield* sync.advanceGeneration()
        expect(gen2).toBe(2)
        const stale = yield* Effect.exit(
          sync.append({ cursor: 2, generation: 1, actor: BOB, payload: { stale: true }, timestampMs: 102 }),
        )
        expect(Exit.isFailure(stale)).toBe(true)

        const s2 = yield* sync.append({ cursor: 2, generation: 2, actor: ALICE, payload: { b: 2 }, timestampMs: 103 })
        expect(s2.projection).toEqual({ a: 1, b: 2 })
      }).pipe(Effect.provide(SyncServiceMemory)),
    )

    // Astra M7: concurrent async appends with delayed transport MUST serialize via semaphore
    const published: Array<number> = []
    const asyncSync = makeInMemorySyncService({
      publish: (ev) =>
        Effect.promise(async () => {
          // Reverse delay so cursor 1 takes longer than cursor 2; without semaphore, cursor 1 would clobber cursor 2!
          const delayMs = ev.cursor === 1 ? 25 : 5
          await new Promise((r) => setTimeout(r, delayMs))
          published.push(ev.cursor)
        }),
      pullSince: () => Effect.succeed([]),
    })

    // 1. Two racing appends for the SAME cursor: first wins, second fails with SyncFencingError (zero lost events!)
    const [raceA, raceB] = await Effect.runPromise(
      Effect.all(
        [
          Effect.exit(
            asyncSync.append({ cursor: 1, generation: 1, actor: ALICE, payload: { winner: "A" }, timestampMs: 1 }),
          ),
          Effect.exit(
            asyncSync.append({ cursor: 1, generation: 1, actor: BOB, payload: { winner: "B" }, timestampMs: 2 }),
          ),
        ],
        { concurrency: "unbounded" },
      ),
    )
    expect(Exit.isSuccess(raceA)).toBe(true)
    expect(Exit.isFailure(raceB)).toBe(true)
    if (Exit.isFailure(raceB)) {
      expect(Cause.squash(raceB.cause)).toBeInstanceOf(SyncFencingError)
    }

    // 2. Concurrent append(cursor 2) + advanceGeneration() never loses generation bump
    const [appendRes, bumpedGen] = await Effect.runPromise(
      Effect.all(
        [
          asyncSync.append({ cursor: 2, generation: 1, actor: ALICE, payload: { k2: true }, timestampMs: 3 }),
          asyncSync.advanceGeneration(),
        ],
        { concurrency: "unbounded" },
      ),
    )
    expect(appendRes.cursor).toBe(2)
    expect(bumpedGen).toBe(2)

    const finalState = await Effect.runPromise(asyncSync.state())
    expect(finalState.cursor).toBe(2)
    expect(finalState.generation).toBe(2)
    expect(finalState.events).toHaveLength(2)
    expect(finalState.projection).toEqual({ winner: "A", k2: true })
    expect(published).toEqual([1, 2])
  })

  it("JournalStore verifies EIP-712 hash-chain integrity and SettlementAdapter handles v1 + v1.1 modes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* JournalStore
        const head0 = yield* store.head()
        expect(head0).toBe(OPENING_HASH)

        const r0 = yield* store.append({
          openingHash: OPENING_HASH,
          seq: 0,
          prevHead: head0,
          actor: ALICE,
          payload: { move: "open", amount: "100" },
          stateHash: STATE_HASH_1,
          signature: "0xdeadbeef01",
        })

        // Broken prevHead must fail
        const broken = yield* Effect.exit(
          store.append({
            openingHash: OPENING_HASH,
            seq: 1,
            prevHead: OPENING_HASH,
            actor: BOB,
            payload: { move: "fork-attempt" },
            stateHash: STATE_HASH_2,
            signature: "0xdeadbeef02",
          }),
        )
        expect(Exit.isFailure(broken)).toBe(true)

        const r1 = yield* store.append({
          openingHash: OPENING_HASH,
          seq: 1,
          prevHead: r0.headHash,
          actor: BOB,
          payload: { move: "close" },
          stateHash: STATE_HASH_2,
          signature: "0xdeadbeef02",
        })
        expect(yield* store.verifyChain()).toBe(true)

        const adapter = yield* SettlementAdapter
        const direct = yield* adapter.settle({
          _tag: "DirectTx",
          chainId: 8453,
          to: BOB,
          calldata: "0x1234",
          valueWei: 0n,
        })
        const escrow = yield* adapter.settle({
          _tag: "ChannelEscrow",
          chainId: 8453,
          escrowContract: BOB,
          openingHash: OPENING_HASH,
          finalHead: r1.headHash,
          finalSeq: 1,
          cosignatures: ["0xdeadbeef01", "0xdeadbeef02"],
        })
        const zk = yield* adapter.settle({
          _tag: "ChannelZk",
          chainId: 8453,
          verifierContract: BOB,
          openingHash: OPENING_HASH,
          finalHead: r1.headHash,
          proofBytes: "0xabcd",
          publicInputsHash: STATE_HASH_2,
        })
        expect([direct.mode, escrow.mode, zk.mode]).toEqual(["DirectTx", "ChannelEscrow", "ChannelZk"])
      }).pipe(
        Effect.provide(JournalStoreMemory(OPENING_HASH)),
        Effect.provide(SettlementAdapterReference),
      ),
    )
  })

  it("Token registry and ExplorerService resolve popular verified token lists and flag unverified tokens", async () => {
    const baseUsdc = resolveIndexedToken("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 8453)
    expect(baseUsdc.verified).toBe(true)
    expect(baseUsdc.symbol).toBe("USDC")
    expect(baseUsdc.decimals).toBe(6)
    expect(baseUsdc.tokenLists.length).toBeGreaterThanOrEqual(2)
    expect(baseUsdc.riskFlags).toEqual([])

    const unknownToken = resolveIndexedToken("0xdead00000000000000000000000000000000beef", 8453)
    expect(unknownToken.verified).toBe(false)
    expect(unknownToken.tokenLists).toEqual([])
    expect(unknownToken.riskFlags).toContain("unverified_token")

    const router = resolveIndexedContract("0x2626664c2603336E57B271c5C0b26F421741e481", 8453)
    expect(router).not.toBeNull()
    expect(router?.verified).toBe(true)
    expect(router?.protocol).toBe("Uniswap V3")

    expect(formatTokenUnits(1_500_000n, 6, 4)).toBe("1.5")

    await Effect.runPromise(
      Effect.gen(function* () {
        const explorer = yield* ExplorerService
        const token = yield* explorer.resolveToken("0x4200000000000000000000000000000000000006", 8453)
        expect(token.symbol).toBe("WETH")
        expect(token.verified).toBe(true)
        const contract = yield* explorer.resolveContract("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 8453)
        expect(contract).not.toBeNull()
        expect(contract?.verified).toBe(true)
      }).pipe(Effect.provide(ExplorerServiceMemory)),
    )
  })
})

describe("@stax/services ExplorerService.getBlock tiers", () => {
  it("reads L1, L2 and L4 in order, promotes hits to L1, and fails typed for an unknown block", async () => {
    const explorer = makeMemoryExplorerService()
    const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
    await Effect.runPromise(explorer.seedBlock({ number: 10n, hash: hash(10), timestamp: 100, txCount: 1 }))
    await Effect.runPromise(
      explorer.seedBlock({ number: 11n, hash: hash(11), timestamp: 101, txCount: 2 }, "l2_local_fork"),
    )
    await Effect.runPromise(
      explorer.seedBlock({ number: 12n, hash: hash(12), timestamp: 102, txCount: 3 }, "l1_memory_lru"),
    )

    // First read reports the tier that held the block.
    expect((await Effect.runPromise(explorer.getBlock(10n))).source).toBe("l4_upstream_rpc")
    expect((await Effect.runPromise(explorer.getBlock(11n))).source).toBe("l2_local_fork")
    expect((await Effect.runPromise(explorer.getBlock(12n))).source).toBe("l1_memory_lru")

    // The hit was promoted, so the second read comes from L1 with the same content.
    const again = await Effect.runPromise(explorer.getBlock(10n))
    expect(again.source).toBe("l1_memory_lru")
    expect(again.hash).toBe(hash(10))
    expect(again.txCount).toBe(1)

    // A block no tier holds is a typed failure, never a fabricated summary.
    const missing = await Effect.runPromiseExit(explorer.getBlock(999n))
    expect(Exit.isFailure(missing)).toBe(true)
    if (Exit.isFailure(missing)) {
      const err = Cause.squash(missing.cause)
      expect(err).toBeInstanceOf(NodeReadError)
      expect((err as NodeReadError).method).toBe("explorer_getBlock")
    }
  })
})

describe("@stax/services ExplorerService re-seeding", () => {
  const block = { number: 10n, hash: STATE_HASH_1, timestamp: 100, txCount: 1 }

  for (const tier of ["l2_local_fork", "l4_upstream_rpc"] as const) {
    it(`serves the replacement after a promoted block is re-seeded in ${tier}`, async () => {
      const explorer = makeMemoryExplorerService()
      await Effect.runPromise(explorer.seedBlock(block, tier))
      await Effect.runPromise(explorer.getBlock(10n))
      await Effect.runPromise(explorer.seedBlock({ ...block, hash: STATE_HASH_2 }, tier))
      expect(await Effect.runPromise(explorer.getBlock(10n))).toMatchObject({ hash: STATE_HASH_2, source: tier })
    })
  }

  it("keeps a block seeded directly into L1 when a lower tier is re-seeded", async () => {
    const explorer = makeMemoryExplorerService()
    await Effect.runPromise(explorer.seedBlock(block))
    await Effect.runPromise(explorer.getBlock(10n))
    await Effect.runPromise(explorer.seedBlock({ ...block, hash: STATE_HASH_2 }, "l1_memory_lru"))
    await Effect.runPromise(explorer.seedBlock(block))
    expect((await Effect.runPromise(explorer.getBlock(10n))).hash).toBe(STATE_HASH_2)
  })
})

describe("@stax/services ServiceRegistry listener isolation", () => {
  const descriptor = (uuid: string) => ({
    info: { uuid, name: "Wallet", icon: "data:image/svg+xml;base64,AA==", rdns: `sh.tevm.${uuid}` },
    version: "1.0.0",
    capabilities: ["wallet:read"] as ReadonlyArray<Capability>,
  })

  it("announces and revokes past a throwing listener", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {})
    try {
      const registry = makeInMemoryServiceRegistry()
      const events: Array<string> = []
      await Effect.runPromise(
        registry.subscribe(() => {
          throw new Error("listener failed")
        }),
      )
      await Effect.runPromise(registry.subscribe((event) => events.push(event._tag)))
      const revoke = await Effect.runPromise(registry.announce(descriptor("a"), {}))
      expect(events).toEqual(["Announced"])
      revoke()
      expect(events).toEqual(["Announced", "Revoked"])
      expect(await Effect.runPromise(registry.list())).toEqual([])
      expect(errorLog).toHaveBeenCalledTimes(2)
    } finally {
      errorLog.mockRestore()
    }
  })

  it("returns an unsubscribe handle when a listener throws during replay", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {})
    try {
      const registry = makeInMemoryServiceRegistry()
      await Effect.runPromise(registry.announce(descriptor("a"), {}))
      let calls = 0
      const unsubscribe = await Effect.runPromise(
        registry.subscribe(() => {
          calls += 1
          throw new Error("listener failed")
        }),
      )
      const events: Array<string> = []
      await Effect.runPromise(registry.subscribe((event) => events.push(event._tag)))
      unsubscribe()
      await Effect.runPromise(registry.announce(descriptor("b"), {}))
      expect(calls).toBe(1)
      expect(events).toEqual(["Announced", "Announced"])
    } finally {
      errorLog.mockRestore()
    }
  })
})

describe("@stax/services JournalStore append failures", () => {
  const entry = {
    openingHash: OPENING_HASH,
    seq: 0,
    prevHead: OPENING_HASH,
    actor: ALICE,
    payload: { move: "open" },
    stateHash: STATE_HASH_1,
    signature: "0xdeadbeef01",
  }

  it("reads the journal head when a reusable effect runs", async () => {
    const store = makeInMemoryJournalStore(OPENING_HASH)
    const read = store.head()
    expect(await Effect.runPromise(read)).toBe(OPENING_HASH)
    const record = await Effect.runPromise(store.append(entry))
    expect(await Effect.runPromise(read)).toBe(record.headHash)
  })

  it("accepts exactly one of two concurrent appends for the same seq", async () => {
    const store = makeInMemoryJournalStore(OPENING_HASH)
    const exits = await Effect.runPromise(
      Effect.all(
        [Effect.exit(store.append(entry)), Effect.exit(store.append({ ...entry, actor: BOB }))],
        { concurrency: "unbounded" },
      ),
    )
    const failures = exits.flatMap((exit) => (Exit.isFailure(exit) ? [Cause.squash(exit.cause)] : []))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toBeInstanceOf(JournalIntegrityError)
    expect(await Effect.runPromise(store.entries())).toHaveLength(1)
    expect(await Effect.runPromise(store.verifyChain())).toBe(true)
  })

  it("reports a BigInt payload as a JournalIntegrityError and leaves the chain usable", async () => {
    const store = makeInMemoryJournalStore(OPENING_HASH)
    const exit = await Effect.runPromiseExit(store.append({ ...entry, payload: { amount: 100n } }))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(JournalIntegrityError)
    expect(await Effect.runPromise(store.head())).toBe(OPENING_HASH)
    await Effect.runPromise(store.append(entry))
    expect(await Effect.runPromise(store.verifyChain())).toBe(true)
  })
})

describe("@stax/services simulation trust tiers and signing scope", () => {
  const receipt = (
    executionKind: unknown,
    trustTier: unknown,
    stateOverridden: unknown,
  ) => ({ executionKind, trustTier, stateOverridden })

  it("assigns exactly one trust tier to each execution kind, and T0 to any override", () => {
    expect(trustTierFor("local_evm", false)).toBe("T0")
    expect(trustTierFor("local_fork_lazy", false)).toBe("T1")
    expect(trustTierFor("witness_reexecution", false)).toBe("T1")
    expect(trustTierFor("proven", false)).toBe("T2")
    for (const kind of SIMULATION_EXECUTION_KINDS) expect(trustTierFor(kind, true)).toBe("T0")
  })

  it("canonical scope admits only unmodified canonical state", () => {
    expect(signingRefusalReason(receipt("local_fork_lazy", "T1", false), "canonical")).toBeUndefined()
    expect(signingRefusalReason(receipt("witness_reexecution", "T1", false), "canonical")).toBeUndefined()
    expect(signingRefusalReason(receipt("proven", "T2", false), "canonical")).toBeUndefined()
    expect(signingRefusalReason(receipt("local_evm", "T0", false), "canonical")).toContain("local development chain")
    for (const kind of SIMULATION_EXECUTION_KINDS) {
      expect(signingRefusalReason(receipt(kind, "T0", true), "canonical")).toContain("state overrides")
      expect(signingRefusalReason(receipt(kind, "T0", true), "local_dev")).toContain("state overrides")
    }
  })

  it("local_dev scope admits only local development receipts", () => {
    expect(signingRefusalReason(receipt("local_evm", "T0", false), "local_dev")).toBeUndefined()
    expect(signingRefusalReason(receipt("local_fork_lazy", "T1", false), "local_dev")).toContain("only local_evm")
    expect(signingRefusalReason(receipt("proven", "T2", false), "local_dev")).toContain("only local_evm")
  })

  it("refuses unknown kinds, a tier that contradicts the kind, and a missing override flag", () => {
    for (const scope of ["canonical", "local_dev"] as const) {
      expect(signingRefusalReason(receipt("fork_execution", "T1", false), scope)).toContain("not real EVM execution")
      expect(signingRefusalReason(receipt("estimator_only", "T0", false), scope)).toContain("not real EVM execution")
      expect(signingRefusalReason(receipt(undefined, "T1", false), scope)).toContain("not real EVM execution")
      expect(signingRefusalReason(receipt("local_fork_lazy", "T2", false), scope)).toContain("does not match")
      expect(signingRefusalReason(receipt("local_evm", "T1", false), scope)).toContain("does not match")
      expect(signingRefusalReason(receipt("local_fork_lazy", "T1", true), scope)).toContain("does not match")
      expect(signingRefusalReason(receipt("local_fork_lazy", "T1", undefined), scope)).toContain("does not state")
    }
  })
})

describe("checkSimulationAttestation", () => {
  const now = 1_765_000_000_000
  const SECRET = "attestation-check-secret"
  const tx = { chainId: 8453, from: ALICE, to: BOB, data: "0x", valueWei: 0n, nonce: 0, gasLimit: 21_000n }

  async function goodReceipt(): Promise<SimulationReceipt> {
    const envelopeDigest = await computeCanonicalEnvelopeDigest(normalizeTransactionEnvelope(tx, STATE_HASH_1, now + 60_000))
    return makeAttestedReceipt(
      {
        receiptId: "sim-check",
        txDigest: await computeTxDigest(tx),
        chainId: 8453,
        forkBlockNumber: 1n,
        gasUsed: 21_000n,
        succeeded: true,
        assetDeltas: [],
        simulatedAtMs: now,
        expiresAtMs: now + 60_000,
        expiresAt: now + 60_000,
        verifierTag: "zevm-local-fork",
        executionKind: "witness_reexecution",
        trustTier: "T1",
        stateOverridden: false,
        blockHash: STATE_HASH_1,
        simulationBlockHash: STATE_HASH_1,
        envelopeDigest,
        canonicalEnvelopeDigest: envelopeDigest,
      },
      SECRET,
    )
  }

  it("returns a typed verdict with the reason a receipt fails, instead of swallowing it", async () => {
    const receipt = await goodReceipt()
    expect(await checkSimulationAttestation(receipt, SECRET)).toEqual({ valid: true })
    expect(await verifySimulationAttestation(receipt, SECRET)).toBe(true)

    const cases: ReadonlyArray<[SimulationReceipt, string]> = [
      [{ ...receipt, attestation: "0x1234" }, "attestation is not"],
      [{ ...receipt, chainId: Number.NaN }, "chainId"],
      [{ ...receipt, expiresAtMs: 1.5 }, "expiresAtMs"],
      [{ ...receipt, forkBlockNumber: undefined as unknown as bigint }, "forkBlockNumber"],
      [{ ...receipt, gasUsed: -1n }, "gasUsed"],
      [{ ...receipt, blockHash: `0x${"00".repeat(32)}` }, "blockHash"],
      [{ ...receipt, txDigest: "0x12" }, "txDigest"],
      [{ ...receipt, assetDeltas: [{ asset: "ETH", deltaWei: 1 as unknown as bigint }] }, "assetDeltas"],
      [{ ...receipt, gasUsed: receipt.gasUsed + 1n }, "does not match"],
    ]
    for (const [bad, needle] of cases) {
      const verdict = await checkSimulationAttestation(bad, SECRET)
      expect(verdict.valid).toBe(false)
      if (verdict.valid) continue
      expect(verdict.reason).toContain(needle)
      expect(await verifySimulationAttestation(bad, SECRET)).toBe(false)
    }
  })

  it("puts the attestation failure reason into the wallet's SimulationRequiredError", async () => {
    const receipt = await goodReceipt()
    const wallet = makeMemoryWalletService({ account: ALICE, simulationAttestationSecret: SECRET })
    const exit = await Effect.runPromise(
      Effect.exit(
        wallet.signTransaction({ tx, simulation: { ...receipt, receiptId: "renamed" }, trigger: "user", nowMs: now }),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    expect(String((error as { reason?: string }).reason)).toContain("HMAC-SHA256 attestation verification failed")
    expect(String((error as { reason?: string }).reason)).toContain("does not match")
  })
})
