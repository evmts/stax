import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"

export const UphillInput = Schema.Struct({
  emitAuditReport: Schema.optional(Schema.Boolean),
  runBenchmarks: Schema.optional(Schema.Boolean),
})

export type UphillInputType = typeof UphillInput.Type

export const UphillPlan = Schema.Struct({
  categories: Schema.Array(Schema.String),
  commands: Schema.Array(Schema.String),
  readOnlyWikiEnforced: Schema.Boolean,
})

export type UphillPlanType = typeof UphillPlan.Type

export function buildUphillPlan(input: UphillInputType): UphillPlanType {
  const emitAuditReport = input.emitAuditReport ?? true
  const runBenchmarks = input.runBenchmarks ?? false
  return {
    categories: [
      "verification",
      "correctness",
      "testing",
      "security",
      "footprint",
      "documentation",
    ],
    commands: [
      "bun run check:uphill",
      ...(runBenchmarks ? ["bun benchmarks/bench.mjs"] : []),
      ...(emitAuditReport ? ["node scripts/build-audit-report.mjs"] : []),
    ],
    readOnlyWikiEnforced: true,
  }
}

export default Flow.make("uphill", {
  description:
    "Run 6-category Uphill backpressure checks across Lean verification, correctness, testing, security, footprint, and read-only wiki link hygiene.",
  capabilities: ["fs:read:**", "proc:spawn:bun *", "proc:spawn:node *"],
  modelInvocable: true,
  payload: {
    emitAuditReport: Schema.optional(Schema.Boolean),
    runBenchmarks: Schema.optional(Schema.Boolean),
  },
  success: UphillPlan,
  body: Node.capture({}, (payload) =>
    Node.succeed(
      buildUphillPlan({
        ...(payload.emitAuditReport !== undefined ? { emitAuditReport: payload.emitAuditReport } : {}),
        ...(payload.runBenchmarks !== undefined ? { runBenchmarks: payload.runBenchmarks } : {}),
      }),
    ),
  ),
})
