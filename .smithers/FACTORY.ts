/**
 * Smithers Cloud coding factory definition for evmts/stax (https://github.com/evmts/stax · https://smithers.sh/evmts/stax · https://stack.tevm.sh).
 * Declares trusted CI, formal proof gate, greenfield app workflow, Uphill backpressure,
 * Mythical History / wiki verification, and protected paths.
 */
import { Smithers as S } from "@smthrs/targets"

export const ci = S.Flow({
  flow: "ci",
  featured: true,
  summary: "Run full Stax trusted CI (typecheck, Bun unit/fuzz suites, Foundry contracts, graph & security checks).",
})

export const gate = S.Flow({
  flow: "gate",
  featured: true,
  summary: "Run trusted merge gate (Lean 4 proofs with 0 sorrys, SRI verifier fuzzing, Foundry fuzzing, Uphill metrics).",
})

export const greenfieldApp = S.Flow({
  flow: "greenfield-app",
  featured: true,
  summary: "Scaffold, verify, and seal a local-first Stax Ethereum app with stax.json SRI manifest and Base entrypoint.",
})

export const uphill = S.Flow({
  flow: "uphill",
  featured: true,
  summary: "Run Uphill backpressure checks across Lean verification, secret/path security, and wiki link hygiene.",
})

export const release = S.Flow({
  flow: "release",
  featured: false,
  summary: "Deploy verified stack.tevm.sh edge worker via Alchemy-Effect using private DeploymentConfig layer (personOnly).",
})

export const gardening = S.Flow({
  flow: "gardening",
  featured: false,
  summary: "Daily repository gardening across graph parity, VibeLang typecheck, Bun/Foundry tests, Uphill metrics, and docs hygiene.",
})

export const formalVerify = S.Flow({
  flow: "formal-verify",
  featured: true,
  summary: "Daily Lean 4 formal verification (0 sorrys), Foundry fuzz/invariant suite, and native stax-oracle SRI verification.",
})

export const factory = S.Factory({
  summary: "Stax: opinionated full-stack local-first Ethereum framework with hard-fail SRI, Lean 4 proofs, Foundry contracts, and Code-Mode MCP.",
  flows: [ci, gate, greenfieldApp, uphill, release, gardening, formalVerify],
  on: {
    "change.opened": {
      flow: ["ci", "gate"],
      description: "Run trusted CI and formal verification merge gate on every opened Change",
    },
    "change.updated": {
      flow: ["ci", "gate"],
      description: "Re-run trusted CI and formal verification gate on every updated Change",
    },
    "change.landed": {
      flow: ["uphill"],
      description: "Refresh Uphill backpressure metrics after landing on main",
    },
    "schedule:0 6 * * *": {
      flow: "uphill",
      description: "Daily verification, security, and documentation backpressure check",
    },
  },
  github: S.Github.Policy({
    mirror: "pull",
    issues: "two-way",
    changes: "send-upstream",
    maintainers: ["roninjin10"],
    protectedPaths: [
      "WORKSPACE.ts",
      "PACKAGE.ts",
      "pnpm-workspace.yaml",
      "contracts/src",
      "formal/StaxFormal",
      "packages/integrity/src",
      "packages/mcp/src",
      "infra/alchemy.run.ts",
      ".agents/uphill",
      ".smithers",
    ],
  }),
  issueTransitions: [
    { id: "accept", title: "Accept for discussion", from: "proposed", to: "accepted", actor: "person" },
    { id: "needs-repro", title: "Needs minimal repro", from: "proposed", to: "needs-repro", actor: "anyone" },
    { id: "todo", title: "Commit to TODO", from: "accepted", to: "todo", actor: "person" },
  ],
  triggers: {
    "ci-push": {
      _tag: "TriggerBinding",
      flow: "ci",
      title: "ci-push",
      on: { _tag: "Push", branches: ["main"] },
    },
    "gate-pr": {
      _tag: "TriggerBinding",
      flow: "gate",
      title: "gate-pr",
      on: { _tag: "PullRequest" },
    },
    "uphill-daily": {
      _tag: "TriggerBinding",
      flow: "uphill",
      title: "uphill-daily",
      on: { _tag: "Cron", cron: "0 6 * * *", timezone: "UTC", overlap: "skip" },
    },
    "greenfield-manual": {
      _tag: "TriggerBinding",
      flow: "greenfield-app",
      title: "greenfield-manual",
      on: { _tag: "Manual" },
    },
    "gardening-daily": {
      _tag: "TriggerBinding",
      flow: "gardening",
      title: "Daily repository gardening",
      on: { _tag: "Cron", cron: "35 6 * * *", timezone: "America/Los_Angeles", overlap: "skip", catchUp: "none" },
    },
    "gardening-manual": {
      _tag: "TriggerBinding",
      flow: "gardening",
      title: "Run Daily repository gardening",
      on: { _tag: "Manual" },
    },
    "formal-verify-daily": {
      _tag: "TriggerBinding",
      flow: "formal-verify",
      title: "Daily Lean 4, Foundry, and SRI oracle verification",
      on: { _tag: "Cron", cron: "45 4 * * *", timezone: "America/Los_Angeles", overlap: "skip", catchUp: "none" },
    },
    "formal-verify-manual": {
      _tag: "TriggerBinding",
      flow: "formal-verify",
      title: "Run Daily Lean 4, Foundry, and SRI oracle verification",
      on: { _tag: "Manual" },
    },
  },
})
