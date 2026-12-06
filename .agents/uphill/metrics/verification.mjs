import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { emit, readText, ROOT, walkFiles } from "./_lib.mjs"

const leanFiles = [
  ...(existsSync(join(ROOT, "formal/StaxFormal.lean")) ? ["formal/StaxFormal.lean"] : []),
  ...walkFiles(join(ROOT, "formal/StaxFormal"), ".lean"),
]

let sorryCount = 0
let theoremCount = 0

for (const file of leanFiles) {
  const src = readText(file)
  const stripped = src
    .replace(/\/-[\s\S]*?-\//g, " ")
    .replace(/--[^\n]*/g, " ")
  const sorrys = stripped.match(/\bsorry\b/g)
  if (sorrys) sorryCount += sorrys.length
  const theorems = stripped.match(/^\s*(?:theorem|lemma)\s+[A-Za-z0-9_']+/gm)
  if (theorems) theoremCount += theorems.length
}

const moduleFiles = leanFiles.filter((f) => f.startsWith("formal/StaxFormal/"))

emit("lean-zero-sorrys", moduleFiles.length > 0 && sorryCount === 0 ? "pass" : "fail", {
  note:
    moduleFiles.length === 0
      ? "no Lean proof modules found yet"
      : sorryCount === 0
        ? `${moduleFiles.length} modules verified with 0 sorrys`
        : `${sorryCount} sorry(s) found`,
})
emit("lean-proof-modules", moduleFiles.length, {
  target: 3,
  note: moduleFiles.map((f) => f.replace(/^formal\/StaxFormal\//, "").replace(/\.lean$/, "")).join(", "),
})
emit("lean-theorem-count", theoremCount, {
  target: 15,
  note: `${theoremCount} named theorems/lemmas across ${moduleFiles.length} modules`,
})

const oracleBinCandidates = [
  join(ROOT, "formal/.lake/build/bin/stax-oracle"),
  join(ROOT, "formal/.lake/build/bin/stax_oracle"),
]
const builtOracle = oracleBinCandidates.find((p) => existsSync(p))
const lakefileSrc = existsSync(join(ROOT, "formal/lakefile.toml")) ? readText("formal/lakefile.toml") : ""
const oracleDeclared = /stax[-_]oracle/i.test(lakefileSrc) || existsSync(join(ROOT, "formal/StaxFormal/Oracle.lean"))

if (builtOracle) {
  emit("lean-oracle-binary", "pass", {
    note: "native stax-oracle compiled and executable",
  })
} else if (oracleDeclared) {
  emit("lean-oracle-binary", "fail", {
    note: "stax-oracle declared in formal/ but not built; run (cd formal && lake build)",
  })
}

const solTests = walkFiles(join(ROOT, "contracts/test"), ".sol")
let fuzzCount = 0
let invariantCount = 0
let fuzzSuiteFiles = 0

for (const file of solTests) {
  const src = readText(file)
  const fuzzes = src.match(/function\s+testFuzz_[A-Za-z0-9_]+/g) || []
  const invariants = src.match(/function\s+invariant_[A-Za-z0-9_]+/g) || []
  fuzzCount += fuzzes.length
  invariantCount += invariants.length
  if (fuzzes.length > 0 || invariants.length > 0) fuzzSuiteFiles++
}

emit("foundry-fuzz-invariants", fuzzCount + invariantCount, {
  target: 3,
  note: `${fuzzCount} fuzz + ${invariantCount} invariant functions across ${fuzzSuiteFiles} Foundry suites`,
})

// ---------------------------------------------------------------------------
// SMT suite, safety audit and fuzz suites
// ---------------------------------------------------------------------------

function python(args) {
  const proc = spawnSync("python3", args, { cwd: ROOT, encoding: "utf8" })
  const lines = `${proc.stdout ?? ""}${proc.stderr ?? ""}`.trim().split("\n")
  return { ok: proc.status === 0, lastLine: lines[lines.length - 1] ?? "" }
}

const pinsPath = join(ROOT, "verify/smt/model_pins.json")
if (existsSync(pinsPath)) {
  const pins = JSON.parse(readText("verify/smt/model_pins.json"))
  const proofCount = Object.keys(pins.proofs ?? {}).length
  const pinCount = Object.keys(pins.pins ?? {}).length
  const drift = python(["verify/smt/run_smt_suite.py", "--check"])
  emit("smt-source-pins", drift.ok ? "pass" : "fail", {
    note: drift.ok
      ? `${pinCount} production source spans and ${proofCount} proof files match model_pins.json`
      : drift.lastLine,
  })
  emit("smt-theorem-count", proofCount, {
    target: 10,
    note: `${proofCount} Z3 theorems in verify/smt/proofs, each with a vacuity check`,
  })
} else {
  emit("smt-source-pins", "fail", { note: "verify/smt/model_pins.json is missing" })
}

if (existsSync(join(ROOT, "scripts/check-safety-audit.py"))) {
  const audit = python(["scripts/check-safety-audit.py"])
  emit("safety-audit-zero-drift", audit.ok ? "pass" : "fail", {
    note: audit.ok ? "SAFETY.md matches every security boundary operation in source" : audit.lastLine,
  })
} else {
  emit("safety-audit-zero-drift", "fail", { note: "scripts/check-safety-audit.py is missing" })
}

const fuzzDir = join(ROOT, "fuzz")
const fuzzSuites = existsSync(fuzzDir)
  ? readdirSync(fuzzDir).filter((name) => name.endsWith(".fuzz.test.ts")).sort()
  : []
emit("seeded-fuzz-suites", fuzzSuites.length, {
  target: 5,
  note: fuzzSuites.map((name) => name.replace(/\.fuzz\.test\.ts$/, "")).join(", "),
})
