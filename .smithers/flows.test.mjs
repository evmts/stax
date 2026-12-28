// Run after dependency installation with node .smithers/flows.test.mjs (Node 24+).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Schema } from "effect"
import ci, { buildCiPlan } from "./flows/ci/flow.ts"
import gate, { buildGatePlan } from "./flows/gate/flow.ts"
import greenfield, { GreenfieldInput, buildGreenfieldPlan } from "./flows/greenfield-app/flow.ts"
import release, { buildReleasePlan } from "./flows/release/flow.ts"
import uphill, { buildUphillPlan } from "./flows/uphill/flow.ts"

const catalog = JSON.parse(readFileSync(new URL("./factory.json", import.meta.url), "utf8"))

function plan(flow, payload) {
  const input = Schema.decodeUnknownSync(flow.payloadSchema)(payload)
  const { ast } = flow.body(input)
  assert.equal(ast._tag, "Succeed")
  return Schema.decodeUnknownSync(flow.successSchema)(ast.value)
}

for (const [flow, build, inputs] of [
  [ci, buildCiPlan, [{}, { ref: "example", includeBuilds: false }]],
  [gate, buildGatePlan, [{}, { changeId: "example", includeOracle: false }]],
  [release, buildReleasePlan, ["staging", "production"].flatMap((environment) => [
    { environment }, { environment, dryRun: true }, { environment, dryRun: false },
  ])],
  [uphill, buildUphillPlan, [{}, ...[false, true].flatMap((runBenchmarks) => [
    { runBenchmarks, emitAuditReport: false }, { runBenchmarks, emitAuditReport: true },
  ])]],
]) {
  test(`${flow._tag} returns the advertised plan without running its steps`, () => {
    for (const input of inputs) assert.deepEqual(plan(flow, input), build(input))
  })
}

test("the catalog describes the five planning flows consistently", () => {
  for (const flow of [ci, gate, greenfield, release, uphill]) {
    const entry = catalog.flows.find(({ id }) => id === flow._tag)
    assert.equal(entry.description, flow.description)
    assert.match(entry.description, /^Plan /)
    assert.match(entry.summary, /^Plan /)
  }
})

const app = {
  appName: "  My App  ",
  appVersion: "1.0.0",
  creatorAddress: "Alice",
  targetChainId: 1,
  capabilities: ["node:read", "explorer:read"],
  includeContracts: false,
}

test("greenfield rejects blank names in the schema, flow payload and direct builder", () => {
  for (const appName of ["", " \t\n", "\u00a0"]) {
    const input = { ...app, appName }
    assert.equal(Schema.is(GreenfieldInput)(input), false)
    assert.equal(Schema.is(greenfield.payloadSchema)(input), false)
    assert.throws(() => buildGreenfieldPlan(input), /appName/)
  }
})

test("greenfield normalizes names and preserves requested capabilities in the result", () => {
  const result = plan(greenfield, app)
  assert.equal(result.appId, "alice/my-app@1.0.0")
  assert.equal(result.steps[0].command, "stax init my-app --chain 1")
  assert.deepEqual(result.capabilities, app.capabilities)
  assert.deepEqual(plan(greenfield, { ...app, capabilities: [] }).capabilities, [])
})

test("the exported greenfield schema still tells callers that a blank name is invalid", () => {
  const { schema } = Schema.toJsonSchemaDocument(GreenfieldInput)
  assert.match(JSON.stringify(schema.properties.appName), /"pattern":"\\\\S"/)
})
