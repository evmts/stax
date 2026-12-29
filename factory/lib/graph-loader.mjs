// Only the graph declarations are imported. No Smithers runtime or workflow runs.
import { readFileSync } from "node:fs"
import Module, { createRequire } from "node:module"

const stub = new URL("./smithers-stub.mjs", import.meta.url).href
const declarations = new Set(
  ["../smithers.ts", "../unit.ts", "../../.smithers/FACTORY.ts", "../../PACKAGE.ts"].map(
    (file) => new URL(file, import.meta.url).href,
  ),
)

export function resolve(specifier, context, next) {
  return specifier === "@smthrs/targets" ? { url: stub, shortCircuit: true } : next(specifier, context)
}

export function load(url, context, next) {
  if (process.features.typescript || !declarations.has(url)) return next(url, context)
  const text = readFileSync(new URL(url), "utf8")
  // Node 22.15 doesn't enable native type stripping by default. On early
  // Node 22 releases without the stripping API use the workspace compiler.
  let source
  if (Module.stripTypeScriptTypes) {
    source = Module.stripTypeScriptTypes(text)
  } else {
    const ts = createRequire(import.meta.url)("typescript")
    source = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText
  }
  return { format: "module", source, shortCircuit: true }
}
