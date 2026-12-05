import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"

export const GreenfieldInput = Schema.Struct({
  appName: Schema.NonEmptyString,
  appVersion: Schema.NonEmptyString,
  creatorAddress: Schema.String,
  targetChainId: Schema.Number,
  capabilities: Schema.Array(Schema.String),
  includeContracts: Schema.Boolean,
})

export type GreenfieldInputType = typeof GreenfieldInput.Type

export const GreenfieldPlan = Schema.Struct({
  appId: Schema.String,
  manifestPath: Schema.String,
  entrypointContract: Schema.String,
  verificationGates: Schema.Array(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      command: Schema.String,
      personOnly: Schema.Boolean,
    }),
  ),
})

export type GreenfieldPlanType = typeof GreenfieldPlan.Type

export function buildGreenfieldPlan(input: GreenfieldInputType): GreenfieldPlanType {
  const normalizedName = input.appName.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-")
  const appId = `${input.creatorAddress.toLowerCase()}/${normalizedName}@${input.appVersion}`
  const steps = [
    {
      id: "scaffold",
      title: "Scaffold Effect 4 + @effect/ui local-first workspace",
      command: `stax init ${normalizedName} --chain ${input.targetChainId}`,
      personOnly: false,
    },
    ...(input.includeContracts
      ? [
          {
            id: "contracts-test",
            title: "Run Foundry unit and fuzz verification",
            command: "forge test --root contracts",
            personOnly: false,
          },
        ]
      : []),
    {
      id: "seal-sri",
      title: "Build bundle and seal hard-fail SRI stax.json manifest",
      command: "bun run build:host",
      personOnly: false,
    },
    {
      id: "verify-formal",
      title: "Verify Lean 4 invariants and Uphill backpressure gates",
      command: "bun run test:formal && bun run check:uphill",
      personOnly: false,
    },
    {
      id: "publish-base",
      title: "Register immutable manifest hash on Base AppEntrypoint (personOnly)",
      command: `stax publish --app ${appId}`,
      personOnly: true,
    },
  ]

  return {
    appId,
    manifestPath: "dist/stax.json",
    entrypointContract: "contracts/src/AppEntrypoint.sol",
    verificationGates: [
      "bun run typecheck",
      "bun run test",
      ...(input.includeContracts ? ["bun run test:contracts"] : []),
      "bun run test:formal",
      "bun run check:graph",
      "bun run check:uphill",
    ],
    steps,
  }
}

export default Flow.make("greenfield-app", {
  description: "Plan and verify a greenfield local-first Ethereum app on Stax with SRI sealing and Base AppEntrypoint registration.",
  capabilities: ["fs:read:**", "proc:spawn:bun *", "proc:spawn:forge *"],
  modelInvocable: true,
  payload: {
    appName: Schema.NonEmptyString,
    appVersion: Schema.NonEmptyString,
    creatorAddress: Schema.String,
    targetChainId: Schema.Number,
    capabilities: Schema.Array(Schema.String),
    includeContracts: Schema.Boolean,
  },
  success: GreenfieldPlan,
  body: Node.capture({}, (payload) =>
    Node.succeed(
      buildGreenfieldPlan({
        appName: payload.appName,
        appVersion: payload.appVersion,
        creatorAddress: payload.creatorAddress,
        targetChainId: payload.targetChainId,
        capabilities: payload.capabilities,
        includeContracts: payload.includeContracts,
      }),
    ),
  ),
})
