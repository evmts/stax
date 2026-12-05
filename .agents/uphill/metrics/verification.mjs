import { existsSync } from "node:fs"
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
emit("lean-proof-modules", moduleFiles.length, { target: 3 })
emit("lean-theorem-count", theoremCount, { target: 15 })
