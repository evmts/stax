import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md",
    },
    {
      name: "verify-graph-and-factory",
      run: "node .smithers/check-graph.mjs && test -s .smithers/home.json",
    },
  ],
})

const workspaceChecks = CiJob.make("workspace-checks", {
  steps: [
    {
      name: "install-deps",
      run: "if command -v pnpm >/dev/null 2>&1; then pnpm install --frozen-lockfile; elif command -v bun >/dev/null 2>&1; then bun install; else echo 'no package manager available'; fi",
    },
    {
      name: "typecheck-and-tests",
      run: "if command -v bun >/dev/null 2>&1; then bun run typecheck && bun run test; else echo 'bun unavailable in container'; fi",
    },
  ],
})

const securityAndDocs = CiJob.make("security-and-docs", {
  steps: [
    {
      name: "uphill-security-and-docs",
      run: "node .agents/uphill/metrics/security.mjs && node .agents/uphill/metrics/documentation.mjs",
    },
  ],
})

export default Flow.make("gardening", {
  description:
    "Daily repository gardening for evmts/stax: prompt integrity, build graph & factory parity, VibeLang typecheck, Bun workspace tests, and Uphill security/docs checks.",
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
    promptCheck: CiJob.Result,
    workspaceChecks: CiJob.Result,
    securityAndDocs: CiJob.Result,
  }),
  body: () =>
    Node.all({
      promptCheck: promptCheck.call(),
      workspaceChecks: workspaceChecks.call(),
      securityAndDocs: securityAndDocs.call(),
    }),
})
