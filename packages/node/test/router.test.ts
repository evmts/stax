import { describe, expect, it } from "bun:test"
import {
  EpochStateCache,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
  type NodeReadTarget,
} from "../src/router.ts"

const operations = [
  ["setImmutable", "a"],
  ["setImmutable", "b"],
  ["setMutable", "a"],
  ["setMutable", "b"],
  ["advanceEpoch"],
  ["resetFork"],
] as const
type Operation = (typeof operations)[number]

// Every overwrite has a different value. The first write can be an empty string.
const valueAt = (index: number) => (index === 0 ? "" : String(index))

describe("EpochStateCache", () => {
  it("matches the last applicable write in every history of up to six operations", () => {
    // Six steps can fill both partitions for both keys, invalidate, and refill.
    let histories = 0
    function check(history: readonly Operation[]) {
      const cache = new EpochStateCache()
      const label = JSON.stringify(history)
      let epoch = 0
      for (const [index, [method, key]] of history.entries()) {
        if (method === "advanceEpoch" || method === "resetFork") {
          epoch += 1
          expect(cache[method](), label).toBe(epoch)
        } else {
          cache[method](key, valueAt(index))
        }
      }

      // The oracle searches the log, without maintaining maps or tagging entries.
      const lastReset = history.findLastIndex(([op]) => op === "advanceEpoch" || op === "resetFork")
      expect(cache.epoch, label).toBe(epoch)
      for (const key of ["a", "b"]) {
        const immutable = history.findLastIndex(([op, k]) => op === "setImmutable" && k === key)
        const mutable = history.findLastIndex(([op, k]) => op === "setMutable" && k === key)
        expect(cache.getImmutable(key), label).toBe(immutable >= 0 ? valueAt(immutable) : undefined)
        expect(cache.getMutable(key), label).toBe(mutable > lastReset ? valueAt(mutable) : undefined)
      }

      histories += 1
      if (history.length < 6) {
        for (const op of operations) check([...history, op])
      }
    }

    check([])
    expect(histories).toBe(55_987) // 1 + 6 + ... + 6^6
  })

  it("rejects an extra, missing, or non-hex digit in an immutable block identity", () => {
    const address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    const prefix = "1".repeat(63)
    for (const suffix of ["", "12", "g"]) {
      expect(() => formatImmutableCacheKey(1, `0x${prefix}${suffix}`, address)).toThrow("32-byte block hash")
    }
  })

  it("preserves separate contracts at one block while normalizing address case", () => {
    const cache = new EpochStateCache()
    const hash = `0x${"00".repeat(31)}01` as const
    const first = formatImmutableCacheKey(1, hash, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    const second = formatImmutableCacheKey(1, hash, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab")
    cache.setImmutable(first, "0x6001")
    cache.setImmutable(second, "0x6002")
    cache.resetFork()
    expect(
      cache.getImmutable(formatImmutableCacheKey(1, hash, "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")),
    ).toBe("0x6001")
    expect(cache.getImmutable(second)).toBe("0x6002")
  })
})

describe("read routing across cache transitions", () => {
  const address = "0x1111111111111111111111111111111111111111"

  it("keeps a genesis bytecode miss on the fork engine when the fork height is absent", () => {
    const target = routeNodeRead(
      { kind: "immutable_bytecode", address, blockNumber: 0n },
      { mode: "trusted_fork", epoch: 0, inImmutableCache: false, inEpochCache: true },
    )
    expect(target).toBe("fork_engine")
  })

  // Each row lists targets when cold, mutable only, both, then immutable only after reset.
  const hit = "lru_cache"
  const immutable = (source: NodeReadTarget): NodeReadTarget[] => [source, source, hit, hit]
  const mutable = (source: NodeReadTarget): NodeReadTarget[] => [source, hit, hit, source]
  const policies = [
    { mode: "trusted_local", base: "local_evm", tip: "local_evm", tipBlock: immutable("local_evm") },
    {
      mode: "light_client",
      base: "light_client_verified",
      tip: "light_client_verified",
      tipBlock: immutable("light_client_verified"),
    },
    { mode: "trusted_fork", base: "upstream_rpc", tip: "fork_engine", tipBlock: mutable("fork_engine") },
  ] as const

  // At 2^53 the next block would compare equal if converted to a JS number.
  for (const forkBlockNumber of [0n, 1n << 53n]) {
    for (const { mode, base, tip, tipBlock } of policies) {
      it(`${mode} selects the right partition around block ${forkBlockNumber}`, () => {
        function targets(request: NodeReadRequest) {
          const cache = new EpochStateCache()
          const route = () =>
            routeNodeRead(request, {
              mode,
              forkBlockNumber,
              epoch: cache.epoch,
              inImmutableCache: cache.getImmutable("key") !== undefined,
              inEpochCache: cache.getMutable("key") !== undefined,
            })
          const cold = route()
          cache.setMutable("key", "local")
          const local = route()
          cache.setImmutable("key", "finalized")
          const both = route()
          cache.resetFork()
          return [cold, local, both, route()]
        }

        const historical = forkBlockNumber === 0n ? [0n] : [forkBlockNumber - 1n, forkBlockNumber]
        for (const blockNumber of historical) {
          expect(targets({ kind: "block_by_number", blockNumber })).toEqual(immutable(base))
          expect(targets({ kind: "immutable_bytecode", address, blockNumber })).toEqual(immutable(base))
        }
        const blockNumber = forkBlockNumber + 1n
        expect(targets({ kind: "block_by_number", blockNumber })).toEqual(tipBlock)
        expect(targets({ kind: "immutable_bytecode", address, blockNumber })).toEqual(immutable(tip))
        expect(targets({ kind: "immutable_bytecode", address })).toEqual(immutable(tip))
        expect(targets({ kind: "mutable_account", address })).toEqual(mutable(tip))
        expect(targets({ kind: "address_history", address })).toEqual(Array(4).fill("minimal_indexer"))
      })
    }
  }
})
