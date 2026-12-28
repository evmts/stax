// Regression tests for check-graph.mjs and the lint target inputs.
// Run: node .smithers/check-graph.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceDirs = [
  ...["packages", "apps"].flatMap((top) => readdirSync(join(root, top)).map((name) => `${top}/${name}`)),
  "infra",
]
const inputs = [
  "package.json",
  "PACKAGE.ts",
  "tsconfig.json",
  ".smithers/check-graph.mjs",
  ".smithers/FACTORY.ts",
  ".smithers/factory.json",
  ".smithers/flows",
  ".smithers/workflows",
  "factory/lib",
  "factory/smithers.ts",
  "factory/unit.ts",
  ...workspaceDirs.flatMap((dir) => [`${dir}/package.json`, `${dir}/PACKAGE.ts`]),
]

function runCheck({ edit, editPackage, flags = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stax-graph-"))
  try {
    for (const input of inputs) {
      if (!existsSync(join(root, input))) continue
      mkdirSync(dirname(join(dir, input)), { recursive: true })
      cpSync(join(root, input), join(dir, input), { recursive: true })
    }
    if (edit) {
      const target = join(dir, ".smithers/factory.json")
      const projection = JSON.parse(readFileSync(target, "utf8"))
      edit(projection)
      writeFileSync(target, JSON.stringify(projection))
    }
    if (editPackage) {
      const target = join(dir, "PACKAGE.ts")
      writeFileSync(target, editPackage(readFileSync(target, "utf8")))
    }
    return spawnSync(process.execPath, [...flags, join(dir, ".smithers/check-graph.mjs")], {
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: [join(root, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(delimiter) },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("loads TypeScript inputs when Node does not strip types by default", () => {
  const flag = ["--strip-types", "--experimental-strip-types"].find((name) =>
    process.allowedNodeEnvironmentFlags.has(name),
  )
  const result = runCheck({ flags: flag ? [flag.replace("--", "--no-")] : [] })
  assert.equal(result.status, 0, result.stderr)
})

for (const [name, edit, expected] of [
  ["non-string flow path", (json) => { json.flows[0].path = 123 }, /invalid flow catalog entry/],
  ["whitespace flow id", (json) => { json.flows[0].id = " " }, /invalid flow catalog entry/],
  ["dispatcher rule", (json) => { json.on[0].description += " changed" }, /on rule .* differs/],
  ["issue transition", (json) => { json.issueTransitions[0].title += " changed" }, /issue transition .* differs/],
  ["flow summary", (json) => { json.flows[0].summary += " changed" }, /flow .* differs/],
  ["protected path", (json) => json.github.protectedPaths.push("fixture-only"), /github policy differs/],
  ["trigger cron", (json) => {
    const trigger = json.contributes.triggers.find((row) => row.on === "cron")
    trigger.cron = trigger.cron === "0 7 * * *" ? "0 8 * * *" : "0 7 * * *"
  }, /trigger .* differs/],
]) {
  test(`rejects ${name} drift between FACTORY.ts and factory.json`, () => {
    const result = runCheck({ edit })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, expected)
  })
}

for (const [input, expected] of [
  ['S.file("pnpm-lock.yaml"),', /missing lint input: pnpm-lock\.yaml/],
  ['S.glob("fuzz/**"),', /missing lint input: fuzz\/\*\*\/\*\.ts/],
]) {
  test(`rejects commented-out lint input ${input}`, () => {
    const result = runCheck({ editPackage: (source) => source.replace(input, `// ${input}`) })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, expected)
  })
}

for (const [name, editPackage, expected] of [
  ["a lint target without an input list", (source) => source.replace("const lint = S.Shell.Test({", "const lint = S.Shell.Run({"), /lint target has no input list/],
  ["an excluded lint glob", (source) => source.replace('S.glob("fuzz/**"),', 'S.glob("fuzz/**", { exclude: ["fuzz/**"] }),'), /missing lint input: fuzz\/\*\*\/\*\.ts/],
  ["a lint glob list with an exclusion", (source) => source.replace('S.glob("fuzz/**"),', 'S.glob(["fuzz/**", "!fuzz/**"]),'), /missing lint input: fuzz\/\*\*\/\*\.ts/],
]) {
  test(`rejects ${name}`, () => {
    const result = runCheck({ editPackage })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, expected)
  })
}

for (const list of ['S.glob(["fuzz/**", "missing/**"]),', '...S.glob(["fuzz/**", "missing/**"]),']) {
  test(`accepts lint globs declared as ${list}`, () => {
    const result = runCheck({
      editPackage: (source) => {
        assert.ok(source.includes('S.glob("fuzz/**"),'))
        return source.replace('S.glob("fuzz/**"),', list)
      },
    })
    assert.equal(result.status, 0, result.stderr)
  })
}
