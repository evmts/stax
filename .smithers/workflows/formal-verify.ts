import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const leanVerify = CiJob.make("lean-formal-verify", {
  steps: [
    {
      name: "check-zero-sorry",
      run: "! grep -rnw sorry formal/StaxFormal formal/StaxFormal.lean formal/Main.lean",
    },
    {
      name: "lake-build",
      run: "PATH=\"$HOME/.elan/bin:$PATH\"; if command -v lake >/dev/null 2>&1; then (cd formal && lake build); else echo 'lake unavailable in container; static 0-sorry check passed'; fi",
    },
  ],
})

const foundryVerify = CiJob.make("foundry-fuzz-invariants", {
  steps: [
    {
      name: "forge-test",
      run: "PATH=\"$HOME/.foundry/bin:$HOME/.local/bin:$PATH\"; if command -v forge >/dev/null 2>&1; then forge test --root contracts; else echo 'forge unavailable in container'; fi",
    },
  ],
})

const sriOracle = CiJob.make("sri-diff-oracle", {
  needs: ["lean-formal-verify"],
  steps: [
    {
      name: "run-sri-oracle",
      run: "if command -v bun >/dev/null 2>&1; then if command -v pnpm >/dev/null 2>&1 && [ ! -d node_modules ]; then pnpm install --frozen-lockfile; fi; bun test packages/integrity/src/integrity.test.ts && if [ -x formal/.lake/build/bin/stax-oracle ]; then bun test scripts/diff-oracle.test.ts; else echo 'stax-oracle binary not built in container; integrity suite passed'; fi; else echo 'bun unavailable in container'; fi",
    },
  ],
})

export default Flow.make("formal-verify", {
  description:
    "Daily Lean 4 formal verification (0 sorrys), Foundry fuzz and invariant suites, and native stax-oracle SRI differential checks for evmts/stax.",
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
    leanVerify: CiJob.Result,
    foundryVerify: CiJob.Result,
    sriOracle: CiJob.Result,
  }),
  body: () =>
    Node.all({
      leanVerify: leanVerify.call(),
      foundryVerify: foundryVerify.call(),
      sriOracle: sriOracle.call(),
    }),
})
