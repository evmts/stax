import { existsSync } from "node:fs"
import { join } from "node:path"
import { emit, readText, ROOT, SCAN_ROOTS, walkFiles } from "./_lib.mjs"

const SECRET_RE = new RegExp(
  "(?:ghp_|gho_|github_pat_|sk-ant-|sk-proj-|AKIA[0-9A-Z]{16}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|smm_[0-9a-f]{16}|sma_[0-9a-f]{16})",
)
const HOST_PATH_RE = new RegExp("(?:^|[\\s\"'`(\\[=])/(?:Users|home)/[A-Za-z0-9._-]+/")
const TS_SUPPRESS_RE = /@ts-(?:ignore|expect-error|nocheck)\b/

const filesToScan = new Set()
for (const rootFile of ["WORKSPACE.ts", "PACKAGE.ts", "package.json", "pnpm-workspace.yaml", "README.md", "AGENTS.md"]) {
  if (existsSync(join(ROOT, rootFile))) filesToScan.add(rootFile)
}
for (const dir of SCAN_ROOTS) {
  for (const f of walkFiles(join(ROOT, dir), [".ts", ".vibe", ".mjs", ".js", ".json", ".sol", ".lean", ".md"])) {
    filesToScan.add(f)
  }
}

let secretHits = 0
let hostPathHits = 0
let tsIgnoreHits = 0
let firstSecret = ""
let firstHostPath = ""

for (const f of filesToScan) {
  const src = readText(f)
  if (SECRET_RE.test(src)) {
    secretHits++
    if (!firstSecret) firstSecret = f
  }
  if (HOST_PATH_RE.test(src)) {
    hostPathHits++
    if (!firstHostPath) firstHostPath = f
  }
  const isProdTs = (f.endsWith(".ts") || f.endsWith(".vibe")) && !f.includes(".test.")
  if (isProdTs && TS_SUPPRESS_RE.test(src)) {
    tsIgnoreHits++
  }
}

emit("secret-scan", secretHits === 0 ? "pass" : "fail", {
  note: secretHits === 0 ? `${filesToScan.size} files scanned, 0 credential patterns` : `${secretHits} hit(s), first: ${firstSecret}`,
})

emit("no-host-paths", hostPathHits === 0 ? "pass" : "fail", {
  note: hostPathHits === 0 ? "0 hardcoded local home paths" : `${hostPathHits} hit(s), first: ${firstHostPath}`,
})

emit("no-ts-ignore", tsIgnoreHits === 0 ? "pass" : "fail", {
  note: tsIgnoreHits === 0 ? "0 TypeScript suppression directives" : `${tsIgnoreHits} file(s) suppress type errors`,
})

const verifierFile = "packages/integrity/src/verifier.ts"
let hardFailOk = false
if (existsSync(join(ROOT, verifierFile))) {
  const vSrc = readText(verifierFile)
  hardFailOk =
    vSrc.includes("IntegrityMismatchError") &&
    vSrc.includes("UnlistedResourceError") &&
    vSrc.includes("SelfClaimMismatchError") &&
    !/allowInsecure|softFail|skipVerify|bypassIntegrity/i.test(vSrc)
}
emit("hard-fail-integrity", hardFailOk ? "pass" : "fail", {
  note: hardFailOk ? "hard-fail SRI invariants enforced without bypass flags" : "verifier missing or exposes soft-fail flag",
})
