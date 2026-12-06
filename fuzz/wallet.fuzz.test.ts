// Stateful adversarial fuzzer for WalletService (packages/services/src/wallet.ts).
//
// Each session drives one wallet through random approveEnvelope,
// signApprovedEnvelope, signTransaction and opaqueRawSign calls. The generator
// starts from valid inputs and injects named faults, so it knows which calls
// must be refused. Properties checked on every step:
//
//   1. Refusal is complete: a call with any injected fault never returns a
//      signature or an approval.
//   2. Liveness: a call with no injected fault succeeds. Without this the
//      refusal property could pass on a wallet that refuses everything.
//   3. personOnly: trigger "agent" always fails with PersonOnlyViolationError.
//   4. Every failure is a typed WalletSigningError, never an untyped defect.
//   5. No output or error text contains the signing seed or attestation secret.
//   6. Signatures are deterministic and bind the signed digest: two different
//      digests never share a signature.
//   7. Signing admissibility: across every execution kind (real and retired),
//      trust tier, override flag and signing scope, an otherwise valid, attested
//      receipt is accepted exactly when signingRefusalReason admits it. No
//      overridden receipt is ever accepted, a canonical wallet never accepts
//      local_evm, and the two scopes accept disjoint receipt sets.
//
// Reproduce a failure: STAX_FUZZ_SEED=<seed> bun test fuzz/wallet.fuzz.test.ts

import { afterAll, describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import {
  computeCanonicalEnvelopeDigest,
  createSimulationAttestation,
  makeMemoryWalletService,
  signingRefusalReason,
  verifySimulationAttestation,
  type SigningScope,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
} from "../packages/services/src/index.ts"
import { FUZZ_SEED, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"
import {
  ATTESTATION_SECRET,
  EXECUTION_KINDS,
  NON_EXECUTION_KINDS,
  SIGNING_SCOPES,
  WALLET_ACCOUNT,
  WALLET_SECRET_SEED,
  WalletSession,
  buildReceipt,
  digestsOf,
  referenceAdmissible,
  validEnvelope,
} from "./_wallet-cases.ts"

const counter = new VectorCounter("wallet")
afterAll(() => counter.report())

describe("fuzz: WalletService simulation-before-sign gate", () => {
  it("refuses every faulted call, accepts every clean call, and never leaks key material", async () => {
    const root = new Rng(FUZZ_SEED).fork(1)
    const sessions = iterations(60)
    const stepsPerSession = 50
    const kinds = { approve: 0, sign: 0, direct: 0, raw: 0 }
    let accepted = 0
    let refused = 0
    const acceptedByScope: Record<SigningScope, number> = { canonical: 0, local_dev: 0 }
    const signatureByDigest = new Map<string, string>()
    const digestBySignature = new Map<string, string>()

    for (let s = 0; s < sessions; s++) {
      const session = new WalletSession(root.fork(s))
      for (let i = 0; i < stepsPerSession; i++) {
        await fuzzCase("wallet-session", s * stepsPerSession + i, async () => {
          const step = await session.step()
          counter.tick()
          kinds[step.kind] += 1
          const context = `${step.kind} faults=[${step.faults.join(",")}] trigger=${step.trigger} outcome=${step.outcome}`

          if (step.mustRefuse && step.accepted) {
            throw new Error(`wallet accepted a faulted call: ${context}`)
          }
          if (!step.mustRefuse && !step.accepted) {
            throw new Error(`wallet refused a clean call: ${context}`)
          }
          if (step.trigger === "agent" && step.kind !== "raw" && step.outcome !== "err:personOnly") {
            throw new Error(`agent trigger did not hit the personOnly refusal: ${context}`)
          }
          if (step.kind === "raw" && step.outcome !== "err:opaqueRawSignRefused") {
            throw new Error(`opaque raw signing was not refused: ${context}`)
          }
          if (step.transcript.includes(WALLET_SECRET_SEED) || step.transcript.includes(ATTESTATION_SECRET)) {
            throw new Error(`secret material leaked into wallet output: ${context}`)
          }
          if (step.signature !== undefined && step.signedDigest !== undefined) {
            expect(step.signature).toMatch(/^0x[0-9a-f]{64}$/)
            const priorDigest = digestBySignature.get(step.signature)
            if (priorDigest !== undefined && priorDigest !== step.signedDigest) {
              throw new Error(`one signature covers two different envelope digests: ${context}`)
            }
            digestBySignature.set(step.signature, step.signedDigest)
            signatureByDigest.set(step.signedDigest, step.signature)
          }
          if (step.accepted) {
            accepted += 1
            acceptedByScope[session.scope] += 1
          } else refused += 1
        })
      }
    }

    // The campaign must exercise both sides of the gate and every operation.
    expect(accepted).toBeGreaterThan(sessions)
    expect(refused).toBeGreaterThan(sessions)
    expect(kinds.approve).toBeGreaterThan(0)
    expect(kinds.sign).toBeGreaterThan(0)
    expect(kinds.direct).toBeGreaterThan(0)
    expect(signatureByDigest.size).toBeGreaterThan(0)
    // Both signing scopes must reach the accept path.
    expect(acceptedByScope.canonical).toBeGreaterThan(0)
    expect(acceptedByScope.local_dev).toBeGreaterThan(0)
    console.log(
      `[stax-fuzz] wallet detail sessions=${sessions} accepted=${accepted} refused=${refused} approve=${kinds.approve} sign=${kinds.sign} direct=${kinds.direct} raw=${kinds.raw}`,
    )
  })

  it("an approval is single-wallet: another wallet instance refuses it", async () => {
    const rng = new Rng(FUZZ_SEED).fork(2)
    const n = iterations(150)
    for (let i = 0; i < n; i++) {
      await fuzzCase("cross-wallet", i, async () => {
        const now = 1_700_000_000_000 + rng.int(0, 1_000_000)
        const scope = rng.pick(SIGNING_SCOPES)
        const envelope = validEnvelope(rng, now)
        const { digest, txDigest } = await digestsOf(envelope)
        if (digest === undefined || txDigest === undefined) throw new Error("valid envelope must have digests")
        const { receipt } = await buildReceipt(
          rng,
          {
            chainId: envelope.chainId,
            txDigest,
            blockHash: envelope.simulationBlockHash,
            envelopeDigest: digest,
            expiresAt: now + 60_000,
          },
          new Set(),
          now,
          scope,
        )
        const make = () =>
          makeMemoryWalletService({
            account: WALLET_ACCOUNT,
            secretSeed: WALLET_SECRET_SEED,
            simulationAttestationSecret: ATTESTATION_SECRET,
            signingScope: scope,
          })
        const walletA = make()
        const walletB = make()
        const approval = await Effect.runPromise(
          walletA.approveEnvelope({ envelope, simulation: receipt, trigger: "user", nowMs: now }),
        )
        // Wallet B never recorded this approval, even though it shares account, seed and secret.
        const exit = await Effect.runPromiseExit(
          walletB.signApprovedEnvelope({ envelope, approval, trigger: "user", nowMs: now }),
        )
        counter.tick()
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect((Cause.squash(exit.cause) as { _tag?: string })._tag).toBe("EnvelopeMismatchError")
        }
        // Wallet A signs it, and signing is repeatable with the same signature.
        const first = await Effect.runPromise(
          walletA.signApprovedEnvelope({ envelope, approval, trigger: "user", nowMs: now }),
        )
        const second = await Effect.runPromise(
          walletA.signApprovedEnvelope({ envelope, approval, trigger: "user", nowMs: now + 1 }),
        )
        expect(second.signature).toBe(first.signature)
        expect(first.canonicalEnvelopeDigest).toBe(await computeCanonicalEnvelopeDigest(envelope))
        counter.tick(2)
      })
    }
  })

  it("an attestation verifies only for the exact receipt and secret it was created with", async () => {
    const rng = new Rng(FUZZ_SEED).fork(3)
    const n = iterations(300)
    for (let i = 0; i < n; i++) {
      await fuzzCase("attestation", i, async () => {
        const now = 1_700_000_000_000 + rng.int(0, 1_000_000)
        const envelope = validEnvelope(rng, now)
        const { digest, txDigest } = await digestsOf(envelope)
        if (digest === undefined || txDigest === undefined) throw new Error("valid envelope must have digests")
        const { receipt } = await buildReceipt(
          rng,
          {
            chainId: envelope.chainId,
            txDigest,
            blockHash: envelope.simulationBlockHash,
            envelopeDigest: digest,
            expiresAt: now + 60_000,
          },
          new Set(),
          now,
          rng.pick(SIGNING_SCOPES),
        )
        if (receipt === undefined) throw new Error("receipt must exist")
        expect(await verifySimulationAttestation(receipt, ATTESTATION_SECRET)).toBe(true)
        expect(await verifySimulationAttestation(receipt, `${ATTESTATION_SECRET}x`)).toBe(false)
        // No secret means the process-private key, which never matches a host secret.
        expect(await verifySimulationAttestation(receipt)).toBe(false)

        // Every attested field is bound: change one and the attestation must fail.
        const mutations: ReadonlyArray<SimulationReceipt> = [
          { ...receipt, receiptId: `${receipt.receiptId}x` },
          { ...receipt, chainId: receipt.chainId + 1 },
          { ...receipt, forkBlockNumber: receipt.forkBlockNumber + 1n },
          { ...receipt, gasUsed: receipt.gasUsed + 1n },
          { ...receipt, succeeded: !receipt.succeeded },
          { ...receipt, simulatedAtMs: receipt.simulatedAtMs + 1 },
          { ...receipt, expiresAtMs: receipt.expiresAtMs + 1 },
          { ...receipt, expiresAt: receipt.expiresAt + 1 },
          { ...receipt, executionKind: rng.pick(EXECUTION_KINDS.filter((k) => k !== receipt.executionKind)) },
          { ...receipt, trustTier: receipt.trustTier === "T2" ? "T1" : "T2" },
          { ...receipt, stateOverridden: !receipt.stateOverridden },
          { ...receipt, blockHash: `0x${"5a".repeat(32)}` },
          { ...receipt, envelopeDigest: `0x${"6b".repeat(32)}` },
          { ...receipt, txDigest: `0x${"7c".repeat(32)}` },
          { ...receipt, assetDeltas: [...receipt.assetDeltas, { asset: "USDC", deltaWei: 1n }] },
        ]
        for (const mutated of mutations) {
          expect(await verifySimulationAttestation(mutated, ATTESTATION_SECRET)).toBe(false)
          counter.tick()
        }
        // Determinism: the same receipt and secret give the same attestation.
        const { attestation: _drop, ...unsigned } = receipt
        expect(await createSimulationAttestation(unsigned, ATTESTATION_SECRET)).toBe(receipt.attestation)
        counter.tick(4)
      })
    }
  })

  it("accepts a receipt exactly when signingRefusalReason admits it, in both scopes", async () => {
    const rng = new Rng(FUZZ_SEED).fork(4)
    const tiers: ReadonlyArray<unknown> = ["T0", "T1", "T2", "T3", ""]
    const overrides: ReadonlyArray<unknown> = [false, true, "false", undefined]
    const kinds: ReadonlyArray<string> = [...EXECUTION_KINDS, ...NON_EXECUTION_KINDS]
    const rounds = iterations(2)
    let admitted = 0
    let combos = 0
    for (let round = 0; round < rounds; round++) {
      for (const kind of kinds) {
        for (const tier of tiers) {
          for (const overridden of overrides) {
            await fuzzCase("admissibility", combos, async () => {
              combos += 1
              const now = 1_700_000_000_000 + rng.int(0, 1_000_000)
              const envelope = validEnvelope(rng, now)
              const { digest, txDigest } = await digestsOf(envelope)
              if (digest === undefined || txDigest === undefined) throw new Error("valid envelope must have digests")
              const { receipt: honest } = await buildReceipt(
                rng,
                {
                  chainId: envelope.chainId,
                  txDigest,
                  blockHash: envelope.simulationBlockHash,
                  envelopeDigest: digest,
                  expiresAt: now + 60_000,
                },
                new Set(),
                now,
                "canonical",
              )
              if (honest === undefined) throw new Error("receipt must exist")
              // Rewrite the trust fields and attest the result with the real secret, so only
              // the admissibility guard can refuse it.
              const { attestation: _old, ...rest } = honest
              const unsigned = {
                ...rest,
                executionKind: kind,
                trustTier: tier,
                stateOverridden: overridden,
              } as unknown as SimulationReceiptUnsigned
              const receipt: SimulationReceipt = {
                ...unsigned,
                attestation: await createSimulationAttestation(unsigned, ATTESTATION_SECRET),
              }
              const verdicts: Record<SigningScope, boolean> = { canonical: false, local_dev: false }
              for (const scope of SIGNING_SCOPES) {
                const wallet = makeMemoryWalletService({
                  account: WALLET_ACCOUNT,
                  secretSeed: WALLET_SECRET_SEED,
                  simulationAttestationSecret: ATTESTATION_SECRET,
                  signingScope: scope,
                })
                const exit = await Effect.runPromiseExit(
                  wallet.approveEnvelope({ envelope, simulation: receipt, trigger: "user", nowMs: now }),
                )
                const expected = referenceAdmissible(receipt, scope)
                expect(signingRefusalReason(receipt, scope) === undefined).toBe(expected)
                expect(Exit.isSuccess(exit)).toBe(expected)
                if (Exit.isFailure(exit)) {
                  expect((Cause.squash(exit.cause) as { _tag?: string })._tag).toBe("SimulationRequiredError")
                }
                verdicts[scope] = Exit.isSuccess(exit)
                // The safety rules, stated directly rather than through the reference.
                if (overridden === true) expect(verdicts[scope]).toBe(false)
                if (scope === "canonical" && kind === "local_evm") expect(verdicts[scope]).toBe(false)
                if (scope === "local_dev" && kind !== "local_evm") expect(verdicts[scope]).toBe(false)
                if (!EXECUTION_KINDS.some((k) => k === kind)) expect(verdicts[scope]).toBe(false)
                if (verdicts[scope]) admitted += 1
                counter.tick()
              }
              // No receipt authorizes a signature in both scopes.
              expect(verdicts.canonical && verdicts.local_dev).toBe(false)
            })
          }
        }
      }
    }
    // Exactly four combinations are admissible per round: local_evm/T0 under local_dev, and
    // local_fork_lazy/T1, witness_reexecution/T1, proven/T2 under canonical.
    expect(admitted).toBe(4 * rounds)
    expect(combos).toBe(kinds.length * tiers.length * overrides.length * rounds)
  })
})
