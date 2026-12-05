#!/usr/bin/env node
// Verifies that factory/smithers.ts `packages` matches every workspace package.json's
// workspace:* dependencies AND that every workspace package has a PACKAGE.ts declaration.
import fs from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const stub = pathToFileURL(path.join(root, "factory/lib/smithers-stub.mjs")).href
registerHooks({
  resolve: (spec, ctx, next) =>
    spec === "@smthrs/targets" ? { url: stub, shortCircuit: true } : next(spec, ctx),
})

const { packages } = await import(pathToFileURL(path.join(root, "factory/smithers.ts")).href)

const actual = {}
const missingPackageTs = []

function scanDir(relDir) {
  const pkgFile = path.join(root, relDir, "package.json")
  if (!fs.existsSync(pkgFile)) return
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"))
  const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }
  const deps = Object.keys(all)
    .filter((k) => String(all[k]).startsWith("workspace:"))
    .sort()
  actual[pkg.name] = { dir: relDir, deps }
  if (!fs.existsSync(path.join(root, relDir, "PACKAGE.ts"))) {
    missingPackageTs.push(`${pkg.name} (${relDir}/PACKAGE.ts)`)
  }
}

for (const top of ["packages", "apps"]) {
  const topDir = path.join(root, top)
  if (!fs.existsSync(topDir)) continue
  for (const name of fs.readdirSync(topDir).sort()) {
    const full = path.join(topDir, name)
    if (fs.statSync(full).isDirectory()) {
      scanDir(`${top}/${name}`)
    }
  }
}
if (fs.existsSync(path.join(root, "infra/package.json"))) {
  scanDir("infra")
}

// Non-JS recursive graph roots must also carry PACKAGE.ts
for (const extraRoot of ["contracts", "formal"]) {
  if (fs.existsSync(path.join(root, extraRoot)) && !fs.existsSync(path.join(root, extraRoot, "PACKAGE.ts"))) {
    missingPackageTs.push(`${extraRoot} (${extraRoot}/PACKAGE.ts)`)
  }
}

const declared = Object.fromEntries(
  Object.entries(packages).map(([k, v]) => [k, { dir: v.dir, deps: [...v.deps].sort() }]),
)

const problems = []
for (const name of new Set([...Object.keys(actual), ...Object.keys(declared)])) {
  const a = JSON.stringify(actual[name])
  const d = JSON.stringify(declared[name])
  if (a !== d) {
    problems.push(`${name}: package.json says ${a ?? "absent"}, factory/smithers.ts says ${d ?? "absent"}`)
  }
}
for (const m of missingPackageTs) {
  problems.push(`missing PACKAGE.ts for ${m}`)
}

// Verify acyclic dependency graph
const visited = new Set()
const stack = new Set()
function dfs(name) {
  if (stack.has(name)) {
    problems.push(`cycle detected involving ${name}`)
    return
  }
  if (visited.has(name)) return
  stack.add(name)
  for (const dep of declared[name]?.deps ?? []) {
    if (!declared[dep]) {
      problems.push(`${name} depends on undeclared workspace package ${dep}`)
    } else {
      dfs(dep)
    }
  }
  stack.delete(name)
  visited.add(name)
}
for (const name of Object.keys(declared)) dfs(name)

if (problems.length > 0) {
  console.error(`stax build graph check failed:\n  ${problems.join("\n  ")}`)
  process.exit(1)
}
console.log(`stax build graph ok: ${Object.keys(actual).length} workspace packages + contracts + formal verified (acyclic, PACKAGE.ts complete)`)
