import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"

export const ReleaseInput = Schema.Struct({
  environment: Schema.Literals(["staging", "production"]),
  dryRun: Schema.optional(Schema.Boolean),
})

export type ReleaseInputType = typeof ReleaseInput.Type

export const ReleasePlan = Schema.Struct({
  environment: Schema.Literals(["staging", "production"]),
  dryRun: Schema.Boolean,
  personOnly: Schema.Boolean,
  privateLayerEnforced: Schema.Boolean,
  steps: Schema.Array(Schema.String),
})

export type ReleasePlanType = typeof ReleasePlan.Type

export function buildReleasePlan(input: ReleaseInputType): ReleasePlanType {
  const dryRun = input.dryRun ?? true
  return {
    environment: input.environment,
    dryRun,
    personOnly: true,
    privateLayerEnforced: true,
    steps: [
      "bun run typecheck",
      "bun run test",
      "bun run test:contracts",
      "bun run test:formal",
      "bun run build:host",
      "bun run build:site",
      dryRun ? "pnpm --filter @stax/infra test" : "pnpm --filter @stax/infra deploy",
    ],
  }
}

export default Flow.make("release", {
  description:
    "Deploy verified stack.tevm.sh edge worker via Alchemy-Effect using private DeploymentConfig layer (personOnly).",
  capabilities: ["fs:read:**", "proc:spawn:bun *", "proc:spawn:pnpm *"],
  modelInvocable: false,
  payload: {
    environment: Schema.Literals(["staging", "production"]),
    dryRun: Schema.optional(Schema.Boolean),
  },
  success: ReleasePlan,
  body: Node.capture({}, (payload) =>
    Node.succeed(
      buildReleasePlan({
        environment: payload.environment,
        ...(payload.dryRun !== undefined ? { dryRun: payload.dryRun } : {}),
      }),
    ),
  ),
})
