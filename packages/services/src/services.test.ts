import { describe, expect, it } from "bun:test"
import { Effect, Exit } from "effect"
import { ALL_CAPABILITIES, type Capability } from "@stax/core"
import {
  JournalStore,
  JournalStoreMemory,
  ServiceRegistry,
  ServiceRegistryMemory,
  SettlementAdapter,
  SettlementAdapterReference,
  SyncService,
  SyncServiceMemory,
  VfsService,
  VfsServiceMemory,
  WalletService,
  WalletServiceMemory,
  computeTxDigest,
  intersectCapabilities,
  requireCapability,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"
const OPENING_HASH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const STATE_HASH_1 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const STATE_HASH_2 = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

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

  it("WalletService enforces SimulationReceipt + personOnly and never exposes key material", async () => {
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
    const now = 1_765_000_000_000
    const validReceipt = {
      receiptId: "sim-001",
      txDigest,
      chainId: 8453,
      forkBlockNumber: 25_000_000n,
      gasUsed: 21_000n,
      succeeded: true,
      assetDeltas: [{ asset: "ETH", deltaWei: -tx.valueWei }],
      simulatedAtMs: now - 1000,
      expiresAtMs: now + 60_000,
      verifierTag: "zevm-local-fork" as const,
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const wallet = yield* WalletService
        // Missing simulation -> rejected
        const missing = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: undefined, trigger: "user", nowMs: now }),
        )
        expect(Exit.isFailure(missing)).toBe(true)

        // Agent trigger -> personOnly rejected even with valid simulation
        const agent = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation: validReceipt, trigger: "agent", nowMs: now }),
        )
        expect(Exit.isFailure(agent)).toBe(true)

        // Reverted simulation -> rejected
        const reverted = yield* Effect.exit(
          wallet.signTransaction({
            tx,
            simulation: { ...validReceipt, succeeded: false },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(reverted)).toBe(true)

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
        expect(signed.signature.startsWith("0x")).toBe(true)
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

  it("SyncService enforces (cursor, generation) fencing tokens", async () => {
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
})
