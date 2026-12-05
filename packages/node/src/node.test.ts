import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { NodeReadError } from "@stax/core"
import {
  EnvelopeMismatchError,
  WalletService,
  WalletServiceMemory,
  verifySimulationAttestation,
} from "@stax/services"
import {
  EpochStateCache,
  StaxNode,
  StaxNodeLayer,
  TevmBaseCommonLayer,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"
const FINALIZED_CONTRACT = "0x3333333333333333333333333333333333333333"
const FORK_CONTRACT = "0x4444444444444444444444444444444444444444"
const REVERT_CONTRACT = "0x5555555555555555555555555555555555555555"

describe("@stax/node unified Tevm + Voltaire node layer", () => {
  it("exports canonical @tevm/effect BaseCommon layer", () => {
    expect(TevmBaseCommonLayer).toBeDefined()
  })

  it("property: fork mode NEVER leaks mutable accounts or post-fork blocks to upstream_rpc", () => {
    const forkBlock = 25_000_000n
    for (const inImm of [false, true]) {
      for (const inEp of [false, true]) {
        const mutTarget = routeNodeRead(
          { kind: "mutable_account", address: ALICE },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(mutTarget).not.toBe("upstream_rpc")
        expect(mutTarget).not.toBe("minimal_indexer")
        expect(mutTarget).toBe(inEp ? "lru_cache" : "fork_engine")

        const aboveFork = routeNodeRead(
          { kind: "block_by_number", blockNumber: forkBlock + 5n },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(aboveFork).not.toBe("upstream_rpc")
        expect(aboveFork).toBe(inEp ? "lru_cache" : "fork_engine")

        const atOrBelowFork = routeNodeRead(
          { kind: "block_by_number", blockNumber: forkBlock },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(atOrBelowFork).toBe(inImm ? "lru_cache" : "upstream_rpc")
      }
    }

    const histReq: NodeReadRequest = { kind: "address_history", address: ALICE }
    expect(
      routeNodeRead(histReq, { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 0, inImmutableCache: true, inEpochCache: true }),
    ).toBe("minimal_indexer")
  })

  it("preserves immutable finalized bytecode keyed by (chainId, blockNumber, address) while clearing fork-local deployBytecode on advanceEpoch / resetFork (Astra M11)", async () => {
    // Persistent immutable cache keys are namespaced by `${chainId}:${blockNumber}:${address}`
    const kBase = formatImmutableCacheKey(8453, 25_000_000n, FINALIZED_CONTRACT)
    const kMainnet = formatImmutableCacheKey(1, 25_000_000n, FINALIZED_CONTRACT)
    const kOtherBlock = formatImmutableCacheKey(8453, 25_000_001n, FINALIZED_CONTRACT)
    expect(kBase).toBe(`8453:25000000:${FINALIZED_CONTRACT.toLowerCase()}`)
    expect(kBase).not.toBe(kMainnet)
    expect(kBase).not.toBe(kOtherBlock)

    const rawCache = new EpochStateCache()
    rawCache.setImmutable(kBase, "0x6080604052")
    rawCache.setImmutable(kMainnet, "0x60016002")
    expect(rawCache.getImmutable(kBase)).toBe("0x6080604052")
    expect(rawCache.getImmutable(kMainnet)).toBe("0x60016002")

    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        // Deploy fork-local contract -> lives ONLY in fork-scoped mutable state, NEVER immutable cache
        yield* node.deployBytecode(FORK_CONTRACT, "0x60006000")
        const forkRead1 = yield* node.getBytecode(FORK_CONTRACT)
        expect(forkRead1.bytecode).toBe("0x60006000")
        expect(forkRead1.target).toBe("fork_engine")

        // First read of account populates epoch cache
        const a1 = yield* node.getAccount(ALICE)
        expect(a1.target).toBe("fork_engine")
        const a2 = yield* node.getAccount(ALICE)
        expect(a2.target).toBe("lru_cache")

        // Advance epoch (via setBalance or advanceEpoch) -> mutable cache AND fork-local deployBytecode clear,
        // while pre-fork finalized bytecode persists in immutable lru_cache!
        yield* node.setBalance(ALICE, 5_000_000_000_000_000_000n)
        const a3 = yield* node.getAccount(ALICE)
        expect(a3.target).toBe("fork_engine")
        expect(a3.balanceWei).toBe(5_000_000_000_000_000_000n)

        const forkAfterEpoch = yield* node.getBytecode(FORK_CONTRACT)
        expect(forkAfterEpoch.bytecode).toBe("0x")
        expect(forkAfterEpoch.target).toBe("fork_engine")

        const finalizedCode = yield* node.getBytecode(FINALIZED_CONTRACT)
        expect(finalizedCode.bytecode).toBe("0x6080604052")
        expect(finalizedCode.target).toBe("lru_cache")

        // Also verify explicit advanceEpoch() and resetFork() clear fork-local bytecode
        yield* node.deployBytecode(FORK_CONTRACT, "0x6001")
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x6001")
        yield* node.advanceEpoch()
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x")

        yield* node.deployBytecode(FORK_CONTRACT, "0x6002")
        yield* node.resetFork()
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x")
        expect((yield* node.getBytecode(FINALIZED_CONTRACT)).bytecode).toBe("0x6080604052")
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            forkBlockNumber: 25_000_000n,
            initialAccounts: {
              [ALICE]: { balanceWei: 1_000_000_000_000_000_000n, nonce: 0 },
              [FINALIZED_CONTRACT]: { balanceWei: 0n, bytecode: "0x6080604052" },
            },
          }),
        ),
      ),
    )
  })

  it("integrates simulateTransaction / simulateBeforeSign with WalletService end-to-end, detects always-reverting bytecode, emits HMAC attestation, and blocks tampered/invalid inputs (Astra H3, H4 + Fable H5, M7)", async () => {
    const now = 1_765_000_000_000
    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        const wallet = yield* WalletService

        const validTx = {
          chainId: 8453,
          from: ALICE,
          to: BOB,
          data: "0x",
          valueWei: 500_000_000_000_000_000n,
          nonce: 0,
          gasLimit: 21_000n,
        }
        const okReceipt = yield* node.simulateTransaction(validTx, now)
        expect(okReceipt.succeeded).toBe(true)
        expect(okReceipt.executionKind).toBe("fork_execution")
        expect(okReceipt.blockHash).toMatch(/^0x[0-9a-f]{64}$/)
        expect(okReceipt.envelopeDigest).toMatch(/^0x[0-9a-f]{64}$/)
        expect(okReceipt.expiresAt).toBe(now + 60_000)
        expect(yield* Effect.promise(() => verifySimulationAttestation(okReceipt))).toBe(true)

        const signed = yield* wallet.signTransaction({
          tx: validTx,
          simulation: okReceipt,
          trigger: "user",
          nowMs: now,
        })
        expect(signed.receiptId).toBe(okReceipt.receiptId)
        expect(signed.canonicalEnvelopeDigest).toBe(okReceipt.envelopeDigest)

        // Mismatched tx.from rejected with EnvelopeMismatchError
        const wrongFromExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: { ...validTx, from: BOB },
            simulation: okReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(wrongFromExit)).toBe(true)
        if (Exit.isFailure(wrongFromExit)) {
          expect(Cause.squash(wrongFromExit.cause)).toBeInstanceOf(EnvelopeMismatchError)
        }

        // Overdraft tx fails simulation -> WalletService MUST refuse to sign
        const overdraftTx = { ...validTx, valueWei: 99_000_000_000_000_000_000n }
        const failReceipt = yield* node.simulateBeforeSign(overdraftTx, now)
        expect(failReceipt.succeeded).toBe(false)
        const signExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: overdraftTx,
            simulation: failReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(signExit)).toBe(true)

        // Tampering failed receipt (`succeeded: false -> true`) invalidates HMAC attestation -> refused!
        const tamperedExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: overdraftTx,
            simulation: { ...failReceipt, succeeded: true },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(tamperedExit)).toBe(true)

        // Wrong chainId fails simulation -> succeeded: false
        const wrongChainReceipt = yield* node.simulateTransaction({ ...validTx, chainId: 1 }, now)
        expect(wrongChainReceipt.succeeded).toBe(false)

        // Always-reverting bytecode (0xfd, 0xfe, 0x60006000fd) returns succeeded: false!
        for (const revertCode of ["0xfd", "0xfe", "0x60006000fd"]) {
          yield* node.deployBytecode(REVERT_CONTRACT, revertCode)
          const revertTx = { ...validTx, to: REVERT_CONTRACT, data: "0x12345678", gasLimit: 100_000n }
          const revReceipt = yield* node.simulateTransaction(revertTx, now)
          expect(revReceipt.succeeded).toBe(false)
          const revSign = yield* Effect.exit(
            wallet.signTransaction({
              tx: revertTx,
              simulation: revReceipt,
              trigger: "user",
              nowMs: now,
            }),
          )
          expect(Exit.isFailure(revSign)).toBe(true)
        }

        // NaN / Infinity numeric fields rejected by simulateTransaction with NodeReadError
        for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY]) {
          const badNonceExit = yield* Effect.exit(
            node.simulateTransaction({ ...validTx, nonce: badNum }, now),
          )
          expect(Exit.isFailure(badNonceExit)).toBe(true)
          if (Exit.isFailure(badNonceExit)) {
            expect(Cause.squash(badNonceExit.cause)).toBeInstanceOf(NodeReadError)
          }
          const badChainExit = yield* Effect.exit(
            node.simulateTransaction({ ...validTx, chainId: badNum }, now),
          )
          expect(Exit.isFailure(badChainExit)).toBe(true)
        }
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            initialAccounts: { [ALICE]: { balanceWei: 2_000_000_000_000_000_000n } },
          }),
        ),
        Effect.provide(WalletServiceMemory(ALICE)),
      ),
    )
  })
})
