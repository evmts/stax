import { describe, expect, it } from "bun:test"
import { Effect, Exit } from "effect"
import { WalletService, WalletServiceMemory } from "@stax/services"
import {
  StaxNode,
  StaxNodeLayer,
  TevmBaseCommonLayer,
  routeNodeRead,
  type NodeReadRequest,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"
const CONTRACT = "0x3333333333333333333333333333333333333333"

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

  it("preserves immutable finalized bytecode across epoch advances while resetting mutable cache", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        yield* node.deployBytecode(CONTRACT, "0x6080604052")
        // First read of account populates epoch cache
        const a1 = yield* node.getAccount(ALICE)
        expect(a1.target).toBe("fork_engine")
        const a2 = yield* node.getAccount(ALICE)
        expect(a2.target).toBe("lru_cache")

        // Advance epoch (e.g. balance mutation) -> mutable cache resets, immutable bytecode stays cached!
        yield* node.setBalance(ALICE, 5_000_000_000_000_000_000n)
        const a3 = yield* node.getAccount(ALICE)
        expect(a3.target).toBe("fork_engine")
        expect(a3.balanceWei).toBe(5_000_000_000_000_000_000n)

        const code = yield* node.getBytecode(CONTRACT)
        expect(code.bytecode).toBe("0x6080604052")
        expect(code.target).toBe("lru_cache")
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            forkBlockNumber: 25_000_000n,
            initialAccounts: { [ALICE]: { balanceWei: 1_000_000_000_000_000_000n, nonce: 0 } },
          }),
        ),
      ),
    )
  })

  it("integrates simulateBeforeSign with WalletService end-to-end", async () => {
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
        const okReceipt = yield* node.simulateBeforeSign(validTx, now)
        expect(okReceipt.succeeded).toBe(true)
        const signed = yield* wallet.signTransaction({
          tx: validTx,
          simulation: okReceipt,
          trigger: "user",
          nowMs: now,
        })
        expect(signed.receiptId).toBe(okReceipt.receiptId)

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
