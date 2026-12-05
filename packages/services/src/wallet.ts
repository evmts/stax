import { Context, Effect, Layer } from "effect"
import {
  PersonOnlyViolationError,
  SimulationRequiredError,
  type Bytes32,
  type EthAddress,
  type HexString,
  type InvocationTrigger,
} from "@stax/core"

export interface TransactionRequest {
  readonly chainId: number
  readonly from: EthAddress
  readonly to: EthAddress
  readonly data: HexString
  readonly valueWei: bigint
  readonly nonce: number
  readonly gasLimit: bigint
}

export interface AssetDelta {
  readonly asset: string
  readonly deltaWei: bigint
}

export interface SimulationReceipt {
  readonly receiptId: string
  readonly txDigest: Bytes32
  readonly chainId: number
  readonly forkBlockNumber: bigint
  readonly gasUsed: bigint
  readonly succeeded: boolean
  readonly assetDeltas: ReadonlyArray<AssetDelta>
  readonly simulatedAtMs: number
  readonly expiresAtMs: number
  readonly verifierTag: "zevm-local-fork"
}

export interface SignedTransactionResult {
  readonly txDigest: Bytes32
  readonly signature: HexString
  readonly signer: EthAddress
  readonly receiptId: string
}

export interface WalletServiceShape {
  readonly getAccount: () => Effect.Effect<EthAddress>
  readonly signTransaction: (params: {
    readonly tx: TransactionRequest
    readonly simulation: SimulationReceipt | undefined
    readonly trigger: InvocationTrigger
    readonly nowMs?: number
  }) => Effect.Effect<SignedTransactionResult, SimulationRequiredError | PersonOnlyViolationError>
}

export class WalletService extends Context.Service<WalletService, WalletServiceShape>()(
  "@stax/services/WalletService",
) {}

const encoder = new TextEncoder()

function toHex(bytes: Uint8Array): HexString {
  let out = "0x"
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

export async function computeTxDigest(tx: TransactionRequest): Promise<Bytes32> {
  const canonical = JSON.stringify({
    chainId: tx.chainId,
    from: tx.from.toLowerCase(),
    to: tx.to.toLowerCase(),
    data: tx.data.toLowerCase(),
    valueWei: tx.valueWei.toString(),
    nonce: tx.nonce,
    gasLimit: tx.gasLimit.toString(),
  })
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical))
  return toHex(new Uint8Array(digest))
}

/**
 * Isolated in-memory reference WalletService.
 * Keeps secret signing seed completely closed inside closure (never exposed via any method)
 * and enforces:
 *   1. personOnly: rejects trigger === "agent"
 *   2. simulation-required: rejects missing, failed, expired, or mismatched SimulationReceipt
 */
export function makeMemoryWalletService(options: {
  readonly account: EthAddress
  readonly secretSeed?: string
}): WalletServiceShape {
  // Secret remains strictly encapsulated inside closure; never serialized or returned.
  const secretKeyMaterial = encoder.encode(options.secretSeed ?? `stax-isolated-seed:${options.account}`)

  return {
    getAccount: () => Effect.succeed(options.account),

    signTransaction: ({ tx, simulation, trigger, nowMs }) =>
      Effect.gen(function* () {
        if (trigger === "agent") {
          return yield* Effect.fail(
            new PersonOnlyViolationError({ flow: "wallet/approve", trigger }),
          )
        }
        if (simulation === undefined) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: "WalletService requires a verified local ZEVM SimulationReceipt before signing",
            }),
          )
        }
        if (simulation.verifierTag !== "zevm-local-fork") {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: "SimulationReceipt must originate from local ZEVM fork",
            }),
          )
        }
        if (!simulation.succeeded) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: "Refusing to sign transaction whose local ZEVM simulation reverted",
            }),
          )
        }
        const now = nowMs ?? Date.now()
        if (now > simulation.expiresAtMs) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: "SimulationReceipt has expired; re-simulate on current fork before signing",
            }),
          )
        }
        if (simulation.chainId !== tx.chainId) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: `ChainId mismatch: receipt=${simulation.chainId}, tx=${tx.chainId}`,
            }),
          )
        }

        const expectedDigest = yield* Effect.promise(() => computeTxDigest(tx))
        if (simulation.txDigest !== expectedDigest) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: "SimulationReceipt digest does not match transaction payload",
              txHash: expectedDigest,
            }),
          )
        }

        const signature = yield* Effect.promise(async () => {
          const key = await crypto.subtle.importKey(
            "raw",
            secretKeyMaterial,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          )
          const sigBytes = await crypto.subtle.sign(
            "HMAC",
            key,
            encoder.encode(`${expectedDigest}:${simulation.receiptId}`),
          )
          return toHex(new Uint8Array(sigBytes))
        })

        return {
          txDigest: expectedDigest,
          signature,
          signer: options.account,
          receiptId: simulation.receiptId,
        }
      }),
  }
}

export const WalletServiceMemory = (account: EthAddress): Layer.Layer<WalletService> =>
  Layer.succeed(WalletService, makeMemoryWalletService({ account }))
