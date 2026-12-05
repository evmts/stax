import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"

export const CiInput = Schema.Struct({
  ref: Schema.optional(Schema.String),
  includeBuilds: Schema.optional(Schema.Boolean),
})

export type CiInputType = typeof CiInput.Type

export const CiPlan = Schema.Struct({
  ref: Schema.String,
  commands: Schema.Array(Schema.String),
  targets: Schema.Array(Schema.String),
})

export type CiPlanType = typeof CiPlan.Type

export function buildCiPlan(input: CiInputType): CiPlanType {
  const includeBuilds = input.includeBuilds ?? true
  return {
    ref: input.ref ?? "main",
    commands: [
      "bun run check:graph",
      "bun run typecheck",
      "bun run test",
      "bun run test:contracts",
      ...(includeBuilds ? ["bun run build:host", "bun run build:site"] : []),
    ],
    targets: [
      "//:graph",
      "//:lint",
      "//:test",
      "//:contracts",
      "//:secret-scan",
      "//:docs-check",
    ],
  }
}

export default Flow.make("ci", {
  description:
    "Run full Stax trusted CI (typecheck, Bun unit/fuzz suites, Foundry contracts, graph parity, and security checks).",
  capabilities: ["fs:read:**", "proc:spawn:bun *", "proc:spawn:node *", "proc:spawn:forge *"],
  modelInvocable: true,
  payload: {
    ref: Schema.optional(Schema.String),
    includeBuilds: Schema.optional(Schema.Boolean),
  },
  success: CiPlan,
  body: Node.capture({}, (payload) =>
    Node.succeed(
      buildCiPlan({
        ...(payload.ref !== undefined ? { ref: payload.ref } : {}),
        ...(payload.includeBuilds !== undefined ? { includeBuilds: payload.includeBuilds } : {}),
      }),
    ),
  ),
})
