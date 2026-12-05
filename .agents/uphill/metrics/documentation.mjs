import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { emit, fileBytes, formatBytes, readText, ROOT, walkFiles } from "./_lib.mjs"

const wikiDir = join(ROOT, "wiki")
const wikiFiles = walkFiles(wikiDir, ".md")
const docsFiles = walkFiles(join(ROOT, "docs"), ".md")

emit("wiki-pages", wikiFiles.length, {
  target: 7,
  note: `${wikiFiles.length} Obsidian wiki pages + ${docsFiles.length} developer guides`,
})

const wikiBasenames = new Set(
  wikiFiles.map((f) => f.replace(/^wiki\//, "").replace(/\.md$/i, "").toLowerCase()),
)

const mdToCheck = [
  ...(existsSync(join(ROOT, "README.md")) ? ["README.md"] : []),
  ...(existsSync(join(ROOT, "AGENTS.md")) ? ["AGENTS.md"] : []),
  ...wikiFiles,
  ...docsFiles,
]

let brokenLinks = 0
let firstBroken = ""

for (const file of mdToCheck) {
  const src = readText(file)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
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
      ? `${mdToCheck.length} markdown doc(s) checked (${wikiFiles.length} wiki, ${docsFiles.length} guides), 0 broken links`
      : `${brokenLinks} broken link(s) (first: ${firstBroken})`,
})

const llmsShort = "docs/llms.txt"
const llmsFull = "docs/llms-full.txt"
const hasShort = existsSync(join(ROOT, llmsShort))
const hasFull = existsSync(join(ROOT, llmsFull))
const shortBytes = hasShort ? fileBytes(llmsShort) : 0
const fullBytes = hasFull ? fileBytes(llmsFull) : 0
const llmsOk = hasShort && hasFull && shortBytes > 0 && shortBytes <= 1536 && fullBytes > shortBytes

emit("llms-txt-present", llmsOk ? "pass" : "fail", {
  note: llmsOk
    ? `docs/llms.txt (${shortBytes}B <= 1.5KiB) + docs/llms-full.txt (${formatBytes(fullBytes)})`
    : `short=${hasShort ? `${shortBytes}B` : "missing"}, full=${hasFull ? formatBytes(fullBytes) : "missing"}`,
})

let docsWithDiagram = 0
let firstMissingDiagram = ""
for (const file of docsFiles) {
  const src = readText(file)
  if (/```mermaid\b/.test(src)) {
    docsWithDiagram++
  } else if (!firstMissingDiagram) {
    firstMissingDiagram = file
  }
}
const diagramOk = docsFiles.length >= 6 && docsWithDiagram === docsFiles.length
emit("docs-diagram-first", diagramOk ? "pass" : "fail", {
  note: diagramOk
    ? `${docsWithDiagram}/${docsFiles.length} docs/*.md open with Mermaid diagrams`
    : `${docsWithDiagram}/${docsFiles.length} docs have Mermaid diagrams${firstMissingDiagram ? ` (missing: ${firstMissingDiagram})` : ""}`,
})

const proseFiles = [
  ...docsFiles,
  ...(hasShort ? [llmsShort] : []),
]
let proseIssues = 0
let firstProseIssue = ""
for (const file of proseFiles) {
  const stripped = readText(file)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
  if (stripped.includes("\u2014")) {
    proseIssues++
    if (!firstProseIssue) firstProseIssue = `${file} contains em-dash`
  }
  if (stripped.includes(";")) {
    proseIssues++
    if (!firstProseIssue) firstProseIssue = `${file} contains prose semicolon`
  }
}
emit("docs-prose-hygiene", proseFiles.length > 0 && proseIssues === 0 ? "pass" : "fail", {
  note:
    proseIssues === 0
      ? `${proseFiles.length} public doc(s) checked: 0 em-dashes, 0 prose semicolons`
      : `${proseIssues} issue(s) (${firstProseIssue})`,
})

const mythicalJsonPath = join(ROOT, ".smithers/mythical/history.json")
const mythicalMdPath = join(ROOT, "wiki/Mythical-History.md")
let mythicalOk = false
let mythicalNote = "missing .smithers/mythical/history.json"
if (existsSync(mythicalJsonPath) && existsSync(mythicalMdPath)) {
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
