import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { discoverWorkspacePackages, emit, readText, ROOT, walkFiles } from "./_lib.mjs"

const workspacePkgs = discoverWorkspacePackages()

let unitTestFiles = 0
let propertyFuzzSuites = 0

for (const pkg of workspacePkgs) {
  const files = walkFiles(join(ROOT, pkg), [".ts", ".vibe", ".mjs"])
  for (const f of files) {
    if (!f.includes(".test.")) continue
    unitTestFiles++
    const src = readText(f)
    if (
      f.includes(".fuzz.test.") ||
      /(?:fast-check|@smthrs\/fuzz|FuzzSimulation|\bfuzz:|\bproperty:|single-bit|256 iterations)/i.test(src)
    ) {
      propertyFuzzSuites++
    }
  }
}

const solTestFiles = walkFiles(join(ROOT, "contracts/test"), ".sol")
let foundryUnitAndFuzz = 0
let foundryInvariants = 0
for (const f of solTestFiles) {
  const src = readText(f)
  foundryUnitAndFuzz += (src.match(/function\s+test[A-Za-z0-9_]*\s*\(/g) || []).length
  foundryInvariants += (src.match(/function\s+invariant_[A-Za-z0-9_]*\s*\(/g) || []).length
}

const e2eDirs = ["tests/e2e", "apps/host/e2e", "apps/desktop/e2e", "e2e"]
let e2eSpecs = 0
for (const d of e2eDirs) {
  if (existsSync(join(ROOT, d))) {
    e2eSpecs += walkFiles(join(ROOT, d), [".spec.ts", ".spec.mjs", ".e2e.ts", ".mjs"]).length
  }
}

const bunRes = spawnSync("bun", ["test", "packages", "apps", "infra"], {
  cwd: ROOT,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 60_000,
})
const combined = `${bunRes.stdout || ""}\n${bunRes.stderr || ""}`
const passMatch = /(\d+)\s+pass/.exec(combined)
const failMatch = /(\d+)\s+fail/.exec(combined)
const filesMatch = /across\s+(\d+)\s+files/.exec(combined)
const bunPass = bunRes.status === 0 && (!failMatch || failMatch[1] === "0")
const bunNote = bunPass
  ? passMatch
    ? `${passMatch[1]} passed, 0 failed${filesMatch ? ` across ${filesMatch[1]} files` : ""}`
    : "bun test packages apps infra passed"
  : `${passMatch ? `${passMatch[1]} passed, ` : ""}${failMatch ? `${failMatch[1]} failed` : "bun test failed"}`

emit("unit-test-files", unitTestFiles, {
  target: 8,
  note: `${unitTestFiles} Bun test suites across ${workspacePkgs.length} packages`,
})
emit("property-fuzz-suites", propertyFuzzSuites, {
  target: 4,
  note: `${propertyFuzzSuites} suites with property/fuzz or 1-bit tamper verification`,
})
emit("foundry-contract-tests", foundryUnitAndFuzz + foundryInvariants, {
  target: 15,
  note: `${foundryUnitAndFuzz} unit/fuzz + ${foundryInvariants} invariant tests across ${solTestFiles.length} files`,
})
emit("e2e-spec-files", e2eSpecs, {
  target: 1,
  note: e2eSpecs > 0 ? `${e2eSpecs} Playwright browser E2E spec(s)` : "add Playwright E2E specs under apps/host/e2e/",
})
emit("bun-test-pass", bunPass ? "pass" : "fail", { note: bunNote })
