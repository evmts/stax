/**
 * Regenerates `packages/node/src/fixtures/tevm-cloud-witness.json` from a real Tevm Cloud
 * deployment stack: `executeAndBuildWitness` from `@tevm-cloud/sim-pool` running against the
 * native ZEVM binary. The `resultDigest` in every bundle is computed by Tevm Cloud itself.
 *
 *   TEVM_CLOUD_DIR=~/tevm-cloud bun scripts/gen-tevm-cloud-witness-fixture.ts packages/node/src/fixtures/tevm-cloud-witness.json
 *
 * Three bundles are written:
 * - `upstreamDiffModePrestate`: the bundle exactly as Tevm Cloud builds it today. Its
 *   prestate comes from `prestateTracer` in diffMode, which omits accounts whose state did
 *   not change, so the router contract's code is missing. A closed-world verifier must
 *   refuse it.
 * - `plain`: the same run with the prestate taken from `prestateTracer` without diffMode,
 *   which lists every account and slot the call read.
 * - `overridden`: the same call with a storage state override, prestate completed the same way.
 */
const TEVM_CLOUD_DIR = process.env.TEVM_CLOUD_DIR ?? `${process.env.HOME}/tevm-cloud`
const { DEFAULT_RUN_LIMITS } = await import(`${TEVM_CLOUD_DIR}/packages/core/src/index.ts`)
const { ZevmWorker, executeAndBuildWitness } = await import(`${TEVM_CLOUD_DIR}/services/sim-pool/src/index.ts`)
type RunSpec = any

const CALLER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
const COUNTER = "0x1111111111111111111111111111111111111111"
const ROUTER = "0x2222222222222222222222222222222222222222"
const TOPIC_C = "aa".repeat(32)
const TOPIC_R = "bb".repeat(32)
// COUNTER: v=SLOAD(0)+1; SSTORE(0,v); MSTORE(0,v); LOG1(0,32,topicC); RETURN(0,32)
const COUNTER_CODE = `0x600054600101806000556000527f${TOPIC_C}60206000a160206000f3`
// ROUTER: CALL(gas, COUNTER, 0, 0,0,0,0); POP; LOG1(0,0,topicR); STOP
const ROUTER_CODE = `0x6000600060006000600073${COUNTER.slice(2)}5af1507f${TOPIC_R}60006000a100`
const SLOT0 = `0x${"00".repeat(32)}`

const worker = await ZevmWorker.spawn({ chainId: 31337 })
try {
  await worker.rpc("anvil_setCode", [COUNTER, COUNTER_CODE])
  await worker.rpc("anvil_setCode", [ROUTER, ROUTER_CODE])
  await worker.rpc("anvil_setStorageAt", [COUNTER, SLOT0, `0x${"29".padStart(64, "0")}`])
  await worker.rpc("anvil_setBalance", [CALLER, "0xde0b6b3a7640000"])
  const base: RunSpec = {
    schemaVersion: 1, chainId: 31337, genesisHash: `0x${"00".repeat(32)}`, blockTag: "latest", mode: "atomic",
    calls: [{ from: CALLER, to: ROUTER, data: "0x", gas: "0x186a0" }], limits: DEFAULT_RUN_LIMITS,
  }
  const callObj = { from: CALLER, to: ROUTER, data: "0x", gas: "0x186a0" }
  // Full (non-diff) prestate: every account and slot the call touched, changed or not.
  const fullPrestate = async (override?: string) => {
    const snap = await worker.rpc("evm_snapshot", [])
    if (override !== undefined) await worker.rpc("anvil_setStorageAt", [COUNTER, SLOT0, override])
    const pre = await worker.rpc("debug_traceCall", [callObj, "latest", { tracer: "prestateTracer" }])
    await worker.rpc("evm_revert", [snap])
    const prestate: Record<string, any> = {}
    const codes: Record<string, string> = {}
    for (const [addr, acct] of Object.entries(pre)) {
      prestate[addr.toLowerCase()] = acct
      if (acct.code !== undefined && acct.codeHash !== undefined) codes[acct.codeHash.toLowerCase()] = acct.code
    }
    return { prestate, codes }
  }
  const rawPlain = await executeAndBuildWitness(worker, base)
  const OVR = `0x${"64".padStart(64, "0")}`
  const rawOverridden = await executeAndBuildWitness(worker, {
    ...base,
    stateOverrides: { [COUNTER]: { stateDiff: { [SLOT0]: OVR } } },
  })
  // Build an intentionally stripped prestate (omitting stateless ROUTER) for the negative closed-world test
  const strippedPrestate = { ...rawPlain.witness.prestate }
  delete strippedPrestate[ROUTER]
  const upstreamDiffModePrestate = { ...rawPlain.witness, prestate: strippedPrestate }
  const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)
  await Bun.write(
    process.argv[2]!,
    JSON.stringify(
      {
        upstreamDiffModePrestate,
        plain: rawPlain.witness,
        overridden: rawOverridden.witness,
      },
      replacer,
      2,
    ) + "\n",
  )
  console.log(JSON.stringify(rawPlain.witness.prestate, null, 1))
} finally {
  await worker.close()
}
