import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

export const ROOT = process.cwd()

export const SCAN_ROOTS = [
  "packages",
  "apps",
  "infra",
  "contracts/src",
  "formal/StaxFormal",
  ".smithers",
  "factory",
  "benchmarks",
  "scripts",
]

export function discoverWorkspacePackages() {
  const pkgs = []
  for (const top of ["packages", "apps"]) {
    const dir = join(ROOT, top)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const rel = `${top}/${entry.name}`
      if (existsSync(join(ROOT, rel, "package.json"))) {
        pkgs.push(rel)
      }
    }
  }
  if (existsSync(join(ROOT, "infra/package.json"))) {
    pkgs.push("infra")
  }
  return pkgs
}

export function quote(value) {
  const escaped = String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ")
  return `"${escaped}"`
}

export function emit(metric, value, opts = {}) {
  const parts = [metric]
  if (opts.item !== undefined) parts.push(quote(opts.item))
  parts.push(String(value))
  if (opts.target !== undefined) parts.push("target", String(opts.target))
  if (opts.note !== undefined) parts.push("note", quote(opts.note))
  const line = `${parts.join(" ")}\n`
  if (process.env.UPHILL_METRICS) {
    appendFileSync(process.env.UPHILL_METRICS, line)
  } else {
    process.stdout.write(line)
  }
}

export function walkFiles(dir, exts) {
  const extList = Array.isArray(exts) ? exts : [exts]
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === ".git" ||
      entry.name === ".jj" ||
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "out" ||
      entry.name === "artifacts" ||
      entry.name === "cache" ||
      entry.name === ".lake" ||
      entry.name === ".flows" ||
      entry.name === ".packages"
    ) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, extList))
    } else if (extList.some((ext) => entry.name.endsWith(ext))) {
      if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.vibe.ts")) continue
      out.push(relative(ROOT, full))
    }
  }
  return out.sort()
}

export function formatBytes(bytes) {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)}MB`
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(2)}kB`
  return `${bytes}B`
}

export function readText(relPath) {
  return readFileSync(join(ROOT, relPath), "utf8")
}

export function fileBytes(relPath) {
  return statSync(join(ROOT, relPath)).size
}
