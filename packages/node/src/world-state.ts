import { Effect } from "effect"
import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { Rlp } from "@tevm/voltaire/Rlp"
import { Trie } from "@tevm/voltaire/Trie"
import { NodeReadError, type Bytes32, type EthAddress, type HexString } from "@stax/core"
import {
  codeHashOf,
  type ExecutionAccountChange,
  type ExecutionStorageChange,
  type WorldAccount,
  type WorldStateReader,
} from "./execution-engine.ts"

/**
 * World state for `@stax/node`.
 *
 * `OverlayState` layers local writes over a base. The base is either the genesis
 * allocation of a local development chain, or an upstream chain pinned at one block hash.
 * Local block headers are real Ethereum headers: the state root is a Merkle Patricia trie
 * over the accounts, and the block hash is `keccak256(rlp(header))`.
 */

export const ZERO_BYTES32: Bytes32 = `0x${"00".repeat(32)}`
const EMPTY_OMMERS_HASH: Bytes32 = "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347"
const UINT256_MAX = (1n << 256n) - 1n
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/
const HEX_QUANTITY_RE = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

export interface GenesisAccount {
  readonly balanceWei: bigint
  readonly nonce?: number
  readonly bytecode?: HexString
  /** Storage slots as 32-byte hex keys and values. */
  readonly storage?: Readonly<Record<string, string>>
}

export type GenesisAlloc = Readonly<Record<string, GenesisAccount>>

export interface BlockHeader {
  readonly number: bigint
  readonly hash: Bytes32
  readonly parentHash: Bytes32
  readonly stateRoot: Bytes32
  readonly timestamp: bigint
  readonly gasLimit: bigint
  readonly baseFeePerGas: bigint
  readonly coinbase: EthAddress
  readonly prevRandao: Bytes32
}

/** JSON-RPC port to an upstream Ethereum node. Supplied by the application. */
export interface UpstreamRpc {
  readonly request: (method: string, params: ReadonlyArray<unknown>) => Effect.Effect<unknown, NodeReadError>
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length >> 1)
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

function bytesToHex(bytes: Uint8Array): HexString {
  let out = "0x"
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i]!.toString(16).padStart(2, "0")
  return out
}

/** Big-endian bytes with no leading zeros. Zero is the empty byte string, as RLP requires. */
function quantityBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array(0)
  let hex = value.toString(16)
  if (hex.length % 2 === 1) hex = `0${hex}`
  return hexToBytes(hex)
}

function word32(value: bigint): Uint8Array {
  return hexToBytes(value.toString(16).padStart(64, "0"))
}

function slotKey(address: string, slot: bigint): string {
  return `${address}:${slot.toString(16)}`
}

function parseSlotWord(raw: string, what: string): bigint {
  if (!BYTES32_RE.test(raw)) {
    throw new Error(`Invalid genesis storage ${what}, expected a 32-byte hex word: ${raw}`)
  }
  return BigInt(raw)
}

interface AccountRecord {
  readonly nonce: bigint
  readonly balance: bigint
  readonly code: HexString
}

const EMPTY_ACCOUNT: AccountRecord = { nonce: 0n, balance: 0n, code: "0x" }

/** Complete in-memory state: the genesis of a local development chain. */
export class MemoryState {
  readonly accounts = new Map<string, AccountRecord>()
  readonly storage = new Map<string, Map<bigint, bigint>>()

  static fromGenesis(alloc: GenesisAlloc | undefined): MemoryState {
    const state = new MemoryState()
    for (const [rawAddress, init] of Object.entries(alloc ?? {})) {
      if (!ADDRESS_RE.test(rawAddress)) throw new Error(`Invalid genesis address: ${rawAddress}`)
      const address = rawAddress.toLowerCase()
      const nonce = init.nonce ?? 0
      if (!Number.isSafeInteger(nonce) || nonce < 0) throw new Error(`Invalid genesis nonce for ${address}`)
      if (init.balanceWei < 0n || init.balanceWei > UINT256_MAX) {
        throw new Error(`Invalid genesis balance for ${address}`)
      }
      const code = (init.bytecode ?? "0x").toLowerCase()
      if (!HEX_BYTES_RE.test(code)) throw new Error(`Invalid genesis bytecode for ${address}`)
      state.accounts.set(address, { nonce: BigInt(nonce), balance: init.balanceWei, code })
      const slots = new Map<bigint, bigint>()
      for (const [slot, value] of Object.entries(init.storage ?? {})) {
        const key = parseSlotWord(slot, "slot")
        const parsed = parseSlotWord(value, "value")
        if (parsed !== 0n) slots.set(key, parsed)
      }
      if (slots.size > 0) state.storage.set(address, slots)
    }
    return state
  }
}

/** Reads the base state under an `OverlayState`. */
export interface BaseState {
  readonly account: (address: EthAddress) => Effect.Effect<WorldAccount, NodeReadError>
  readonly storage: (address: EthAddress, slot: bigint) => Effect.Effect<bigint, NodeReadError>
}

export function memoryBaseState(state: MemoryState): BaseState {
  return {
    account: (address) => Effect.succeed(state.accounts.get(address.toLowerCase()) ?? EMPTY_ACCOUNT),
    storage: (address, slot) => Effect.succeed(state.storage.get(address.toLowerCase())?.get(slot) ?? 0n),
  }
}

/**
 * Local writes layered over a base state. Reads fall through to the base for anything the
 * overlay has not written. `isEmpty` is true while the overlay equals the base exactly.
 */
export class OverlayState {
  private readonly accounts = new Map<string, AccountRecord>()
  private readonly slots = new Map<string, bigint>()
  /** Accounts whose base storage is hidden, because the account was destroyed locally. */
  private readonly cleared = new Set<string>()

  constructor(readonly base: BaseState) {}

  get isEmpty(): boolean {
    return this.accounts.size === 0 && this.slots.size === 0 && this.cleared.size === 0
  }

  /** True when this overlay holds a local record for `address`. */
  hasLocalAccount(address: EthAddress): boolean {
    return this.accounts.has(address.toLowerCase())
  }

  fork(): OverlayState {
    const copy = new OverlayState(this.base)
    for (const [k, v] of this.accounts) copy.accounts.set(k, v)
    for (const [k, v] of this.slots) copy.slots.set(k, v)
    for (const k of this.cleared) copy.cleared.add(k)
    return copy
  }

  clear(): void {
    this.accounts.clear()
    this.slots.clear()
    this.cleared.clear()
  }

  account(rawAddress: EthAddress): Effect.Effect<WorldAccount, NodeReadError> {
    const address = rawAddress.toLowerCase()
    const local = this.accounts.get(address)
    return local !== undefined ? Effect.succeed(local) : this.base.account(address)
  }

  storageAt(rawAddress: EthAddress, slot: bigint): Effect.Effect<bigint, NodeReadError> {
    const address = rawAddress.toLowerCase()
    const local = this.slots.get(slotKey(address, slot))
    if (local !== undefined) return Effect.succeed(local)
    if (this.cleared.has(address)) return Effect.succeed(0n)
    return this.base.storage(address, slot)
  }

  /** Overwrites fields of one account, reading the rest from the current state. */
  patchAccount(
    rawAddress: EthAddress,
    patch: { readonly nonce?: bigint; readonly balance?: bigint; readonly code?: HexString },
  ): Effect.Effect<void, NodeReadError> {
    const address = rawAddress.toLowerCase()
    return Effect.map(this.account(address), (current) => {
      this.accounts.set(address, {
        nonce: patch.nonce ?? current.nonce,
        balance: patch.balance ?? current.balance,
        code: (patch.code ?? current.code).toLowerCase(),
      })
    })
  }

  setStorage(rawAddress: EthAddress, slot: bigint, value: bigint): void {
    this.slots.set(slotKey(rawAddress.toLowerCase(), slot), value)
  }

  /** Applies the state changes of one executed transaction. */
  applyExecution(
    accountChanges: ReadonlyArray<ExecutionAccountChange>,
    storageChanges: ReadonlyArray<ExecutionStorageChange>,
  ): Effect.Effect<void, NodeReadError> {
    const self = this
    return Effect.gen(function* () {
      for (const change of accountChanges) {
        if (change.deleted) {
          self.accounts.set(change.address, EMPTY_ACCOUNT)
          self.cleared.add(change.address)
          for (const key of [...self.slots.keys()]) {
            if (key.startsWith(`${change.address}:`)) self.slots.delete(key)
          }
          continue
        }
        yield* self.patchAccount(change.address, {
          nonce: change.nonceAfter,
          balance: change.balanceAfter,
          ...(change.code !== undefined ? { code: change.code } : {}),
        })
      }
      for (const change of storageChanges) self.setStorage(change.address, change.slot, change.after)
    })
  }

  reader(blockHash: (blockNumber: bigint) => Effect.Effect<Bytes32, NodeReadError>): WorldStateReader {
    return {
      account: (address) => this.account(address),
      storage: (address, slot) => this.storageAt(address, slot),
      blockHash,
    }
  }

  /**
   * Merkle Patricia state root of a local chain: the genesis accounts with this overlay
   * applied. Only valid when the base is `memoryBaseState(genesis)`.
   */
  stateRoot(genesis: MemoryState): Bytes32 {
    const addresses = new Set<string>([...genesis.accounts.keys(), ...this.accounts.keys()])
    for (const key of this.slots.keys()) addresses.add(key.slice(0, 42))
    let trie = Trie.init()
    for (const address of addresses) {
      const account = this.accounts.get(address) ?? genesis.accounts.get(address) ?? EMPTY_ACCOUNT
      const slots = new Map<bigint, bigint>(this.cleared.has(address) ? [] : genesis.storage.get(address) ?? [])
      for (const [key, value] of this.slots) {
        if (key.startsWith(`${address}:`)) slots.set(BigInt(`0x${key.slice(43)}`), value)
      }
      let storageTrie = Trie.init()
      for (const [slot, value] of slots) {
        if (value !== 0n) storageTrie = Trie.put(storageTrie, keccak256(word32(slot)), Rlp.encode(quantityBytes(value)))
      }
      const storageRoot = Trie.rootHash(storageTrie)
      const isEmpty =
        account.nonce === 0n && account.balance === 0n && account.code.length <= 2 && slots.size === 0
      if (isEmpty) continue
      trie = Trie.put(
        trie,
        keccak256(hexToBytes(address)),
        Rlp.encode([
          quantityBytes(account.nonce),
          quantityBytes(account.balance),
          storageRoot,
          hexToBytes(codeHashOf(account.code)),
        ]),
      )
    }
    return bytesToHex(Trie.rootHash(trie))
  }
}

/** Fields of a local block header that vary between blocks. */
export interface LocalHeaderInput {
  readonly parentHash: Bytes32
  readonly stateRoot: Bytes32
  readonly number: bigint
  readonly timestamp: bigint
  readonly gasLimit: bigint
  readonly gasUsed: bigint
  readonly baseFeePerGas: bigint
  readonly coinbase: EthAddress
}

/**
 * Builds a post-Cancun header for a local development block and hashes it with
 * `keccak256(rlp(header))`. The development chain keeps no transaction or receipt bodies,
 * so those two roots are the empty-trie root. The state root commits to all local state.
 */
export function sealLocalHeader(input: LocalHeaderInput): BlockHeader {
  const emptyRoot = Trie.rootHash(Trie.init())
  const encoded = Rlp.encode([
    hexToBytes(input.parentHash),
    hexToBytes(EMPTY_OMMERS_HASH),
    hexToBytes(input.coinbase),
    hexToBytes(input.stateRoot),
    emptyRoot,
    emptyRoot,
    new Uint8Array(256),
    quantityBytes(0n),
    quantityBytes(input.number),
    quantityBytes(input.gasLimit),
    quantityBytes(input.gasUsed),
    quantityBytes(input.timestamp),
    new Uint8Array(0),
    hexToBytes(ZERO_BYTES32),
    new Uint8Array(8),
    quantityBytes(input.baseFeePerGas),
    emptyRoot,
    quantityBytes(0n),
    quantityBytes(0n),
    hexToBytes(ZERO_BYTES32),
  ])
  return {
    number: input.number,
    hash: bytesToHex(keccak256(encoded)),
    parentHash: input.parentHash,
    stateRoot: input.stateRoot,
    timestamp: input.timestamp,
    gasLimit: input.gasLimit,
    baseFeePerGas: input.baseFeePerGas,
    coinbase: input.coinbase,
    prevRandao: ZERO_BYTES32,
  }
}

function upstreamError(method: string, reason: string): NodeReadError {
  return new NodeReadError({ method: `upstream.${method}`, reason })
}

function parseQuantity(method: string, field: string, raw: unknown): Effect.Effect<bigint, NodeReadError> {
  if (typeof raw !== "string" || !HEX_QUANTITY_RE.test(raw)) {
    return Effect.fail(upstreamError(method, `${field} is not a hex quantity: ${JSON.stringify(raw)}`))
  }
  return Effect.succeed(BigInt(raw))
}

/** Fetches and validates a block header. Fails when any consensus field is missing. */
export function fetchUpstreamHeader(
  rpc: UpstreamRpc,
  block: bigint | "latest" | "finalized",
): Effect.Effect<BlockHeader, NodeReadError> {
  const method = "eth_getBlockByNumber"
  return Effect.gen(function* () {
    const tag = typeof block === "bigint" ? `0x${block.toString(16)}` : block
    const raw = yield* rpc.request(method, [tag, false])
    if (typeof raw !== "object" || raw === null) {
      return yield* Effect.fail(upstreamError(method, `block ${tag} not found`))
    }
    const obj = raw as Record<string, unknown>
    const bytes32 = (field: string): Effect.Effect<Bytes32, NodeReadError> => {
      const value = obj[field]
      return typeof value === "string" && BYTES32_RE.test(value)
        ? Effect.succeed(value.toLowerCase())
        : Effect.fail(upstreamError(method, `block ${tag} has no valid ${field}`))
    }
    const hash = yield* bytes32("hash")
    if (hash === ZERO_BYTES32) {
      return yield* Effect.fail(upstreamError(method, `block ${tag} has a zero hash`))
    }
    const number = yield* parseQuantity(method, "number", obj["number"])
    if (typeof block === "bigint" && number !== block) {
      return yield* Effect.fail(
        upstreamError(method, `asked for block ${block.toString()}, upstream returned ${number.toString()}`),
      )
    }
    const miner = obj["miner"]
    if (typeof miner !== "string" || !ADDRESS_RE.test(miner)) {
      return yield* Effect.fail(upstreamError(method, `block ${tag} has no valid miner`))
    }
    return {
      number,
      hash,
      parentHash: yield* bytes32("parentHash"),
      stateRoot: yield* bytes32("stateRoot"),
      timestamp: yield* parseQuantity(method, "timestamp", obj["timestamp"]),
      gasLimit: yield* parseQuantity(method, "gasLimit", obj["gasLimit"]),
      baseFeePerGas: yield* parseQuantity(method, "baseFeePerGas", obj["baseFeePerGas"]),
      coinbase: miner.toLowerCase(),
      prevRandao: yield* bytes32("mixHash"),
    }
  })
}

/**
 * Base state read lazily from an upstream node at exactly one block hash. Every read
 * passes the EIP-1898 `{ blockHash, requireCanonical: true }` selector, so a reorg makes
 * the upstream fail instead of answering from a different block. Answers are memoized,
 * because state at a block hash never changes.
 */
export function pinnedUpstreamState(rpc: UpstreamRpc, header: BlockHeader): BaseState {
  const at = { blockHash: header.hash, requireCanonical: true }
  const accounts = new Map<string, WorldAccount>()
  const slots = new Map<string, bigint>()
  return {
    account: (rawAddress) =>
      Effect.gen(function* () {
        const address = rawAddress.toLowerCase()
        const hit = accounts.get(address)
        if (hit !== undefined) return hit
        const [balance, nonce, code] = yield* Effect.all(
          [
            Effect.flatMap(rpc.request("eth_getBalance", [address, at]), (raw) =>
              parseQuantity("eth_getBalance", "balance", raw),
            ),
            Effect.flatMap(rpc.request("eth_getTransactionCount", [address, at]), (raw) =>
              parseQuantity("eth_getTransactionCount", "nonce", raw),
            ),
            Effect.flatMap(rpc.request("eth_getCode", [address, at]), (raw) =>
              typeof raw === "string" && HEX_BYTES_RE.test(raw)
                ? Effect.succeed(raw.toLowerCase())
                : Effect.fail(upstreamError("eth_getCode", `code is not hex bytes: ${JSON.stringify(raw)}`)),
            ),
          ],
          { concurrency: "unbounded" },
        )
        const account = { balance, nonce, code }
        accounts.set(address, account)
        return account
      }),
    storage: (rawAddress, slot) =>
      Effect.gen(function* () {
        const address = rawAddress.toLowerCase()
        const key = slotKey(address, slot)
        const hit = slots.get(key)
        if (hit !== undefined) return hit
        const raw = yield* rpc.request("eth_getStorageAt", [address, `0x${slot.toString(16)}`, at])
        if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(raw)) {
          return yield* Effect.fail(
            upstreamError("eth_getStorageAt", `storage value is not hex: ${JSON.stringify(raw)}`),
          )
        }
        const value = BigInt(raw)
        slots.set(key, value)
        return value
      }),
  }
}

