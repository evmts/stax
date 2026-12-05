import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"

export const GateInput = Schema.Struct({
  changeId: Schema.optional(Schema.String),
  includeOracle: Schema.optional(Schema.Boolean),
})

export type GateInputType = typeof GateInput.Type

export const GatePlan = Schema.Struct({
  changeId: Schema.String,
  zeroSorryEnforced: Schema.Boolean,
  gates: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      command: Schema.String,
      required: Schema.Boolean,
    }),
  ),
})

export type GatePlanType = typeof GatePlan.Type

export function buildGatePlan(input: GateInputType): GatePlanType {
  const includeOracle = input.includeOracle ?? true
  return {
    changeId: input.changeId ?? "@",
    zeroSorryEnforced: true,
    gates: [
      { id: "graph", command: "bun run check:graph", required: true },
      { id: "typecheck", command: "bun run typecheck", required: true },
      { id: "unit-fuzz", command: "bun run test", required: true },
      { id: "contracts-invariant", command: "bun run test:contracts", required: true },
      { id: "formal-lean", command: "bun run test:formal", required: true },
      ...(includeOracle
        ? [{ id: "diff-oracle", command: "bun test scripts/diff-oracle.test.ts", required: true }]
        : []),
      { id: "uphill", command: "bun run check:uphill", required: true },
    ],
  }
}

export default Flow.make("gate", {
  description:
    "Run trusted merge gate (Lean 4 proofs with 0 sorrys, native stax-oracle differential fuzzing, Foundry invariants, and Uphill backpressure).",
  capabilities: [
    "fs:read:**",
    "proc:spawn:bun *",
    "proc:spawn:node *",
    "proc:spawn:forge *",
    "proc:spawn:lake *",
  ],
  modelInvocable: true,
  payload: {
    changeId: Schema.optional(Schema.String),
    includeOracle: Schema.optional(Schema.Boolean),
  },
  success: GatePlan,
  body: Node.capture({}, (payload) =>
    Node.succeed(
      buildGatePlan({
        ...(payload.changeId !== undefined ? { changeId: payload.changeId } : {}),
        ...(payload.includeOracle !== undefined ? { includeOracle: payload.includeOracle } : {}),
      }),
    ),
  ),
})
