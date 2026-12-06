import type { Bytes32, EthAddress, HexString } from "@stax/core"
import {
  BASE_ETH_USDC_POOL,
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  NATIVE_ETH_ADDRESS,
  formatTokenUnits,
  resolveIndexedContract,
  resolveIndexedToken,
  type TokenRiskFlag,
  type TransactionRequest,
} from "@stax/services"
import {
  computeEventTopic,
  decodeCalldataAuto,
  deriveMappingSlot,
  deriveNestedMappingSlot,
  extractWhatsAbi,
  padUint256Hex,
  type DecodedCalldataResult,
  type WhatsAbiReport,
} from "./abi-inspector.ts"
import type { ExecutionFrame, ExecutionLog } from "./execution-engine.ts"
import type { SimulationOutcome } from "./node.ts"

export interface TraceTokenChange {
  readonly account: EthAddress
  readonly accountLabel: string
  readonly tokenAddress: EthAddress
  readonly symbol: string
  readonly name: string
  readonly decimals: number
  readonly standard: "native" | "erc20" | "erc721" | "erc1155"
  readonly verified: boolean
  readonly tokenLists: ReadonlyArray<string>
  readonly riskFlags: ReadonlyArray<TokenRiskFlag>
  readonly beforeRaw: string
  readonly afterRaw: string
  readonly deltaRaw: string
  readonly deltaFormatted: string
  readonly direction: "in" | "out"
  /**
   * False when the token keeps balances somewhere this trace could not locate. `beforeRaw`
   * is then "0" and `afterRaw` equals `deltaRaw`: only the delta is real.
   */
  readonly balanceKnown?: boolean
}

export interface TraceStorageSlotDiff {
  readonly contractAddress: EthAddress
  readonly contractName: string
  readonly slot: Bytes32
  readonly slotLabel: string
  readonly slotDerivation?: string
  readonly before: Bytes32
  readonly after: Bytes32
  readonly decodedBefore: string
  readonly decodedAfter: string
  readonly frameId?: string
}

export interface TraceDecodedLog {
  readonly address: EthAddress
  readonly contractName: string
  readonly topic0: Bytes32
  readonly eventName: string
  readonly signature: string
  readonly topics: ReadonlyArray<Bytes32>
  readonly args: ReadonlyArray<{ readonly name: string; readonly value: string; readonly display?: string }>
  readonly frameId?: string
}

export interface TraceCallFrame {
  readonly id: string
  readonly depth: number
  readonly callType: "CALL" | "STATICCALL" | "DELEGATECALL" | "CALLCODE" | "CREATE" | "CREATE2" | "SELFDESTRUCT"
  readonly contractAddress: EthAddress
  readonly contractName: string
  readonly contractShort: string
  readonly functionName: string
  readonly selector?: HexString
  readonly argsPreview: string
  readonly valueEth?: string
  readonly gasUsed: number
  readonly gasSelf: number
  readonly gasStart: number
  readonly gasSharePct: number
  readonly succeeded: boolean
  readonly revertReason?: string
  readonly returnData?: string
  readonly sstoreCount: number
  readonly logCount: number
}

export interface TraceSuggestedFix {
  readonly label: string
  readonly kind: "gas" | "balance" | "block"
  readonly value: string
}

export interface SimulationOverrides {
  readonly fromBalanceWei?: bigint
  readonly gasLimit?: bigint
  readonly valueWei?: bigint
  readonly blockNumber?: bigint
  readonly calldata?: HexString
  readonly signatureHint?: string
  readonly customBytecode?: HexString
}

export interface FullSimulationTrace {
  readonly runNumber: number
  readonly receiptId: string
  readonly txDigest: Bytes32
  readonly envelopeDigest: Bytes32
  readonly blockNumber: string
  readonly blockHash: Bytes32
  readonly chainId: number
  readonly succeeded: boolean
  readonly revertReason?: string
  readonly suggestedFix?: TraceSuggestedFix
  readonly gasUsed: string
  readonly gasLimit: string
  readonly gasUsedNum: number
  readonly gasLimitNum: number
  readonly gasCostEth: string
  readonly from: EthAddress
  readonly fromLabel: string
  readonly senderNonce: number
  readonly to: EthAddress
  readonly toLabel: string
  readonly toSymbol: string
  readonly toVerified: boolean
  readonly toProtocol: string
  readonly valueWei: string
  readonly valueEth: string
  readonly decodedCall: DecodedCalldataResult
  readonly whatsAbi: WhatsAbiReport
  readonly callTrace: ReadonlyArray<TraceCallFrame>
  readonly tokenChanges: ReadonlyArray<TraceTokenChange>
  readonly storageDiffs: ReadonlyArray<TraceStorageSlotDiff>
  readonly logs: ReadonlyArray<TraceDecodedLog>
  readonly warnings: ReadonlyArray<string>
}

function shortAddr(addr: EthAddress): string {
  return `${addr.slice(0, 6)}\u2026${addr.slice(-4)}`
}

/** Unified comma-formatted token amount helper so Balances, Storage, Verdict, Logs and returnData agree to the last digit. */
function fmtTokenAmt(raw: bigint, decimals: number, maxFracOverride?: number): string {
  if (raw === 0n) return "0"
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = abs % base
  const wholeFmt = whole.toLocaleString("en-US")
  if (frac === 0n) return `${neg ? "-" : ""}${wholeFmt}`
  const maxFrac = maxFracOverride ?? (decimals <= 6 ? decimals : 4)
  const fracStr = frac.toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "")
  return `${neg ? "-" : ""}${wholeFmt}${fracStr ? `.${fracStr}` : ""}`
}

function fmtGasEth(wei: bigint): string {
  if (wei === 0n) return "0"
  const base = 10n ** 18n
  const whole = wei / base
  const frac = (wei % base).toString().padStart(18, "0").slice(0, 6)
  return `${whole.toString()}.${frac}`
}

function displayContractName(addr: EthAddress, chainId: number): string {
  const lower = addr.toLowerCase()
  if (lower === BASE_SWAP_ROUTER02) return "Uniswap V3 SwapRouter02"
  if (lower === BASE_WETH_ADDRESS) return "WETH9"
  if (lower === BASE_ETH_USDC_POOL) return "WETH/USDC 0.05% Pool"
  if (lower === BASE_USDC_ADDRESS) return "USDC"
  const contract = resolveIndexedContract(lower, chainId)
  if (contract) return contract.name
  const token = resolveIndexedToken(lower, chainId)
  if (token.verified) return token.symbol
  return shortAddr(lower)
}

function shortContractName(addr: EthAddress, chainId: number): string {
  const lower = addr.toLowerCase()
  if (lower === BASE_SWAP_ROUTER02) return "SwapRouter02"
  if (lower === BASE_WETH_ADDRESS) return "WETH9"
  if (lower === BASE_ETH_USDC_POOL) return "Pool"
  if (lower === BASE_USDC_ADDRESS) return "USDC"
  const token = resolveIndexedToken(lower, chainId)
  if (token.verified) return token.symbol
  const contract = resolveIndexedContract(lower, chainId)
  if (contract) return contract.name.replace(/^Uniswap V3\s*/i, "").split(" ")[0] ?? contract.name
  return shortAddr(lower)
}

function labelForAddress(addr: EthAddress, chainId: number): string {
  const lower = addr.toLowerCase()
  if (lower === BASE_ETH_USDC_POOL) return "WETH/USDC 0.05% Pool"
  if (lower === BASE_USDC_ADDRESS) return "USDC"
  const contract = resolveIndexedContract(lower, chainId)
  if (contract) return contract.name
  const token = resolveIndexedToken(lower, chainId)
  if (token.verified) return token.symbol
  return shortAddr(lower)
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

/** Names for the storage slots of one contract, supplied by whoever knows its layout. */
export interface StorageLayout {
  /** Plain slots, by slot number. `token` formats the value in that token's units. */
  readonly scalars?: Readonly<Record<number, { readonly name: string; readonly token?: EthAddress }>>
  /** `mapping(address => uint256)` slots, by base slot number. */
  readonly mappings?: Readonly<Record<number, { readonly name: string; readonly token?: EthAddress }>>
  /** `mapping(address => mapping(address => uint256))` slots, by base slot number. */
  readonly nestedMappings?: Readonly<Record<number, { readonly name: string; readonly token?: EthAddress }>>
}

interface KnownEvent {
  readonly name: string
  readonly signature: string
  readonly inputs: ReadonlyArray<{ readonly name: string; readonly type: string; readonly indexed: boolean }>
}

function event(name: string, inputs: ReadonlyArray<readonly [string, string, boolean?]>): KnownEvent {
  return {
    name,
    signature: `${name}(${inputs.map((i) => i[0]).join(",")})`,
    inputs: inputs.map(([type, argName, indexed]) => ({ name: argName, type, indexed: indexed === true })),
  }
}

/** Events this trace can decode. Every input is a static 32-byte ABI type. */
const KNOWN_EVENTS: ReadonlyMap<string, KnownEvent> = new Map(
  [
    event("Transfer", [["address", "from", true], ["address", "to", true], ["uint256", "value"]]),
    event("Approval", [["address", "owner", true], ["address", "spender", true], ["uint256", "value"]]),
    event("Deposit", [["address", "dst", true], ["uint256", "wad"]]),
    event("Withdrawal", [["address", "src", true], ["uint256", "wad"]]),
    event("TipReceived", [["address", "from", true], ["address", "to", true], ["uint256", "amount"]]),
    event("Incremented", [["address", "caller", true], ["uint256", "count"]]),
    event("Swap", [
      ["address", "sender", true],
      ["address", "recipient", true],
      ["int256", "amount0"],
      ["int256", "amount1"],
      ["uint256", "reserveWeth"],
      ["uint256", "reserveUsdc"],
    ]),
    event("Swap", [
      ["address", "sender", true],
      ["address", "recipient", true],
      ["int256", "amount0"],
      ["int256", "amount1"],
      ["uint160", "sqrtPriceX96"],
      ["uint128", "liquidity"],
      ["int24", "tick"],
    ]),
  ].map((e) => [computeEventTopic(e.signature).toLowerCase(), e]),
)

const TRANSFER_TOPIC = computeEventTopic("Transfer(address,address,uint256)").toLowerCase()
const APPROVAL_TOPIC = computeEventTopic("Approval(address,address,uint256)").toLowerCase()
const DEPOSIT_TOPIC = computeEventTopic("Deposit(address,uint256)").toLowerCase()
const WITHDRAWAL_TOPIC = computeEventTopic("Withdrawal(address,uint256)").toLowerCase()
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/
const UNLIMITED_THRESHOLD = 1n << 255n
/** Mapping base slots searched when labelling a storage write. Covers common ERC-20 layouts. */
const MAPPING_BASE_SLOTS = 16

function wordToAddress(word: string): EthAddress {
  return `0x${word.slice(-40)}`
}

function dataWords(data: HexString): Array<string> {
  const clean = data.slice(2)
  const words: Array<string> = []
  for (let i = 0; i + 64 <= clean.length; i += 64) words.push(clean.slice(i, i + 64))
  return words
}

function decodeWord(type: string, word: string): string {
  if (type === "address") return wordToAddress(word)
  if (type === "bool") return BigInt(`0x${word}`) === 0n ? "false" : "true"
  if (type.startsWith("int")) return BigInt.asIntN(256, BigInt(`0x${word}`)).toString(10)
  if (type.startsWith("uint")) return BigInt(`0x${word}`).toString(10)
  return `0x${word}`
}

/**
 * Builds the Studio trace of one transaction from its real execution.
 *
 * Every call frame, storage diff, log, balance change, gas figure, and revert reason comes
 * from `outcome.execution`, which the ZEVM interpreter produced. This function only
 * decodes and labels: it resolves token and contract names, matches storage slots to
 * Solidity mapping keys by recomputing their Keccak-256 slot, and decodes event arguments.
 *
 * @throws {Error} when `tx.data` or `targetBytecode` is not valid hex.
 */
export function buildFullSimulationTrace(input: {
  readonly tx: TransactionRequest
  readonly outcome: SimulationOutcome
  readonly runNumber: number
  /** Runtime bytecode of `tx.to` as executed, for the WhatsABI report. */
  readonly targetBytecode: HexString
  readonly signatureHint?: string
  /** Slot names for contracts whose layout the caller knows, keyed by lowercase address. */
  readonly storageLayouts?: Readonly<Record<string, StorageLayout>>
  /**
   * Gas the same transaction used when re-executed with the block gas limit. Supply it
   * after an out-of-gas result so the trace can suggest a limit that works.
   */
  readonly gasUsedWithBlockLimit?: bigint
}): FullSimulationTrace {
  const { tx, outcome } = input
  const { receipt, execution } = outcome
  const chainId = tx.chainId
  const from = tx.from.toLowerCase()
  const to = tx.to.toLowerCase()
  const bytecode = input.targetBytecode
  if (!HEX_BYTES_RE.test(tx.data)) throw new Error(`Invalid hex calldata: ${tx.data}`)
  if (!HEX_BYTES_RE.test(bytecode)) throw new Error(`Invalid hex bytecode: ${bytecode}`)

  const decodedCall = decodeCalldataAuto(tx.data, {
    ...(input.signatureHint ? { signature: input.signatureHint } : {}),
    ...(bytecode.length > 2 ? { bytecode } : {}),
    chainId,
  })
  const whatsAbi = extractWhatsAbi(bytecode)
  const targetContract = resolveIndexedContract(to, chainId)
  const targetToken = resolveIndexedToken(to, chainId)
  const ethToken = resolveIndexedToken(NATIVE_ETH_ADDRESS, chainId)
  const labelAccount = (addr: EthAddress): string =>
    addr.toLowerCase() === from ? "Your wallet" : labelForAddress(addr, chainId)
  const frameId = (index: number): string => `call-${index}`

  const warnings: Array<string> = []
  let suggestedFix: TraceSuggestedFix | undefined = undefined

  // --- Failure diagnosis, from the interpreter's own status ----------------------------
  if (!receipt.succeeded) {
    if (
      (execution.status === "halt" && execution.haltReason === "insufficientBalance") ||
      (execution.status === "success" && outcome.senderBalanceBeforeWei < outcome.requiredBalanceWei)
    ) {
      const neededEth = formatTokenUnits(tx.valueWei + 1_000_000_000_000_000_000n, 18, 4)
      warnings.push(
        `Insufficient ETH balance: needs ${formatTokenUnits(tx.valueWei, 18)} ETH plus gas, sender holds ${formatTokenUnits(outcome.senderBalanceBeforeWei, 18)} ETH.`,
      )
      suggestedFix = { label: `Fund wallet to ${neededEth} ETH`, kind: "balance", value: neededEth }
    } else if (execution.status === "halt" && execution.haltReason === "outOfGas") {
      const needed = input.gasUsedWithBlockLimit
      warnings.push(
        needed !== undefined
          ? `Out of gas: limit ${tx.gasLimit.toLocaleString("en-US")} was insufficient (needs ${needed.toLocaleString("en-US")}).`
          : `Out of gas: limit ${tx.gasLimit.toLocaleString("en-US")} was insufficient.`,
      )
      if (needed !== undefined) {
        const recommendedGas = Math.ceil((Number(needed) * 1.2) / 1000) * 1000
        suggestedFix = {
          label: `Rerun with ${recommendedGas.toLocaleString("en-US")} gas`,
          kind: "gas",
          value: String(recommendedGas),
        }
      }
    } else if (execution.status === "revert") {
      warnings.push(
        execution.revertReason !== undefined
          ? `Execution reverted: ${execution.revertReason}`
          : execution.output.length > 2
            ? `Execution reverted with data ${execution.output.length > 74 ? `${execution.output.slice(0, 74)}…` : execution.output}`
            : "Execution reverted without a reason.",
      )
    } else {
      warnings.push(`Execution halted: ${execution.haltReason}.`)
    }
  }

  // --- Addresses that may key a Solidity mapping ----------------------------------------
  const knownAddresses = new Set<string>([from, to])
  for (const frame of execution.frames) {
    knownAddresses.add(frame.from)
    if (frame.to !== undefined) knownAddresses.add(frame.to)
  }
  for (const log of execution.logs) {
    for (const topic of log.topics.slice(1)) {
      if (topic.startsWith("0x000000000000000000000000")) knownAddresses.add(wordToAddress(topic))
    }
  }
  for (const param of decodedCall.params) {
    if (param.type === "address" && /^0x[0-9a-fA-F]{40}$/.test(param.value)) {
      knownAddresses.add(param.value.toLowerCase())
    }
  }
  const candidates = [...knownAddresses]

  interface SlotMatch {
    readonly kind: "scalar" | "mapping" | "nested"
    readonly baseSlot: number
    readonly keys: ReadonlyArray<EthAddress>
  }
  const slotMatches = new Map<string, SlotMatch | null>()
  const matchSlot = (slot: bigint): SlotMatch | null => {
    const word = padUint256Hex(slot)
    const cached = slotMatches.get(word)
    if (cached !== undefined) return cached
    let match: SlotMatch | null = slot < BigInt(MAPPING_BASE_SLOTS) ? { kind: "scalar", baseSlot: Number(slot), keys: [] } : null
    for (let base = 0; match === null && base < MAPPING_BASE_SLOTS; base += 1) {
      for (const key of candidates) {
        if (deriveMappingSlot(key, BigInt(base)) === word) {
          match = { kind: "mapping", baseSlot: base, keys: [key] }
          break
        }
      }
    }
    for (let base = 0; match === null && base < MAPPING_BASE_SLOTS; base += 1) {
      for (const outer of candidates) {
        for (const inner of candidates) {
          if (deriveNestedMappingSlot(outer, inner, BigInt(base)) === word) {
            match = { kind: "nested", baseSlot: base, keys: [outer, inner] }
            break
          }
        }
        if (match !== null) break
      }
    }
    slotMatches.set(word, match)
    return match
  }

  // Tokens: any contract that emitted an ERC-20 or WETH event in this transaction.
  const tokenEmitters = new Set<string>()
  for (const log of execution.logs) {
    const topic0 = log.topics[0]
    if (topic0 === TRANSFER_TOPIC || topic0 === APPROVAL_TOPIC || topic0 === DEPOSIT_TOPIC || topic0 === WITHDRAWAL_TOPIC) {
      tokenEmitters.add(log.address)
    }
  }
  const formatIn = (tokenAddress: EthAddress, raw: bigint): string => {
    const token = resolveIndexedToken(tokenAddress, chainId)
    return raw >= UNLIMITED_THRESHOLD
      ? `unlimited ${token.symbol}`
      : `${fmtTokenAmt(raw, token.decimals)} ${token.symbol}`
  }

  // --- Storage diffs, from the interpreter's state diff ---------------------------------
  /** Token balance slots found in this transaction's writes: `token:holder` to before/after. */
  const balanceWrites = new Map<string, { readonly before: bigint; readonly after: bigint }>()
  const storageDiffs: Array<TraceStorageSlotDiff> = execution.storageChanges.map((change) => {
    const layout = input.storageLayouts?.[change.address]
    const match = matchSlot(change.slot)
    const isToken = tokenEmitters.has(change.address)
    let slotLabel = `slot ${padUint256Hex(change.slot)}`
    let slotDerivation: string | undefined = undefined
    let unitToken: EthAddress | undefined = undefined
    if (match?.kind === "scalar") {
      const named = layout?.scalars?.[match.baseSlot]
      slotLabel = `${named?.name ?? "slot"} (slot ${match.baseSlot})`
      unitToken = named?.token
    } else if (match?.kind === "mapping") {
      const named = layout?.mappings?.[match.baseSlot]
      const key = match.keys[0]!
      slotLabel = `${named?.name ?? (isToken ? "balances" : "mapping")}[${shortAddr(key)}] (slot ${match.baseSlot})`
      slotDerivation = `keccak256(pad(${shortAddr(key)}) ‖ pad(${match.baseSlot}))`
      unitToken = named?.token ?? (isToken ? change.address : undefined)
      if (isToken || named?.token === change.address) {
        balanceWrites.set(`${change.address}:${key}`, { before: change.before, after: change.after })
      }
    } else if (match?.kind === "nested") {
      const named = layout?.nestedMappings?.[match.baseSlot]
      const [outer, inner] = [match.keys[0]!, match.keys[1]!]
      slotLabel = `${named?.name ?? (isToken ? "allowances" : "mapping")}[${shortAddr(outer)}][${shortAddr(inner)}] (slot ${match.baseSlot})`
      slotDerivation = `keccak256(pad(${shortAddr(inner)}) ‖ keccak256(pad(${shortAddr(outer)}) ‖ pad(${match.baseSlot})))`
      unitToken = named?.token ?? (isToken ? change.address : undefined)
    }
    const decode = (value: bigint): string =>
      unitToken !== undefined ? formatIn(unitToken, value) : value.toString(10)
    return {
      contractAddress: change.address,
      contractName: displayContractName(change.address, chainId),
      slot: padUint256Hex(change.slot),
      slotLabel,
      ...(slotDerivation !== undefined ? { slotDerivation } : {}),
      before: padUint256Hex(change.before),
      after: padUint256Hex(change.after),
      decodedBefore: decode(change.before),
      decodedAfter: decode(change.after),
      frameId: frameId(change.frameIndex),
    }
  })

  // --- Logs, decoded from the interpreter's log output ----------------------------------
  const decodeLog = (log: ExecutionLog): TraceDecodedLog => {
    const topic0 = log.topics[0] ?? padUint256Hex(0n)
    const known = KNOWN_EVENTS.get(topic0)
    const indexedCount = known?.inputs.filter((i) => i.indexed).length ?? 0
    const words = dataWords(log.data)
    const decodable =
      known !== undefined &&
      log.topics.length === indexedCount + 1 &&
      words.length === known.inputs.length - indexedCount
    if (known === undefined || !decodable) {
      return {
        address: log.address,
        contractName: shortContractName(log.address, chainId),
        topic0,
        eventName: known?.name ?? "Unknown event",
        signature: known?.signature ?? topic0,
        topics: log.topics,
        args: [
          ...log.topics.slice(1).map((t, i) => ({ name: `topic${i + 1}`, value: t })),
          ...(log.data.length > 2 ? [{ name: "data", value: log.data }] : []),
        ],
        frameId: frameId(log.frameIndex),
      }
    }
    let topicCursor = 1
    let wordCursor = 0
    const isTokenAmount = topic0 === TRANSFER_TOPIC || topic0 === APPROVAL_TOPIC || topic0 === DEPOSIT_TOPIC || topic0 === WITHDRAWAL_TOPIC
    const args = known.inputs.map((inp) => {
      const word = inp.indexed ? log.topics[topicCursor++]!.slice(2) : words[wordCursor++]!
      const value = decodeWord(inp.type, word)
      const display =
        inp.type === "address"
          ? labelAccount(value)
          : isTokenAmount && inp.type === "uint256"
            ? formatIn(log.address, BigInt(value))
            : undefined
      return { name: inp.name, value, ...(display !== undefined ? { display } : {}) }
    })
    return {
      address: log.address,
      contractName: shortContractName(log.address, chainId),
      topic0,
      eventName: known.name,
      signature: known.signature,
      topics: log.topics,
      args,
      frameId: frameId(log.frameIndex),
    }
  }
  const logs = execution.logs.map(decodeLog)

  // --- Balance changes: ETH from account diffs, tokens from Transfer/Deposit/Withdrawal ---
  const tokenChanges: Array<TraceTokenChange> = []
  for (const change of execution.accountChanges) {
    const delta = change.balanceAfter - change.balanceBefore
    if (delta === 0n) continue
    tokenChanges.push({
      account: change.address,
      accountLabel: labelAccount(change.address),
      tokenAddress: ethToken.address,
      symbol: ethToken.symbol,
      name: ethToken.name,
      decimals: ethToken.decimals,
      standard: ethToken.standard,
      verified: ethToken.verified,
      tokenLists: ethToken.tokenLists,
      riskFlags: ethToken.riskFlags,
      beforeRaw: change.balanceBefore.toString(10),
      afterRaw: change.balanceAfter.toString(10),
      deltaRaw: delta.toString(10),
      deltaFormatted: `${delta > 0n ? "+" : "-"}${fmtTokenAmt(delta > 0n ? delta : -delta, 18, 6)} ETH`,
      direction: delta > 0n ? "in" : "out",
    })
  }
  const tokenDeltas = new Map<string, bigint>()
  const addTokenDelta = (token: EthAddress, account: EthAddress, delta: bigint) => {
    const key = `${token}:${account}`
    tokenDeltas.set(key, (tokenDeltas.get(key) ?? 0n) + delta)
  }
  for (const log of execution.logs) {
    const topic0 = log.topics[0]
    const words = dataWords(log.data)
    if (words.length !== 1) continue
    const amount = BigInt(`0x${words[0]!}`)
    if (topic0 === TRANSFER_TOPIC && log.topics.length === 3) {
      addTokenDelta(log.address, wordToAddress(log.topics[1]!), -amount)
      addTokenDelta(log.address, wordToAddress(log.topics[2]!), amount)
    } else if (topic0 === DEPOSIT_TOPIC && log.topics.length === 2) {
      addTokenDelta(log.address, wordToAddress(log.topics[1]!), amount)
    } else if (topic0 === WITHDRAWAL_TOPIC && log.topics.length === 2) {
      addTokenDelta(log.address, wordToAddress(log.topics[1]!), -amount)
    }
  }
  for (const [key, delta] of tokenDeltas) {
    if (delta === 0n) continue
    const tokenAddress = key.slice(0, 42)
    const account = key.slice(43)
    const token = resolveIndexedToken(tokenAddress, chainId)
    const write = balanceWrites.get(key)
    const balanceKnown = write !== undefined && write.after - write.before === delta
    tokenChanges.push({
      account,
      accountLabel: labelAccount(account),
      tokenAddress: token.address,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      standard: token.standard,
      verified: token.verified,
      tokenLists: token.tokenLists,
      riskFlags: token.riskFlags,
      beforeRaw: balanceKnown ? write.before.toString(10) : "0",
      afterRaw: balanceKnown ? write.after.toString(10) : delta.toString(10),
      deltaRaw: delta.toString(10),
      deltaFormatted: `${delta > 0n ? "+" : "-"}${fmtTokenAmt(delta > 0n ? delta : -delta, token.decimals)} ${token.symbol}`,
      direction: delta > 0n ? "in" : "out",
      ...(balanceKnown ? {} : { balanceKnown: false }),
    })
  }

  // --- Risk warnings, from the logs the transaction really emitted -----------------------
  if (receipt.succeeded) {
    const flagged = new Set<string>()
    for (const tokenAddress of tokenEmitters) {
      const token = resolveIndexedToken(tokenAddress, chainId)
      if (!token.verified && !flagged.has(tokenAddress)) {
        flagged.add(tokenAddress)
        warnings.push(`Token ${token.symbol} (${shortAddr(tokenAddress)}) is NOT on any popular token list.`)
      }
    }
    for (const log of execution.logs) {
      if (log.topics[0] !== APPROVAL_TOPIC || log.topics.length !== 3) continue
      const words = dataWords(log.data)
      if (words.length !== 1 || wordToAddress(log.topics[1]!) !== from) continue
      const spender = wordToAddress(log.topics[2]!)
      const spenderInfo = resolveIndexedContract(spender, chainId)
      const token = resolveIndexedToken(log.address, chainId)
      if (BigInt(`0x${words[0]!}`) >= UNLIMITED_THRESHOLD) {
        warnings.push(`Unlimited ${token.symbol} approval granted to ${spenderInfo?.name ?? shortAddr(spender)}.`)
      }
      if (spenderInfo?.verified !== true) {
        warnings.push(`Spender ${shortAddr(spender)} is an unverified contract with no public ABI or audit.`)
      }
    }
  }

  // --- Call frames, from the interpreter's call tree ------------------------------------
  const gasUsedNum = Number(receipt.gasUsed)
  const gasLimitNum = Number(tx.gasLimit)
  const totalGas = Math.max(1, gasUsedNum)
  const childrenOf = new Map<number, Array<ExecutionFrame>>()
  for (const frame of execution.frames) {
    if (frame.parentIndex === undefined) continue
    const siblings = childrenOf.get(frame.parentIndex) ?? []
    siblings.push(frame)
    childrenOf.set(frame.parentIndex, siblings)
  }
  const gasStartOf = new Map<number, number>([[0, 0]])
  const callTrace: Array<TraceCallFrame> = execution.frames.map((frame) => {
    const children = childrenOf.get(frame.index) ?? []
    const used = Number(frame.gasUsed)
    const childGas = children.reduce((sum, c) => sum + Number(c.gasUsed), 0)
    const gasSelf = Math.max(0, used - childGas)
    const start = gasStartOf.get(frame.index) ?? 0
    // Lay children out in call order. The frame's own gas is split evenly around them.
    const gap = children.length > 0 ? gasSelf / (children.length + 1) : 0
    let cursor = start + gap
    for (const child of children) {
      gasStartOf.set(child.index, Math.round(cursor))
      cursor += Number(child.gasUsed) + gap
    }
    const address = frame.to ?? ZERO_ADDRESS
    const decoded = frame.index === 0 ? decodedCall : decodeCalldataAuto(frame.input, { chainId })
    const hasSelector = frame.input.length >= 10
    const argsPreview = decoded.params
      .slice(0, 3)
      .map((p) => `${p.name}=${p.display ?? (p.value.length > 14 ? `${p.value.slice(0, 10)}…` : p.value)}`)
      .join(", ")
    return {
      id: frameId(frame.index),
      depth: frame.depth,
      callType: frame.type,
      contractAddress: address,
      contractName: displayContractName(address, chainId),
      contractShort: shortContractName(address, chainId),
      functionName: hasSelector ? decoded.functionName : frame.value > 0n ? "receive" : "fallback",
      ...(hasSelector ? { selector: frame.input.slice(0, 10) } : {}),
      argsPreview,
      ...(frame.value > 0n ? { valueEth: fmtTokenAmt(frame.value, 18, 6) } : {}),
      gasUsed: used,
      gasSelf,
      gasStart: start,
      gasSharePct: Math.max(0, Math.min(100, Math.round((used / totalGas) * 100))),
      succeeded: frame.error === undefined,
      ...(frame.error !== undefined ? { revertReason: frame.revertReason ?? frame.error } : {}),
      ...(frame.output.length > 2 ? { returnData: frame.output } : {}),
      sstoreCount: storageDiffs.filter((s) => s.frameId === frameId(frame.index)).length,
      logCount: logs.filter((l) => l.frameId === frameId(frame.index)).length,
    }
  })

  const toShort = shortContractName(to, chainId)
  return {
    runNumber: input.runNumber,
    receiptId: receipt.receiptId,
    txDigest: receipt.txDigest,
    envelopeDigest: receipt.envelopeDigest,
    blockNumber: outcome.executionBlockNumber.toString(10),
    blockHash: receipt.blockHash,
    chainId,
    succeeded: receipt.succeeded,
    ...(receipt.succeeded ? {} : { revertReason: warnings[0] ?? outcome.failure ?? "Execution failed" }),
    ...(suggestedFix ? { suggestedFix } : {}),
    gasUsed: receipt.gasUsed.toLocaleString("en-US"),
    gasLimit: tx.gasLimit.toLocaleString("en-US"),
    gasUsedNum,
    gasLimitNum,
    gasCostEth: fmtGasEth(outcome.feeWei),
    from,
    fromLabel: labelAccount(from),
    senderNonce: tx.nonce,
    to,
    toLabel: displayContractName(to, chainId),
    toSymbol: targetToken.verified ? targetToken.symbol : toShort,
    toVerified: targetContract?.verified === true || targetToken.verified,
    toProtocol:
      targetContract?.protocol ??
      (targetToken.verified ? targetToken.tokenLists[0] ?? "Verified Token" : "Unverified Contract"),
    valueWei: tx.valueWei.toString(10),
    valueEth: fmtTokenAmt(tx.valueWei, 18, 6),
    decodedCall,
    whatsAbi,
    callTrace,
    tokenChanges,
    storageDiffs,
    logs,
    warnings,
  }
}
