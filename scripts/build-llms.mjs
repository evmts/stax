#!/usr/bin/env node
// Generates compact docs/llms.txt (<= 1.5 KiB doors index) and full concatenated
// docs/llms-full.txt from docs/*.md + wiki/Home.md.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const DOCS_DIR = path.join(ROOT, "docs")
const WIKI_HOME = path.join(ROOT, "wiki/Home.md")

const GUIDE_ORDER = [
  { file: "quickstart.md", summary: "60s MCP setup, Effect 4 + VibeLang scaffold, tests, SRI seal, Desktop" },
  { file: "trustless-apps.md", summary: "Base AppEntrypoint, Vite SRI, stax.json, hard-fail UX, Data Broker" },
  { file: "effect-services.md", summary: "EIP-6963 ServiceRegistry, Wallet isolation, Explorer, Sync, v1.1 Channels" },
  { file: "code-mode-mcp.md", summary: "Single run tool, JSON boundary, smotc_/sme_ auth, personOnly refusal" },
  { file: "formal-verification.md", summary: "Lean 4 proofs (0 sorry), stax-oracle, Foundry invariants, Uphill" },
  { file: "billing-vault.md", summary: "Base StaxBillingVault 3-bucket USDC+ETH escrow & permissionless reclaim" },
]

const llmsLines = [
  "# Stax: Agent Doors Index (llms.txt)",
  "",
  "Local-first Ethereum framework and trustless wallet browser (Effect 4, stock VibeLang, @effect/ui, Smithers, @tevm/effect, voltaire-effect, Electrobun, Foundry, Lean 4, Uphill).",
  "",
  "## Developer Guides",
  ...GUIDE_ORDER.map((g) => `- docs/${g.file}: ${g.summary}`),
  "- docs/llms-full.txt: Full concatenated reference bundle",
  "",
  "## Wiki & Quality Reports",
  "- wiki/Home.md: Code-synced Obsidian wiki index",
  "- apps/host/public/audit/report.json: 6-category Uphill Lighthouse audit",
  "- benchmarks/latest.json: Throughput, latency, and gzip footprint benchmarks",
  "",
  "## Source Entrypoints",
  "- WORKSPACE.ts, PACKAGE.ts: Smithers target graph",
  "- contracts/src/{AppEntrypoint,StaxBillingVault}.sol: Base registry & vault",
  "- packages/{core,services,integrity,node,mcp}/src/index.ts: Universal packages",
  "- apps/{host,desktop}/src/: Pure-DI host shell & Electrobun native host",
  "- infra/alchemy.run.ts: Alchemy-Effect Cloudflare IaC",
  "- formal/StaxFormal/*.lean: Lean 4 formal proofs (0 sorry)",
]

const llmsShort = `${llmsLines.join("\n")}\n`
const shortBytes = Buffer.byteLength(llmsShort, "utf8")
if (shortBytes > 1536) {
  process.stderr.write(`docs/llms.txt exceeds 1.5 KiB budget (${shortBytes} B > 1536 B)\n`)
  process.exit(1)
}

function sanitizeForPublicBundle(text) {
  // Normalize em-dashes from read-only wiki sources without modifying wiki/
  return text.replace(/ \u2014 /g, ": ").replace(/\u2014/g, "-")
}

const sections = [
  "# Stax Full Documentation Bundle (llms-full.txt)",
  "",
  `Generated from docs/*.md and wiki/Home.md for evmts/stax (stack.tevm.sh).`,
  "",
  "## Table of Contents",
  ...GUIDE_ORDER.map((g, i) => `${i + 1}. docs/${g.file}: ${g.summary}`),
  `${GUIDE_ORDER.length + 1}. wiki/Home.md: Code-synced Obsidian wiki index`,
]

for (const guide of GUIDE_ORDER) {
  const fullPath = path.join(DOCS_DIR, guide.file)
  if (!fs.existsSync(fullPath)) {
    process.stderr.write(`Missing guide: docs/${guide.file}\n`)
    process.exit(1)
  }
  const body = sanitizeForPublicBundle(fs.readFileSync(fullPath, "utf8").trim())
  sections.push("", "---", "", `<!-- source: docs/${guide.file} -->`, "", body)
}

if (fs.existsSync(WIKI_HOME)) {
  const wikiBody = sanitizeForPublicBundle(fs.readFileSync(WIKI_HOME, "utf8").trim())
  sections.push("", "---", "", "<!-- source: wiki/Home.md -->", "", wikiBody)
}

const llmsFull = `${sections.join("\n")}\n`

fs.mkdirSync(DOCS_DIR, { recursive: true })
fs.writeFileSync(path.join(DOCS_DIR, "llms.txt"), llmsShort, "utf8")
fs.writeFileSync(path.join(DOCS_DIR, "llms-full.txt"), llmsFull, "utf8")

process.stdout.write(
  `Generated docs/llms.txt (${shortBytes} B <= 1536 B) and docs/llms-full.txt (${Buffer.byteLength(llmsFull, "utf8")} B, ${GUIDE_ORDER.length} guides + wiki/Home.md)\n`,
)
