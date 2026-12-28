#!/usr/bin/env node
// Check workspace dependencies, PACKAGE.ts declarations and the shared fields
// of the Smithers factory declaration and its JSON projection.
import fs from "node:fs"
import Module from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import * as graphLoader from "../factory/lib/graph-loader.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
if (Module.registerHooks) {
  Module.registerHooks(graphLoader)
} else {
  // The synchronous hooks API was added in Node 22.15.
  Module.register("../factory/lib/graph-loader.mjs", import.meta.url)
}

const { packages } = await import("../factory/smithers.ts")
const { factory } = await import("./FACTORY.ts")
const { Package } = await import("../PACKAGE.ts")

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
// Inspect the active lint target. Comments and inputs on other targets do not count.
const { include } = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"))
// A glob with exclusions may cover nothing, so it does not count either.
const lintData = Package.targets.lint?.data
if (!Array.isArray(lintData)) problems.push("lint target has no input list")
const lintInputs = (Array.isArray(lintData) ? lintData.flat() : []).filter(({ exclude }) => (exclude?.length ?? 0) === 0)
for (const pattern of [...include, "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
  const covered = lintInputs.some(({ kind, path: input }) =>
    kind === "glob"
      ? input === pattern || (input.endsWith("/**") && pattern.startsWith(input.slice(0, -2)))
      : kind === "file" && input === pattern && !pattern.includes("*"),
  )
  if (!covered) problems.push(`missing lint input: ${pattern}`)
}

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

// Verify .smithers/factory.json projection, flow catalog, and trigger schema invariants
const factoryJsonPath = path.join(root, ".smithers/factory.json")
if (!fs.existsSync(factoryJsonPath)) {
  problems.push("missing .smithers/factory.json")
} else {
  const factoryJson = JSON.parse(fs.readFileSync(factoryJsonPath, "utf8"))
  const flowRows = Array.isArray(factoryJson.flows) ? factoryJson.flows : []
  const flowIds = new Set()
  for (const row of flowRows) {
    if (typeof row?.id !== "string" || !row.id.trim() || typeof row.path !== "string" || !row.path.trim()) {
      problems.push(`invalid flow catalog entry in .smithers/factory.json: ${JSON.stringify(row)}`)
      continue
    }
    if (flowIds.has(row.id)) {
      problems.push(`duplicate flow id "${row.id}" in .smithers/factory.json`)
    }
    flowIds.add(row.id)
    if (!fs.existsSync(path.join(root, row.path))) {
      problems.push(`flow "${row.id}" points to missing path ${row.path}`)
    }
  }

  // Compare the shared declaration fields. The projection adds runtime-only flow metadata.
  const drift = (what) => problems.push(`${what} differs between .smithers/FACTORY.ts and .smithers/factory.json`)
  const compareRows = (label, key, source, projected) => {
    const rows = Array.isArray(projected) ? projected : []
    for (const id of new Set([...source, ...rows].map((row) => row?.[key]))) {
      const matching = (list) => list.filter((row) => row?.[key] === id)
      if (!isDeepStrictEqual(matching(source), matching(rows))) drift(`${label} ${JSON.stringify(id)}`)
    }
  }
  const triggerKinds = { Push: "github.push", PullRequest: "github.pull_request", Cron: "cron", Manual: "manual" }
  if (factory.summary !== factoryJson.summary) drift("summary")
  if (!isDeepStrictEqual(factory.github, factoryJson.github)) drift("github policy")
  compareRows(
    "flow",
    "id",
    factory.flows.map(({ flow, summary, featured }) => ({ id: flow, summary, featured })),
    flowRows.map((row) => ({ id: row?.id, summary: row?.summary, featured: row?.featured })),
  )
  compareRows(
    "on rule",
    "event",
    Object.entries(factory.on).map(([event, rule]) => ({ event, ...rule })),
    factoryJson.on,
  )
  compareRows("issue transition", "id", factory.issueTransitions, factoryJson.issueTransitions)
  compareRows(
    "trigger",
    "title",
    Object.values(factory.triggers).map(({ flow, title, on: { _tag, ...binding } }) => ({
      on: triggerKinds[_tag],
      flow,
      title,
      ...binding,
    })),
    factoryJson.contributes?.triggers,
  )

  // Every .smithers/flows/<id>/flow.ts on disk must be declared in factory.json
  const flowsDir = path.join(root, ".smithers/flows")
  if (fs.existsSync(flowsDir)) {
    for (const entry of fs.readdirSync(flowsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(flowsDir, entry.name, "flow.ts")
      if (fs.existsSync(candidate) && !flowIds.has(entry.name)) {
        problems.push(`discovered flow .smithers/flows/${entry.name}/flow.ts is missing from .smithers/factory.json`)
      }
    }
  }

  if (!Array.isArray(factoryJson.on) || factoryJson.on.length === 0) {
    problems.push(".smithers/factory.json must declare a non-empty Dispatcher `on` rule array")
  } else {
    for (const rule of factoryJson.on) {
      const ruleFlows = Array.isArray(rule?.flow) ? rule.flow : [rule?.flow]
      for (const fid of ruleFlows) {
        if (typeof fid !== "string" || !flowIds.has(fid)) {
          problems.push(`factory.json on[${JSON.stringify(rule?.event)}] references undeclared flow ${JSON.stringify(fid)}`)
        }
      }
    }
  }

  const triggers = factoryJson?.contributes?.triggers
  if (triggers !== undefined) {
    if (!Array.isArray(triggers)) {
      problems.push(".smithers/factory.json contributes.triggers must be an array")
    } else {
      for (const t of triggers) {
        if (!t?.title || typeof t.title !== "string") {
          problems.push(`factory.json trigger missing required "title": ${JSON.stringify(t)}`)
        }
        if (!t?.flow || !flowIds.has(t.flow)) {
          problems.push(`factory.json trigger "${t?.title ?? t?.id ?? "?"}" references undeclared flow ${JSON.stringify(t?.flow)}`)
        }
        if (t && typeof t === "object" && "schedule" in t) {
          problems.push(`factory.json trigger "${t?.title ?? t?.id ?? "?"}" uses legacy "schedule" key; CronTrigger requires "cron"`)
        }
        if (t?.on === "cron") {
          if (typeof t.cron !== "string" || !/^\S+( \S+){4}$/.test(t.cron)) {
            problems.push(`factory.json cron trigger "${t?.title ?? "?"}" must specify a valid 5-field "cron" expression`)
          }
        }
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`stax build graph check failed:\n  ${problems.join("\n  ")}`)
  process.exit(1)
}
console.log(`stax build graph ok: ${Object.keys(actual).length} workspace packages + contracts + formal + factory.json verified (acyclic, PACKAGE.ts complete)`)
