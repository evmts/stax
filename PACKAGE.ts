import { Smithers as S } from "@smthrs/targets"

// Root package: repository-wide typecheck, graph parity, unit/fuzz tests, Foundry contracts,
// Lean 4 formal verification, Uphill backpressure, docs/wiki parity, secret scanning, and CI gen.

const node = S.Host.bin("node")
const bun = S.Host.bin("bun")
const forge = S.Host.bin("forge")

const lint = S.Shell.Test({
  summary: "Workspace typecheck and static security/hygiene lints across all packages and apps.",
  shell: "bun run typecheck && node .agents/uphill/metrics/security.mjs",
  data: [
    S.file("package.json"),
    S.file("pnpm-lock.yaml"),
    S.file("pnpm-workspace.yaml"),
    S.file("tsconfig.base.json"),
    S.file("tsconfig.json"),
    S.glob("packages/*/src/**"),
    S.glob("apps/*/src/**"),
    S.glob("infra/src/**"),
    S.file("infra/alchemy.run.ts"),
    S.glob("fuzz/**"),
    S.glob(".smithers/flows/**"),
    S.glob(".agents/uphill/metrics/**"),
  ],
  tools: [bun, node],
  sandbox: "none",
  timeout: "10m",
})

const graph = S.Shell.Test({
  summary: "Verify factory/smithers.ts package table, PACKAGE.ts completeness, and .smithers/factory.json trigger/flow parity.",
  shell: "node .smithers/check-graph.mjs && node .smithers/check-graph.test.mjs",
  data: [
    S.file(".smithers/check-graph.mjs"),
    S.file(".smithers/check-graph.test.mjs"),
    S.file("PACKAGE.ts"),
    S.file("tsconfig.json"),
    S.file("package.json"),
    S.file("pnpm-lock.yaml"),
    S.file("factory/lib/graph-loader.mjs"),
    S.file(".smithers/FACTORY.ts"),
    S.file(".smithers/factory.json"),
    S.glob(".smithers/flows/*/flow.ts"),
    S.glob(".smithers/workflows/*.ts"),
    S.file("factory/smithers.ts"),
    S.file("factory/unit.ts"),
    S.file("factory/lib/smithers-stub.mjs"),
    S.glob("{packages,apps}/*/package.json"),
    S.glob("{packages,apps}/*/PACKAGE.ts"),
    S.file("infra/package.json"),
    S.file("infra/PACKAGE.ts"),
    S.file("contracts/PACKAGE.ts"),
    S.file("formal/PACKAGE.ts"),
  ],
  tools: [node],
  sandbox: "none",
})

const test = S.Shell.Test({
  summary: "Run all Bun unit, property, and fuzz suites across packages, apps, and infra.",
  shell: "bun test packages apps infra",
  data: [
    S.glob("packages/*/src/**"),
    S.glob("apps/*/src/**"),
    S.glob("infra/src/**"),
  ],
  tools: [bun],
  sandbox: "none",
  timeout: "10m",
})

const contracts = S.Shell.Test({
  summary: "Run Foundry unit, fuzz and invariant test suites for AppEntrypoint, StaxBillingVault and StaxDevContracts.",
  shell: "forge test --root contracts",
  data: [
    S.file("contracts/foundry.toml"),
    S.glob("contracts/src/*.sol"),
    S.glob("contracts/test/*.sol"),
  ],
  tools: [forge],
  sandbox: "none",
  timeout: "10m",
})

const formal = S.Shell.Test({
  summary: "Build all Lean 4 proof modules and stax-oracle in formal/, verify zero sorry placeholders, and audit every theorem's axioms.",
  shell: "PATH=\"$HOME/.elan/bin:$PATH\"; (cd formal && lake build) && ! grep -rnw sorry formal/StaxFormal formal/StaxFormal.lean formal/Main.lean && (cd formal && lake env lean AuditAxioms.lean)",
  data: [
    S.file("formal/lakefile.toml"),
    S.file("formal/lean-toolchain"),
    S.file("formal/StaxFormal.lean"),
    S.file("formal/Main.lean"),
    S.file("formal/AuditAxioms.lean"),
    S.glob("formal/StaxFormal/*.lean"),
  ],
  tools: [node],
  sandbox: "none",
  timeout: "10m",
})

const smt = S.Shell.Test({
  summary: "Solve every source-pinned Z3 theorem and vacuity check in verify/smt and prove the gate fails closed.",
  shell: "python3 verify/smt/run_smt_suite.py --self-test && python3 verify/smt/run_smt_suite.py",
  data: [
    S.file("verify/smt/run_smt_suite.py"),
    S.file("verify/smt/model_pins.json"),
    S.glob("verify/smt/proofs/*.smt2"),
    S.file("contracts/src/StaxBillingVault.sol"),
    S.file("packages/services/src/registry.ts"),
    S.file("packages/services/src/sync.ts"),
    S.file("packages/services/src/wallet.ts"),
    S.file("packages/mcp/src/auth.ts"),
    S.file("packages/node/src/router.ts"),
  ],
  tools: [S.Host.bin("python3"), S.Host.bin("z3")],
  sandbox: "none",
  timeout: "10m",
})

const safetyAudit = S.Shell.Test({
  summary: "Verify SAFETY.md audits every security boundary operation in production source with zero drift.",
  shell: "python3 scripts/check-safety-audit.py --self-test && python3 scripts/check-safety-audit.py",
  data: [
    S.file("SAFETY.md"),
    S.file("scripts/check-safety-audit.py"),
    S.glob("packages/*/src/**"),
    S.glob("apps/*/src/**"),
    S.glob("infra/src/**"),
    S.glob("contracts/src/*.sol"),
    S.glob("contracts/test/*.sol"),
    S.glob("formal/StaxFormal/*.lean"),
    S.glob("verify/smt/proofs/*.smt2"),
    S.glob("fuzz/*.ts"),
  ],
  tools: [S.Host.bin("python3")],
  sandbox: "none",
})

const fuzz = S.Shell.Test({
  summary: "Run every seeded model-based and adversarial fuzzer in fuzz/, including the Lean differential oracle.",
  shell: "PATH=\"$HOME/.elan/bin:$PATH\"; (cd formal && lake build) && bun test fuzz --timeout 600000",
  data: [
    S.glob("fuzz/*.ts"),
    S.glob("packages/*/src/**"),
    S.file("formal/lakefile.toml"),
    S.file("formal/lean-toolchain"),
    S.file("formal/StaxFormal.lean"),
    S.file("formal/Main.lean"),
    S.glob("formal/StaxFormal/*.lean"),
  ],
  tools: [bun],
  sandbox: "none",
  timeout: "20m",
})

const parityBench = S.Shell.Test({
  summary: "Run the warm and cold parity benchmark with its zero-tolerance correctness gate.",
  shell: "bun benchmarks/parity-bench.mjs",
  data: [
    S.file("benchmarks/parity-bench.mjs"),
    S.glob("packages/*/src/**"),
  ],
  tools: [bun],
  sandbox: "none",
  timeout: "10m",
})

const uphill = S.Shell.Test({
  summary: "Run Uphill backpressure metric collectors for verification, security, and documentation.",
  shell: "bun run check:uphill",
  data: [
    S.glob(".agents/uphill/**"),
    S.glob("formal/StaxFormal/*.lean"),
    S.glob("contracts/test/*.sol"),
    S.glob("docs/**"),
    S.glob("wiki/*.md"),
    S.file(".smithers/mythical/history.json"),
  ],
  tools: [bun, node],
  sandbox: "none",
  timeout: "10m",
})

const docsCheck = S.Shell.Test({
  summary: "Verify wiki/docs link hygiene, Mermaid-first guides, and Mythical History freshness without mutating wiki/.",
  shell: "out=$(node .agents/uphill/metrics/documentation.mjs) && printf '%s\\n' \"$out\" | grep -q '^wiki-links-valid pass' && printf '%s\\n' \"$out\" | grep -q '^mythical-history-fresh pass'",
  data: [
    S.file("README.md"),
    S.file("AGENTS.md"),
    S.glob("docs/**"),
    S.glob("wiki/*.md"),
    S.file(".smithers/mythical/history.json"),
    S.file(".agents/uphill/metrics/documentation.mjs"),
    S.file(".agents/uphill/metrics/_lib.mjs"),
  ],
  tools: [node],
  sandbox: "none",
})

const secretScan = S.Shell.Test({
  summary: "Verify zero leaked tokens, private keys, or hardcoded local host paths in tracked files.",
  shell: "out=$(node .agents/uphill/metrics/security.mjs) && printf '%s\\n' \"$out\" | grep -q '^secret-scan pass' && printf '%s\\n' \"$out\" | grep -q '^no-host-paths pass'",
  data: [
    S.file(".agents/uphill/metrics/security.mjs"),
    S.file(".agents/uphill/metrics/_lib.mjs"),
    S.file("WORKSPACE.ts"),
    S.glob(".smithers/**"),
    S.glob("packages/*/src/**"),
    S.glob("apps/*/src/**"),
    S.glob("infra/**"),
  ],
  tools: [node],
  sandbox: "none",
})

const cacheRead = S.Secret("SMITHERS_CACHE_READ_TOKEN")
const cacheWrite = S.Secret("SMITHERS_CACHE_WRITE_TOKEN")

const ciWorkflow = S.GithubCiGen({
  workflowName: "CI",
  cli: { directory: ".smithers" },
  pushBranches: ["main"],
  pullRequest: true,
  workflowDispatch: true,
  cancelInProgress: true,
  cacheUrlSecret: S.Secret("SMITHERS_CACHE_URL"),
  cacheTokenSecret: cacheRead,
  cacheWriteTokenSecret: cacheWrite,
  cacheWriteEnvironment: "cache-publish",
  cacheWriteRepository: "evmts/stax",
  jobs: [
    {
      id: "ci",
      name: "smthrs ci //...",
      runsOn: "ubuntu-latest",
      timeoutMinutes: 60,
      toolchain: S.CiToolchain.Needs({ runtimes: [S.CiToolchain.Node({ release: "22.15.0" })] }),
      steps: [{ name: "Every target", verb: S.Verb.Ci, pattern: "//..." }],
    },
    {
      id: "publish",
      name: "smthrs ci //... (publish cache)",
      runsOn: "ubuntu-latest",
      timeoutMinutes: 60,
      publishesToCache: true,
      toolchain: S.CiToolchain.Needs({ runtimes: [S.CiToolchain.Node({ release: "22.15.0" })] }),
      steps: [{ name: "Every target", verb: S.Verb.Ci, pattern: "//..." }],
    },
  ],
  requiredJobs: ["ci"],
  output: ".github/workflows/ci.yml",
  mode: "write",
})

export const Package = S.Package({
  targets: {
    lint,
    graph,
    test,
    contracts,
    formal,
    smt,
    "safety-audit": safetyAudit,
    fuzz,
    "parity-bench": parityBench,
    uphill,
    "docs-check": docsCheck,
    "secret-scan": secretScan,
    "ci-workflow": ciWorkflow,
  },
})
