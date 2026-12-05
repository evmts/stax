import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { discoverWorkspacePackages, emit, readText, ROOT, walkFiles } from "./_lib.mjs"

function runCheck(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  })
  if (res.status === 0) {
    return { ok: true, note: undefined }
  }
  const combined = `${res.stderr || ""}\n${res.stdout || ""}`.trim()
  const firstLine = combined.split("\n").find((l) => l.trim().length > 0) || res.error?.message || "failed"
  return { ok: false, note: firstLine.slice(0, 140) }
}

const localVibelang = join(ROOT, "node_modules/.bin/vibelang")
const vibelangCmd = existsSync(localVibelang) ? localVibelang : "vibelang"
const typecheck = runCheck(vibelangCmd, ["-p", "tsconfig.json", "--noEmit"])
emit("vibelang-typecheck", typecheck.ok ? "pass" : "fail", {
  note: typecheck.ok ? "vibelang -p tsconfig.json --noEmit passed" : typecheck.note,
})

const graph = runCheck(process.execPath, [join(ROOT, ".smithers/check-graph.mjs")])
emit("graph-parity", graph.ok ? "pass" : "fail", {
  note: graph.ok ? "factory/smithers.ts matches workspace package.json & PACKAGE.ts" : graph.note,
})

const workspacePkgs = discoverWorkspacePackages()
let pkgsWithTests = 0
for (const pkg of workspacePkgs) {
  const tests = walkFiles(join(ROOT, pkg), [".test.ts", ".test.vibe", ".test.mjs"])
  if (tests.length > 0) pkgsWithTests++
}
const testRatioPct = workspacePkgs.length > 0 ? Math.round((pkgsWithTests / workspacePkgs.length) * 100) : 0
emit("package-test-ratio", testRatioPct, {
  target: 100,
  note: `${pkgsWithTests}/${workspacePkgs.length} workspace packages have test suites`,
})

const allGraphRoots = [
  ...workspacePkgs,
  ...(existsSync(join(ROOT, "contracts")) ? ["contracts"] : []),
  ...(existsSync(join(ROOT, "formal")) ? ["formal"] : []),
]
let withPackageTs = 0
const missingPkgTs = []
for (const dir of allGraphRoots) {
  if (existsSync(join(ROOT, dir, "PACKAGE.ts"))) withPackageTs++
  else missingPkgTs.push(dir)
}
const pkgTsPct = allGraphRoots.length > 0 ? Math.round((withPackageTs / allGraphRoots.length) * 100) : 0
emit("package-ts-completeness", pkgTsPct, {
  target: 100,
  note:
    missingPkgTs.length === 0
      ? `${withPackageTs}/${allGraphRoots.length} packages & roots declare PACKAGE.ts`
      : `missing PACKAGE.ts: ${missingPkgTs.join(", ")}`,
})

let todoHits = 0
let firstTodo = ""
for (const pkg of workspacePkgs) {
  const files = walkFiles(join(ROOT, pkg, "src"), [".vibe", ".ts", ".mjs"]).filter(
    (f) => !f.includes(".test.") && !f.includes(".proof."),
  )
  for (const f of files) {
    const src = readText(f)
    if (/(?:\/\/|\/\*|#)\s*(?:TODO|FIXME|XXX|HACK)\b/.test(src)) {
      todoHits++
      if (!firstTodo) firstTodo = f
    }
  }
}
emit("no-todo-markers", todoHits === 0 ? "pass" : "fail", {
  note: todoHits === 0 ? "0 unresolved TODO/FIXME markers" : `${todoHits} file(s), first: ${firstTodo}`,
})
