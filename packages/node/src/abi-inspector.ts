import {
  hash as voltaireKeccakHash,
  selector as voltaireKeccakSelector,
  topic as voltaireKeccakTopic,
} from "@tevm/voltaire/Keccak256"
import type { Bytes32, EthAddress, HexString } from "@stax/core"
import {
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  formatTokenUnits,
  resolveIndexedContract,
  resolveIndexedToken,
} from "@stax/services"

export interface DecodedAbiParam {
  readonly name: string
  readonly type: string
  /**
   * Copyable ABI text. Arrays are JSON with decimal integer strings and
   * 0x-prefixed byte strings at every depth. Consumers of earlier byte
   * arrays should read the hex strings directly instead of indexing objects.
   */
  readonly value: string
  readonly display?: string
}

export interface DecodedCalldataResult {
  readonly selector: HexString
  readonly functionName: string
  readonly signature: string
  readonly abiSource: "known-abi" | "user-signature" | "whatsabi-bytecode" | "raw-words"
  readonly params: ReadonlyArray<DecodedAbiParam>
  readonly rawCalldata: HexString
}

export interface WhatsAbiSelectorEntry {
  readonly selector: HexString
  readonly signature: string | null
  readonly functionName: string | null
  /** Heuristic only. A guard rules out payment, but storage hints are contract-wide. */
  readonly stateMutability: string
  /** False only when a `CALLVALUE` guard was found for this function or the whole contract. */
  readonly payable: boolean
}

export interface WhatsAbiEventEntry {
  readonly topic0: Bytes32
  readonly signature: string | null
  readonly eventName: string | null
}

export interface WhatsAbiReport {
  readonly bytecodeBytes: number
  readonly selectorCount: number
  readonly eventCount: number
  readonly hasSstore: boolean
  readonly hasSload: boolean
  readonly selectors: ReadonlyArray<WhatsAbiSelectorEntry>
  readonly events: ReadonlyArray<WhatsAbiEventEntry>
  readonly source: "voltaire-whatsabi"
}

export interface KnownSignatureEntry {
  readonly selector: HexString
  readonly canonical: string
  readonly humanReadable: string
  readonly name: string
  readonly protocol: string
}

function bytesToHex(bytes: Uint8Array): HexString {
  let out = "0x"
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "")
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: ${hex}`)
  }
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function computeSelector(canonicalSignature: string): HexString {
  return bytesToHex(voltaireKeccakSelector(canonicalSignature))
}

export function computeEventTopic(canonicalSignature: string): Bytes32 {
  return bytesToHex(voltaireKeccakTopic(canonicalSignature))
}

export function padUint256Hex(value: bigint): Bytes32 {
  // An EVM word is exactly 256 bits. Wrap like the EVM does, so a sum or product that exceeds
  // 2^256 - 1 can never render as a 33-byte "word".
  return `0x${BigInt.asUintN(256, value).toString(16).padStart(64, "0")}`
}

export function deriveMappingSlot(keyAddress: EthAddress, baseSlot: bigint): Bytes32 {
  const preimage = encodeAbiParams(
    [
      { type: "address", name: "key" },
      { type: "uint256", name: "slot" },
    ],
    [keyAddress.toLowerCase(), baseSlot],
  )
  return bytesToHex(voltaireKeccakHash(preimage))
}

export function deriveNestedMappingSlot(
  outerAddress: EthAddress,
  innerAddress: EthAddress,
  baseSlot: bigint,
): Bytes32 {
  const outerSlot = deriveMappingSlot(outerAddress, baseSlot)
  const preimage = encodeAbiParams(
    [
      { type: "address", name: "key" },
      { type: "bytes32", name: "slot" },
    ],
    [innerAddress.toLowerCase(), outerSlot],
  )
  return bytesToHex(voltaireKeccakHash(preimage))
}

const RAW_SIGNATURES: ReadonlyArray<{
  readonly canonical: string
  readonly humanReadable: string
  readonly protocol: string
}> = [
  {
    canonical: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
    humanReadable:
      "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
    protocol: "Uniswap V3 SwapRouter02",
  },
  {
    canonical: "transfer(address,uint256)",
    humanReadable: "function transfer(address to, uint256 amount) returns (bool)",
    protocol: "ERC-20",
  },
  {
    canonical: "approve(address,uint256)",
    humanReadable: "function approve(address spender, uint256 amount) returns (bool)",
    protocol: "ERC-20",
  },
  {
    canonical: "transferFrom(address,address,uint256)",
    humanReadable: "function transferFrom(address from, address to, uint256 amount) returns (bool)",
    protocol: "ERC-20",
  },
  {
    canonical: "balanceOf(address)",
    humanReadable: "function balanceOf(address account) view returns (uint256)",
    protocol: "ERC-20",
  },
  {
    canonical: "allowance(address,address)",
    humanReadable: "function allowance(address owner, address spender) view returns (uint256)",
    protocol: "ERC-20",
  },
  {
    canonical: "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)",
    humanReadable:
      "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
    protocol: "EIP-2612 Permit",
  },
  {
    canonical: "deposit()",
    humanReadable: "function deposit() payable",
    protocol: "WETH9",
  },
  {
    canonical: "withdraw(uint256)",
    humanReadable: "function withdraw(uint256 wad)",
    protocol: "WETH9",
  },
  {
    canonical: "multicall(uint256,bytes[])",
    humanReadable: "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
    protocol: "Uniswap V3 SwapRouter02",
  },
  {
    canonical: "safeTransferFrom(address,address,uint256)",
    humanReadable: "function safeTransferFrom(address from, address to, uint256 tokenId)",
    protocol: "ERC-721",
  },
  {
    canonical: "setApprovalForAll(address,bool)",
    humanReadable: "function setApprovalForAll(address operator, bool approved)",
    protocol: "ERC-721 / ERC-1155",
  },
  {
    canonical: "tip(address,uint256)",
    humanReadable: "function tip(address recipient, uint256 minTipWei) payable",
    protocol: "Stax TipJar",
  },
  {
    canonical: "swap(address,uint256)",
    humanReadable: "function swap(address recipient, uint256 minUsdcOut) returns (uint256 usdcOut)",
    protocol: "Stax Dev Pool",
  },
  {
    canonical: "increment()",
    humanReadable: "function increment() returns (uint256)",
    protocol: "Stax Dev Counter",
  },
  {
    canonical: "pinRelease(bytes32,bytes32)",
    humanReadable: "function pinRelease(bytes32 appId, bytes32 sriDigest)",
    protocol: "Stax AppEntrypoint",
  },
]

export const KNOWN_FUNCTION_SIGNATURES: ReadonlyMap<HexString, KnownSignatureEntry> = new Map(
  RAW_SIGNATURES.map((entry) => {
    const selector = computeSelector(entry.canonical)
    const name = entry.canonical.slice(0, entry.canonical.indexOf("("))
    return [selector.toLowerCase(), { ...entry, selector: selector.toLowerCase(), name }]
  }),
)

const RAW_EVENT_SIGNATURES: ReadonlyArray<string> = [
  "Transfer(address,address,uint256)",
  "Approval(address,address,uint256)",
  "Swap(address,address,int256,int256,uint160,uint128,int24)",
  "Swap(address,address,int256,int256,uint256,uint256)",
  "Incremented(address,uint256)",
  "Deposit(address,uint256)",
  "Withdrawal(address,uint256)",
  "ApprovalForAll(address,address,bool)",
  "TipReceived(address,address,uint256)",
  "ReleasePinned(bytes32,bytes32)",
]

export const KNOWN_EVENT_TOPICS: ReadonlyMap<Bytes32, string> = new Map(
  RAW_EVENT_SIGNATURES.map((sig) => [computeEventTopic(sig).toLowerCase(), sig]),
)

interface EvmInstruction {
  readonly pc: number
  readonly opcode: number
  readonly immediate?: Uint8Array
}

function scanEvmOpcodes(bytecode: Uint8Array): Array<EvmInstruction> {
  const out: Array<EvmInstruction> = []
  let pc = 0
  while (pc < bytecode.length) {
    const opcode = bytecode[pc]!
    if (opcode >= 0x60 && opcode <= 0x7f) {
      const pushBytes = opcode - 0x5f
      const immediate = bytecode.slice(pc + 1, Math.min(bytecode.length, pc + 1 + pushBytes))
      out.push({ pc, opcode, immediate })
      pc += 1 + pushBytes
    } else {
      out.push({ pc, opcode })
      pc += 1
    }
  }
  return out
}

// Optimized code may compute the event payload between PUSH32 and LOG. Allow
// more instructions for known topics, keeping both heuristic scans bounded.
const EVENT_LOG_WINDOW = 20
const KNOWN_EVENT_LOG_WINDOW = 256

function jumpTargetIndex(
  push: EvmInstruction | undefined,
  jumpDests: ReadonlyMap<number, number>,
): number | undefined {
  if (!push?.immediate || push.immediate.length > 4) return undefined
  return jumpDests.get(push.immediate.reduce((acc, byte) => acc * 256 + byte, 0))
}

/** Matches `PUSH0 DUP1 REVERT` and its equivalents, with an optional leading `JUMPDEST`. */
function revertsImmediately(instructions: ReadonlyArray<EvmInstruction>, index: number): boolean {
  const start = instructions[index]?.opcode === 0x5b ? index + 1 : index
  const pushesZero = (inst?: EvmInstruction) =>
    inst?.opcode === 0x5f || (inst?.opcode === 0x60 && inst.immediate?.[0] === 0)
  return (
    pushesZero(instructions[start]) &&
    (instructions[start + 1]?.opcode === 0x80 || pushesZero(instructions[start + 1])) &&
    instructions[start + 2]?.opcode === 0xfd
  )
}

/** True when the function body at `entry` starts by reverting on a non-zero `CALLVALUE`. */
function hasCallValueGuard(
  instructions: ReadonlyArray<EvmInstruction>,
  jumpDests: ReadonlyMap<number, number>,
  entry: number,
): boolean {
  let i = instructions[entry]?.opcode === 0x5b ? entry + 1 : entry
  if (instructions[i]?.opcode !== 0x34) return false
  i += 1
  if (instructions[i]?.opcode === 0x80) i += 1
  const skipsRevert = instructions[i]?.opcode === 0x15
  if (skipsRevert) i += 1
  if (instructions[i + 1]?.opcode !== 0x57) return false
  const target = jumpTargetIndex(instructions[i], jumpDests)
  return target !== undefined && revertsImmediately(instructions, skipsRevert ? i + 2 : target)
}

/**
 * Matches a selector comparison whose `PUSH4` is at `index`. `entry` is the instruction index of
 * the function body, or undefined when the jump target cannot be resolved.
 */
function matchDispatch(
  instructions: ReadonlyArray<EvmInstruction>,
  jumpDests: ReadonlyMap<number, number>,
  index: number,
): { readonly entry: number | undefined } | undefined {
  // `PUSH4 SUB PUSH JUMPI` jumps away on a mismatch, so the function body follows directly.
  if (
    instructions[index + 1]?.opcode === 0x03 &&
    jumpTargetIndex(instructions[index + 2], jumpDests) !== undefined &&
    instructions[index + 3]?.opcode === 0x57 &&
    instructions[index + 4] !== undefined
  ) {
    return { entry: index + 4 }
  }
  for (let j = index + 1; j < Math.min(index + 5, instructions.length); j += 1) {
    if (instructions[j]!.opcode !== 0x14) continue
    const jumps = instructions[j + 2]?.opcode === 0x57
    return { entry: jumps ? jumpTargetIndex(instructions[j + 1], jumpDests) : undefined }
  }
  return undefined
}

export function extractWhatsAbi(bytecodeHex: HexString): WhatsAbiReport {
  const clean = bytecodeHex.trim().toLowerCase()
  if (!clean || clean === "0x" || clean.length < 4) {
    return {
      bytecodeBytes: 0,
      selectorCount: 0,
      eventCount: 0,
      hasSstore: false,
      hasSload: false,
      selectors: [],
      events: [],
      source: "voltaire-whatsabi",
    }
  }

  const bc = hexToBytes(clean)
  const instructions = scanEvmOpcodes(bc)
  const jumpDests = new Map<number, number>()
  instructions.forEach((inst, index) => {
    if (inst.opcode === 0x5b) jumpDests.set(inst.pc, index)
  })
  const hasSstore = instructions.some((i) => i.opcode === 0x55)
  const hasSload = instructions.some((i) => i.opcode === 0x54)
  const hasReturn = instructions.some((i) => i.opcode === 0xf3)

  let hasGlobalPayabilityGuard = false
  for (let i = 0; i < Math.min(20, instructions.length); i += 1) {
    // A guard beyond the first branch might belong to one selector only.
    const op = instructions[i]!.opcode
    if (op === 0x56 || op === 0x57) break
    if (op === 0x34 && hasCallValueGuard(instructions, jumpDests, i)) {
      hasGlobalPayabilityGuard = true
      break
    }
  }

  const selectorSet = new Set<string>()
  const eventSet = new Set<string>()
  const selectors: Array<WhatsAbiSelectorEntry> = []
  const events: Array<WhatsAbiEventEntry> = []

  for (let i = 0; i < instructions.length; i += 1) {
    const inst = instructions[i]!
    if (inst.opcode === 0x63 && inst.immediate && inst.immediate.length === 4) {
      const dispatch = matchDispatch(instructions, jumpDests, i)
      if (dispatch) {
        const sel = bytesToHex(inst.immediate).toLowerCase()
        if (!selectorSet.has(sel)) {
          selectorSet.add(sel)
          const known = KNOWN_FUNCTION_SIGNATURES.get(sel)
          const guarded =
            hasGlobalPayabilityGuard ||
            (dispatch.entry !== undefined && hasCallValueGuard(instructions, jumpDests, dispatch.entry))
          const payable = !guarded
          const stateMutability = payable
            ? dispatch.entry === undefined
              ? "unknown"
              : "payable"
            : hasSstore
              ? "nonpayable"
              : hasSload
                ? "view"
                : hasReturn
                  ? "pure"
                  : "nonpayable"
          selectors.push({
            selector: sel,
            signature: known?.canonical ?? null,
            functionName: known?.name ?? null,
            stateMutability,
            payable,
          })
        }
      }
    }
    if (inst.opcode === 0x7f && inst.immediate && inst.immediate.length === 32) {
      const topic0 = bytesToHex(inst.immediate).toLowerCase()
      if (!eventSet.has(topic0)) {
        const scanWindow = KNOWN_EVENT_TOPICS.has(topic0) ? KNOWN_EVENT_LOG_WINDOW : EVENT_LOG_WINDOW
        for (let j = i + 1; j < Math.min(i + scanWindow, instructions.length); j += 1) {
          const op = instructions[j]!.opcode
          if (op >= 0xa0 && op <= 0xa4) {
            eventSet.add(topic0)
            const sig = KNOWN_EVENT_TOPICS.get(topic0) ?? null
            events.push({
              topic0,
              signature: sig,
              eventName: sig ? sig.slice(0, sig.indexOf("(")) : null,
            })
            break
          }
          if (op === 0xf3 || op === 0xfd || op === 0x00) break
        }
      }
    }
  }

  return {
    bytecodeBytes: bc.length,
    selectorCount: selectors.length,
    eventCount: events.length,
    hasSstore,
    hasSload,
    selectors,
    events,
    source: "voltaire-whatsabi",
  }
}

interface AmountToken {
  readonly symbol: string
  readonly decimals: number
}

/** Base tokens whose decimals are known, used to label swap amounts. */
const BASE_AMOUNT_TOKENS: ReadonlyMap<string, AmountToken> = new Map([
  [BASE_WETH_ADDRESS.toLowerCase(), { symbol: "WETH", decimals: 18 }],
  [BASE_USDC_ADDRESS.toLowerCase(), { symbol: "USDC", decimals: 6 }],
])

/**
 * Finds the token an amount parameter is denominated in from the `tokenIn` or `tokenOut` parameter
 * next to it. Returns undefined when the calldata does not name a token with known decimals.
 */
function resolveAmountToken(
  params: ReadonlyArray<AbiParamSpec>,
  values: ReadonlyArray<unknown>,
  paramName: string | undefined,
  chainId: number,
): AmountToken | undefined {
  if (chainId !== 8453) return undefined
  const tokenParam =
    paramName === "amountIn" ? "tokenIn" : paramName === "amountOutMinimum" ? "tokenOut" : undefined
  if (tokenParam === undefined) return undefined
  const token = values[params.findIndex((p) => p.type === "address" && p.name === tokenParam)]
  return typeof token === "string" ? BASE_AMOUNT_TOKENS.get(token.toLowerCase()) : undefined
}

function formatParamValue(
  type: string,
  raw: unknown,
  chainId = 8453,
  paramName = "",
  amountToken?: AmountToken,
): { value: string; display?: string } {
  if (typeof raw === "bigint") {
    const str = raw.toString(10)
    if (raw === (1n << 256n) - 1n) {
      return { value: str, display: "MAX_UINT256 (unlimited)" }
    }
    if (type === "uint24" && (raw === 100n || raw === 500n || raw === 3000n || raw === 10000n)) {
      return { value: str, display: `${Number(raw) / 10_000}% pool fee` }
    }
    if (paramName === "sqrtPriceLimitX96" && raw === 0n) {
      return { value: str, display: "0 (no limit)" }
    }
    if (amountToken && raw >= 10n ** BigInt(amountToken.decimals - 6)) {
      return { value: str, display: `${formatTokenUnits(raw, amountToken.decimals, 6)} ${amountToken.symbol}` }
    }
    return { value: str }
  }
  if (typeof raw === "string") {
    if (type === "address" && /^0x[0-9a-fA-F]{40}$/.test(raw)) {
      const contract = resolveIndexedContract(raw, chainId)
      const token = resolveIndexedToken(raw, chainId)
      if (token.verified) return { value: raw, display: `${token.symbol} (${token.name})` }
      if (contract) return { value: raw, display: contract.name }
      return { value: raw }
    }
    return { value: raw }
  }
  if (raw instanceof Uint8Array) {
    return { value: bytesToHex(raw) }
  }
  if (typeof raw === "boolean" || typeof raw === "number") {
    return { value: String(raw) }
  }
  if (Array.isArray(raw)) {
    return {
      value: JSON.stringify(raw, (_k, v) =>
        typeof v === "bigint" ? v.toString(10) : v instanceof Uint8Array ? bytesToHex(v) : v,
      ),
    }
  }
  return { value: String(raw) }
}

interface AbiParamSpec {
  readonly type: string
  readonly name?: string
  readonly components?: ReadonlyArray<AbiParamSpec>
}

interface ParsedFnSig {
  readonly name: string
  readonly inputs: ReadonlyArray<AbiParamSpec>
  readonly canonical: string
}

const DATA_LOC_SET = new Set(["memory", "calldata", "storage"])

function splitTopLevelCommas(input: string): Array<string> {
  const parts: Array<string> = []
  let depth = 0
  let cur = ""
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (ch === "(" || ch === "[") depth += 1
    else if (ch === ")" || ch === "]") depth -= 1
    if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim())
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function normalizeElementaryType(raw: string): string {
  if (raw === "uint") return "uint256"
  if (raw === "int") return "int256"
  return raw
}

function parseParamSpec(raw: string): AbiParamSpec {
  const trimmed = raw.trim()
  if (trimmed.startsWith("(")) {
    let depth = 0
    let closeIdx = -1
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!
      if (ch === "(") depth += 1
      else if (ch === ")") {
        depth -= 1
        if (depth === 0) {
          closeIdx = i
          break
        }
      }
    }
    if (closeIdx < 0) throw new Error(`Unclosed tuple in ABI signature: ${raw}`)
    const inner = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1).trim()
    const components = splitTopLevelCommas(inner).map(parseParamSpec)
    const arrayMatch = rest.match(/^((?:\[\d*\])+)(.*)$/)
    const suffix = arrayMatch ? arrayMatch[1]! : ""
    const tailTokens = (arrayMatch ? arrayMatch[2]! : rest)
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0 && !DATA_LOC_SET.has(t))
    const name = tailTokens.at(-1)
    return {
      type: `tuple${suffix}`,
      components,
      ...(name ? { name } : {}),
    }
  }
  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0 && !DATA_LOC_SET.has(t))
  const rawType = tokens[0] ?? ""
  const baseMatch = rawType.match(/^([a-zA-Z0-9]+)(.*)$/)
  const baseType = baseMatch ? normalizeElementaryType(baseMatch[1]!) + baseMatch[2]! : rawType
  const name = tokens.length > 1 ? tokens[tokens.length - 1] : undefined
  return {
    type: baseType,
    ...(name ? { name } : {}),
  }
}

function canonicalParamType(param: AbiParamSpec): string {
  if (param.type.startsWith("tuple") && param.components) {
    const suffix = param.type.slice(5)
    return `(${param.components.map(canonicalParamType).join(",")})${suffix}`
  }
  return param.type
}

function parseHumanFunctionSignature(signature: string): ParsedFnSig {
  let clean = signature.trim()
  if (/^function\s+/i.test(clean)) clean = clean.replace(/^function\s+/i, "").trim()
  const openIdx = clean.indexOf("(")
  if (openIdx <= 0) throw new Error(`Invalid function signature: ${signature}`)
  const name = clean.slice(0, openIdx).trim()
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
    throw new Error(`Invalid function name in signature: ${signature}`)
  }
  let depth = 0
  let closeIdx = -1
  for (let i = openIdx; i < clean.length; i += 1) {
    const ch = clean[i]!
    if (ch === "(") depth += 1
    else if (ch === ")") {
      depth -= 1
      if (depth === 0) {
        closeIdx = i
        break
      }
    }
  }
  if (closeIdx < 0) throw new Error(`Unclosed parameter list in signature: ${signature}`)
  const body = clean.slice(openIdx + 1, closeIdx).trim()
  const inputs = body.length === 0 ? [] : splitTopLevelCommas(body).map(parseParamSpec)
  const canonical = `${name}(${inputs.map(canonicalParamType).join(",")})`
  return { name, inputs, canonical }
}

function isDynamicAbiType(param: AbiParamSpec): boolean {
  const t = param.type
  if (t === "bytes" || t === "string") return true
  if (t.endsWith("[]")) return true
  const fixedArr = t.match(/^(.+)\[(\d+)\]$/)
  if (fixedArr) {
    return isDynamicAbiType({
      type: fixedArr[1]!,
      ...(param.components ? { components: param.components } : {}),
    })
  }
  if (t === "tuple" && param.components) {
    return param.components.some(isDynamicAbiType)
  }
  return false
}

function concatBytes(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function encodeWordUint(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) {
    throw new Error(`uint256 out of range: ${value.toString()}`)
  }
  return hexToBytes(`0x${value.toString(16).padStart(64, "0")}`)
}

/** Largest dynamic or fixed array length the decoder accepts. */
const MAX_ABI_ARRAY_LENGTH = 4096

/**
 * Parses the bit width of a `uintN` / `intN` type. Solidity allows 8..256 in steps of 8.
 * Rejecting anything else keeps `1n << BigInt(bits)` bounded: a signature such as
 * `uint1000000000` would otherwise allocate a gigabit integer.
 */
function abiIntegerBits(type: string, prefix: "uint" | "int"): number {
  const suffix = type.slice(prefix.length)
  if (suffix === "") return 256
  if (!/^[1-9][0-9]{0,2}$/.test(suffix)) throw new Error(`Unsupported Solidity ABI type: ${type}`)
  const bits = Number.parseInt(suffix, 10)
  if (bits < 8 || bits > 256 || bits % 8 !== 0) throw new Error(`Unsupported Solidity ABI type: ${type}`)
  return bits
}

/**
 * Work budget for one decode. Canonical ABI data never aliases, so the number of decoded
 * values is bounded by the calldata size. Hostile calldata can point every nested array at the
 * same bytes: 9.5 KB decoded as `uint256[][][]` used to expand to 16.7 million values and
 * block the caller for about 20 seconds. The budget makes that fail fast.
 */
interface AbiDecodeBudget {
  remaining: number
  /** Bytes that `string` and `bytes` values may still copy out of the calldata. */
  remainingBytes: number
}

function makeAbiDecodeBudget(byteLength: number): AbiDecodeBudget {
  // Canonical data copies each byte at most once. Aliased `bytes[]` elements that all point at
  // one blob used to turn 12 KB of calldata into 11 MB of output. Allow 2x for slack.
  return { remaining: 1024 + Math.ceil(byteLength / 16), remainingBytes: 1024 + byteLength * 2 }
}

/** Returns `bytes[start, start + length)` or throws when the range is out of bounds or over budget. */
function readAbiBytes(bytes: Uint8Array, start: number, length: number, budget: AbiDecodeBudget): Uint8Array {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0) {
    throw new Error("ABI calldata truncated")
  }
  if (start + length > bytes.length) throw new Error("ABI calldata truncated")
  budget.remainingBytes -= length
  if (budget.remainingBytes < 0) {
    throw new Error("ABI calldata exceeds the decode work budget for its size")
  }
  return bytes.slice(start, start + length)
}

function spendAbiDecodeBudget(budget: AbiDecodeBudget): void {
  budget.remaining -= 1
  if (budget.remaining < 0) {
    throw new Error("ABI calldata exceeds the decode work budget for its size")
  }
}

function encodeWordInt(value: bigint, bits: number): Uint8Array {
  const min = -(1n << BigInt(bits - 1))
  const max = (1n << BigInt(bits - 1)) - 1n
  if (value < min || value > max) {
    throw new Error(`int${bits} out of range: ${value.toString()}`)
  }
  const masked = value < 0n ? (1n << 256n) + value : value
  return hexToBytes(`0x${masked.toString(16).padStart(64, "0")}`)
}

function encodePaddedBytes(raw: Uint8Array): Uint8Array {
  const paddedLen = Math.ceil(raw.length / 32) * 32
  const out = new Uint8Array(32 + paddedLen)
  out.set(encodeWordUint(BigInt(raw.length)), 0)
  out.set(raw, 32)
  return out
}

const utf8Enc = new TextEncoder()
// `ignoreBOM: true` keeps a leading U+FEFF: a Solidity string is arbitrary bytes, not a text file.
const utf8Dec = new TextDecoder("utf-8", { ignoreBOM: true })

function encodeAbiValue(param: AbiParamSpec, value: unknown): Uint8Array {
  const t = param.type
  if (t.endsWith("[]")) {
    const elemParam: AbiParamSpec = {
      type: t.slice(0, -2),
      ...(param.components ? { components: param.components } : {}),
    }
    const items = Array.isArray(value) ? value : []
    const encodedElems = encodeAbiParams(
      items.map(() => elemParam),
      items,
    )
    return concatBytes([encodeWordUint(BigInt(items.length)), encodedElems])
  }
  const fixedArr = t.match(/^(.+)\[(\d+)\]$/)
  if (fixedArr) {
    const elemParam: AbiParamSpec = {
      type: fixedArr[1]!,
      ...(param.components ? { components: param.components } : {}),
    }
    const len = Number.parseInt(fixedArr[2]!, 10)
    const items = Array.isArray(value) ? value : []
    if (items.length !== len) throw new Error(`Expected ${len} elements for ${t}`)
    return encodeAbiParams(
      Array.from({ length: len }, () => elemParam),
      items,
    )
  }
  if (t === "tuple" && param.components) {
    const vals = Array.isArray(value)
      ? value
      : param.components.map((c, idx) => {
          const obj = value as Record<string, unknown>
          return c.name && c.name in obj ? obj[c.name] : obj[String(idx)]
        })
    return encodeAbiParams(param.components, vals)
  }
  if (t === "address") {
    const clean = String(value).trim().toLowerCase().replace(/^0x/, "")
    if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`Invalid address: ${String(value)}`)
    return hexToBytes(`0x${clean.padStart(64, "0")}`)
  }
  if (t === "bool") {
    return encodeWordUint(value ? 1n : 0n)
  }
  if (t.startsWith("uint")) {
    const bits = abiIntegerBits(t, "uint")
    const v = typeof value === "bigint" ? value : BigInt(String(value))
    if (v < 0n || v >= 1n << BigInt(bits)) throw new Error(`${t} out of range: ${v.toString()}`)
    return encodeWordUint(v)
  }
  if (t.startsWith("int")) {
    const bits = abiIntegerBits(t, "int")
    const v = typeof value === "bigint" ? value : BigInt(String(value))
    return encodeWordInt(v, bits)
  }
  if (t === "string") {
    return encodePaddedBytes(utf8Enc.encode(String(value)))
  }
  if (t === "bytes") {
    const raw = value instanceof Uint8Array ? value : hexToBytes(String(value))
    return encodePaddedBytes(raw)
  }
  const fixedBytes = t.match(/^bytes(\d+)$/)
  if (fixedBytes) {
    const size = Number.parseInt(fixedBytes[1]!, 10)
    const raw = value instanceof Uint8Array ? value : hexToBytes(String(value))
    if (raw.length > size) throw new Error(`${t} expects at most ${size} bytes`)
    const word = new Uint8Array(32)
    word.set(raw, 0)
    return word
  }
  throw new Error(`Unsupported Solidity ABI type: ${t}`)
}

function encodeAbiParams(params: ReadonlyArray<AbiParamSpec>, values: ReadonlyArray<unknown>): Uint8Array {
  const headParts: Array<Uint8Array> = []
  const tailParts: Array<Uint8Array> = []
  const dynamicIndices: Array<{ readonly headIdx: number; readonly tailIdx: number }> = []
  let headSize = 0

  for (let i = 0; i < params.length; i += 1) {
    const p = params[i]!
    const encoded = encodeAbiValue(p, values[i])
    if (isDynamicAbiType(p)) {
      dynamicIndices.push({ headIdx: headParts.length, tailIdx: tailParts.length })
      headParts.push(new Uint8Array(32))
      tailParts.push(encoded)
      headSize += 32
    } else {
      headParts.push(encoded)
      headSize += encoded.length
    }
  }

  let tailOffset = headSize
  for (const { headIdx, tailIdx } of dynamicIndices) {
    headParts[headIdx] = encodeWordUint(BigInt(tailOffset))
    tailOffset += tailParts[tailIdx]!.length
  }

  return concatBytes([...headParts, ...tailParts])
}

function readWordUint(bytes: Uint8Array, offset: number): bigint {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 32 > bytes.length) {
    throw new Error("ABI calldata truncated")
  }
  let hex = ""
  for (let i = 0; i < 32; i += 1) {
    hex += bytes[offset + i]!.toString(16).padStart(2, "0")
  }
  return BigInt(`0x${hex}`)
}

function staticByteLength(param: AbiParamSpec): number {
  const t = param.type
  if (t === "tuple" && param.components) {
    return param.components.reduce((acc, c) => acc + staticByteLength(c), 0)
  }
  const fixedArr = t.match(/^(.+)\[(\d+)\]$/)
  if (fixedArr) {
    const elemLen = staticByteLength({
      type: fixedArr[1]!,
      ...(param.components ? { components: param.components } : {}),
    })
    return elemLen * Number.parseInt(fixedArr[2]!, 10)
  }
  return 32
}

function decodeAbiValue(
  param: AbiParamSpec,
  bytes: Uint8Array,
  offset: number,
  budget: AbiDecodeBudget,
): unknown {
  spendAbiDecodeBudget(budget)
  const t = param.type
  if (t.endsWith("[]")) {
    const elemParam: AbiParamSpec = {
      type: t.slice(0, -2),
      ...(param.components ? { components: param.components } : {}),
    }
    const len = Number(readWordUint(bytes, offset))
    if (len > MAX_ABI_ARRAY_LENGTH) throw new Error(`ABI array too large: ${len}`)
    return decodeAbiParams(
      Array.from({ length: len }, () => elemParam),
      bytes,
      offset + 32,
      budget,
    )
  }
  const fixedArr = t.match(/^(.+)\[(\d+)\]$/)
  if (fixedArr) {
    const elemParam: AbiParamSpec = {
      type: fixedArr[1]!,
      ...(param.components ? { components: param.components } : {}),
    }
    const len = Number.parseInt(fixedArr[2]!, 10)
    // The length comes from the caller-supplied signature. Bound it before allocating.
    if (!Number.isSafeInteger(len) || len > MAX_ABI_ARRAY_LENGTH) {
      throw new Error(`ABI array too large: ${fixedArr[2]!}`)
    }
    return decodeAbiParams(
      Array.from({ length: len }, () => elemParam),
      bytes,
      offset,
      budget,
    )
  }
  if (t === "tuple" && param.components) {
    return decodeAbiParams(param.components, bytes, offset, budget)
  }
  if (t === "address") {
    // Read the whole word so that truncated calldata fails instead of yielding a short address.
    return bytesToHex(readAbiBytes(bytes, offset, 32, budget).slice(12))
  }
  if (t === "bool") {
    return readWordUint(bytes, offset) !== 0n
  }
  if (t.startsWith("uint")) {
    abiIntegerBits(t, "uint")
    return readWordUint(bytes, offset)
  }
  if (t.startsWith("int")) {
    const bits = abiIntegerBits(t, "int")
    const raw = readWordUint(bytes, offset)
    const signBit = 1n << BigInt(bits - 1)
    return raw >= signBit ? raw - (1n << 256n) : raw
  }
  if (t === "string") {
    const len = Number(readWordUint(bytes, offset))
    return utf8Dec.decode(readAbiBytes(bytes, offset + 32, len, budget))
  }
  if (t === "bytes") {
    const len = Number(readWordUint(bytes, offset))
    return readAbiBytes(bytes, offset + 32, len, budget)
  }
  const fixedBytes = t.match(/^bytes(\d+)$/)
  if (fixedBytes) {
    const size = Number.parseInt(fixedBytes[1]!, 10)
    if (size < 1 || size > 32) throw new Error(`Unsupported Solidity ABI type: ${t}`)
    return readAbiBytes(bytes, offset, 32, budget).slice(0, size)
  }
  return bytesToHex(readAbiBytes(bytes, offset, 32, budget))
}

function decodeAbiParams(
  params: ReadonlyArray<AbiParamSpec>,
  bytes: Uint8Array,
  baseOffset = 0,
  budget: AbiDecodeBudget = makeAbiDecodeBudget(bytes.length),
): Array<unknown> {
  const results: Array<unknown> = []
  let cursor = baseOffset
  for (const p of params) {
    if (isDynamicAbiType(p)) {
      const relOffset = Number(readWordUint(bytes, cursor))
      results.push(decodeAbiValue(p, bytes, baseOffset + relOffset, budget))
      cursor += 32
    } else {
      results.push(decodeAbiValue(p, bytes, cursor, budget))
      cursor += staticByteLength(p)
    }
  }
  return results
}

function coerceAbiArg(param: AbiParamSpec, raw: unknown): unknown {
  const t = param.type
  if (raw === undefined || raw === null) throw new Error(`Missing value for ABI type ${t}`)
  if (t === "tuple" && param.components) {
    if (Array.isArray(raw)) {
      if (raw.length !== param.components.length) {
        throw new Error(`Tuple argument expects ${param.components.length} values, got ${raw.length}`)
      }
      return param.components.map((comp, idx) => coerceAbiArg(comp, raw[idx]))
    }
    if (typeof raw === "object") {
      const obj = raw as Record<string, unknown>
      return param.components.map((comp, idx) =>
        coerceAbiArg(comp, comp.name && Object.hasOwn(obj, comp.name) ? obj[comp.name] : obj[String(idx)]),
      )
    }
    throw new Error("Tuple argument must be an array or JSON object")
  }
  if (t.endsWith("[]")) {
    const innerType = t.slice(0, -2)
    const arr: unknown = Array.isArray(raw) ? raw : typeof raw === "string" ? JSON.parse(raw) : undefined
    if (!Array.isArray(arr)) throw new Error(`${t} argument must be an array`)
    return arr.map((item: unknown) =>
      coerceAbiArg({ type: innerType, ...(param.components ? { components: param.components } : {}) }, item),
    )
  }
  const fixedArray = t.match(/^(.+)\[(\d+)\]$/)
  if (fixedArray) {
    const innerType = fixedArray[1]!
    const expected = Number.parseInt(fixedArray[2]!, 10)
    const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? JSON.parse(raw) : undefined
    if (!Array.isArray(arr) || arr.length !== expected) {
      throw new Error(`${t} argument must be an array of exactly ${expected} items`)
    }
    return arr.map((item: unknown) =>
      coerceAbiArg({ type: innerType, ...(param.components ? { components: param.components } : {}) }, item),
    )
  }
  const isBytesType = t === "bytes" || /^bytes\d+$/.test(t)
  if (typeof raw === "object" && !(isBytesType && raw instanceof Uint8Array)) {
    throw new Error(`${t} argument must be a scalar value`)
  }
  if (t.startsWith("uint") || t.startsWith("int")) {
    if (typeof raw === "bigint") return raw
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw)) throw new Error(`${t} expects a safe integer, bigint, or integer string`)
      return BigInt(raw)
    }
    const s = String(raw).trim()
    if (!s) throw new Error(`${t} argument must not be empty`)
    if (s.toUpperCase() === "MAX_UINT256") return (1n << 256n) - 1n
    return BigInt(s)
  }
  if (t === "bool") {
    if (typeof raw === "boolean") return raw
    const s = String(raw).trim().toLowerCase()
    if (s === "true" || s === "1") return true
    if (s === "false" || s === "0") return false
    throw new Error(`Invalid bool argument: ${String(raw)}`)
  }
  if (t === "address") {
    const s = String(raw).trim()
    if (!/^0x[0-9a-fA-F]{40}$/.test(s)) throw new Error(`Invalid address argument: ${s}`)
    return s
  }
  if (isBytesType) {
    if (raw instanceof Uint8Array) return raw
    const s = String(raw).trim()
    return s.startsWith("0x") ? s : `0x${s}`
  }
  return String(raw)
}

/**
 * Encode exactly one argument per input. Use bigint or integer strings for
 * large amounts. Booleans accept true, false, 1 and 0, including their strings.
 */
export function encodeCalldataAuto(
  signature: string,
  args: ReadonlyArray<unknown>,
): { readonly selector: HexString; readonly calldata: HexString; readonly functionName: string } {
  const fnItem = parseHumanFunctionSignature(signature)
  if (args.length !== fnItem.inputs.length) {
    throw new Error(`${fnItem.canonical} expects ${fnItem.inputs.length} argument(s), got ${args.length}`)
  }
  const coerced = fnItem.inputs.map((input, idx) => coerceAbiArg(input, args[idx]))
  const selectorBytes = voltaireKeccakSelector(fnItem.canonical)
  const encodedParams = encodeAbiParams(fnItem.inputs, coerced)
  const calldata = bytesToHex(concatBytes([selectorBytes, encodedParams]))
  return {
    selector: bytesToHex(selectorBytes).toLowerCase(),
    calldata,
    functionName: fnItem.name,
  }
}

export function encodeUniswapV3ExactInputSingle(params: {
  readonly tokenIn: EthAddress
  readonly tokenOut: EthAddress
  readonly fee: number
  readonly recipient: EthAddress
  readonly amountIn: bigint
  readonly amountOutMinimum: bigint
  readonly sqrtPriceLimitX96?: bigint
}): HexString {
  const known = KNOWN_FUNCTION_SIGNATURES.get("0x04e45aaf")!
  const encoded = encodeCalldataAuto(known.humanReadable, [
    [
      params.tokenIn,
      params.tokenOut,
      BigInt(params.fee),
      params.recipient,
      params.amountIn,
      params.amountOutMinimum,
      params.sqrtPriceLimitX96 ?? 0n,
    ],
  ])
  return encoded.calldata
}

export function decodeCalldataAuto(
  calldataHex: HexString,
  options?: {
    readonly signature?: string
    readonly bytecode?: HexString
    readonly chainId?: number
  },
): DecodedCalldataResult {
  const clean = calldataHex.trim().toLowerCase()
  const chainId = options?.chainId ?? 8453
  if (!clean || clean === "0x" || clean.length < 10) {
    return {
      selector: "0x",
      functionName: "transferETH",
      signature: "receive() payable",
      abiSource: "known-abi",
      params: [],
      rawCalldata: clean || "0x",
    }
  }

  const selector = clean.slice(0, 10)
  const bytes = hexToBytes(clean)

  const tryDecodeWithHumanSig = (
    humanSig: string,
    canonicalSig: string,
    source: DecodedCalldataResult["abiSource"],
  ): DecodedCalldataResult | null => {
    try {
      const fnItem = parseHumanFunctionSignature(humanSig)
      const expectedSel = bytesToHex(voltaireKeccakSelector(fnItem.canonical)).toLowerCase()
      if (expectedSel !== selector) return null
      const decodedArgs = decodeAbiParams(fnItem.inputs, bytes, 4)
      const params: Array<DecodedAbiParam> = []
      const inputs = fnItem.inputs
      for (let i = 0; i < inputs.length; i += 1) {
        const inp = inputs[i]!
        const val = decodedArgs[i]
        if (inp.type === "tuple" && inp.components && Array.isArray(val)) {
          for (let j = 0; j < inp.components.length; j += 1) {
            const comp = inp.components[j]!
            const amountToken = resolveAmountToken(inp.components, val, comp.name, chainId)
            const formatted = formatParamValue(comp.type, val[j], chainId, comp.name, amountToken)
            params.push({
              name: comp.name ? `${inp.name ? `${inp.name}.` : ""}${comp.name}` : `arg${i}[${j}]`,
              type: comp.type,
              value: formatted.value,
              ...(formatted.display !== undefined ? { display: formatted.display } : {}),
            })
          }
        } else {
          const amountToken = resolveAmountToken(inputs, decodedArgs, inp.name, chainId)
          const formatted = formatParamValue(inp.type, val, chainId, inp.name, amountToken)
          params.push({
            name: inp.name || `arg${i}`,
            type: inp.type,
            value: formatted.value,
            ...(formatted.display !== undefined ? { display: formatted.display } : {}),
          })
        }
      }
      return {
        selector,
        functionName: fnItem.name,
        signature: canonicalSig || fnItem.canonical,
        abiSource: source,
        params,
        rawCalldata: clean,
      }
    } catch {
      return null
    }
  }

  if (options?.signature && options.signature.trim().length > 0) {
    const res = tryDecodeWithHumanSig(options.signature, options.signature.trim(), "user-signature")
    if (res) return res
  }

  const known = KNOWN_FUNCTION_SIGNATURES.get(selector)
  if (known) {
    const res = tryDecodeWithHumanSig(known.humanReadable, known.canonical, "known-abi")
    if (res) return res
  }

  // WhatsABI fallback: check bytecode for selector + try 32-byte word inspection
  let abiSource: DecodedCalldataResult["abiSource"] = "raw-words"
  let matchedName = `selector_${selector.slice(2)}`
  let matchedSig = `${matchedName}(bytes)`

  if (options?.bytecode && options.bytecode.length > 2) {
    const report = extractWhatsAbi(options.bytecode)
    const hit = report.selectors.find((s) => s.selector === selector)
    if (hit) {
      abiSource = "whatsabi-bytecode"
      if (hit.signature && hit.functionName) {
        const hitKnown = KNOWN_FUNCTION_SIGNATURES.get(hit.selector)
        if (hitKnown) {
          const res = tryDecodeWithHumanSig(hitKnown.humanReadable, hitKnown.canonical, "whatsabi-bytecode")
          if (res) return res
        }
        matchedName = hit.functionName
        matchedSig = hit.signature
      } else {
        matchedSig = `${matchedName}(...) [${hit.stateMutability}]`
      }
    }
  }

  const dataHex = clean.slice(10)
  const words: Array<DecodedAbiParam> = []
  for (let offset = 0; offset < dataHex.length; offset += 64) {
    const chunk = dataHex.slice(offset, offset + 64)
    if (chunk.length === 0) continue
    const padded = chunk.padEnd(64, "0")
    const wordIdx = offset / 64
    const maybeAddr = padded.startsWith("000000000000000000000000") && !/^0+$/.test(padded)
    const asBig = BigInt(`0x${padded}`)
    const display = maybeAddr
      ? `0x${padded.slice(24)}`
      : asBig <= 10n ** 30n
        ? asBig.toString(10)
        : undefined
    words.push({
      name: `word[${wordIdx}]`,
      type: maybeAddr ? "bytes32 (address?)" : "bytes32",
      value: `0x${padded}`,
      ...(display !== undefined ? { display } : {}),
    })
  }

  return {
    selector,
    functionName: matchedName,
    signature: matchedSig,
    abiSource,
    params: words,
    rawCalldata: clean,
  }
}
