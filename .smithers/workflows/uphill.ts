import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const uphillAudit = CiJob.make("uphill-audit", {
  steps: [
    {
      name: "uphill-check",
      run: "bun run check:uphill",
      timeoutSeconds: 300,
    },
    {
      name: "build-audit-report",
      run: "node scripts/build-audit-report.mjs",
      timeoutSeconds: 300,
    },
  ],
})

export default Flow.make("uphill", {
  description: "Run 6-category Uphill backpressure checks across Lean verification, correctness, testing, security, footprint, and wiki hygiene.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: Schema.Struct({
    uphillAudit: CiJob.Result,
  }),
  body: (run) =>
    Node.all({
      uphillAudit: uphillAudit.call(run),
    }),
})
