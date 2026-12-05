import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { emit, readText, ROOT, walkFiles } from "./_lib.mjs"

const wikiDir = join(ROOT, "wiki")
const wikiFiles = walkFiles(wikiDir, ".md")
emit("wiki-pages", wikiFiles.length, { target: 1 })

const wikiBasenames = new Set(
  wikiFiles.map((f) => f.replace(/^wiki\//, "").replace(/\.md$/i, "").toLowerCase()),
)

const mdToCheck = [
  ...(existsSync(join(ROOT, "README.md")) ? ["README.md"] : []),
  ...(existsSync(join(ROOT, "AGENTS.md")) ? ["AGENTS.md"] : []),
  ...wikiFiles,
]

let brokenLinks = 0
let firstBroken = ""

for (const file of mdToCheck) {
  const src = readText(file).replace(/```[\s\S]*?```/g, "")
  for (const m of src.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const target = m[1]
    if (/^(?:https?:|mailto:|#)/.test(target)) continue
    const resolved = resolve(dirname(join(ROOT, file)), target)
    if (!existsSync(resolved)) {
      brokenLinks++
      if (!firstBroken) firstBroken = `${file} -> ${target}`
    }
  }
  for (const m of src.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
    const raw = m[1].trim().toLowerCase()
    const slug = raw.replace(/\s+/g, "-")
    if (!wikiBasenames.has(slug) && !wikiBasenames.has(raw)) {
      brokenLinks++
      if (!firstBroken) firstBroken = `${file} -> [[${m[1]}]]`
    }
  }
}

emit("wiki-links-valid", brokenLinks === 0 && mdToCheck.length > 0 ? "pass" : "fail", {
  note:
    brokenLinks === 0
      ? `${mdToCheck.length} markdown doc(s) checked (${wikiFiles.length} in wiki/), 0 broken links`
      : `${brokenLinks} broken link(s) (first: ${firstBroken})`,
})

const mythicalJsonPath = join(ROOT, ".smithers/mythical/history.json")
let mythicalOk = false
let mythicalNote = "missing .smithers/mythical/history.json"
if (existsSync(mythicalJsonPath)) {
  try {
    const parsed = JSON.parse(readText(".smithers/mythical/history.json"))
    if (Array.isArray(parsed.epics) && parsed.epics.length >= 5 && parsed.vcs === "jj") {
      mythicalOk = true
      mythicalNote = `${parsed.epics.length} epics tracked via jj`
    }
  } catch {
    mythicalNote = "invalid JSON"
  }
}
emit("mythical-history-fresh", mythicalOk ? "pass" : "fail", { note: mythicalNote })
