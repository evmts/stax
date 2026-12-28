// Inert proxy for `@smthrs/targets` so PACKAGE.ts and factory/smithers.ts can be inspected
// in lightweight Node scripts (such as .smithers/check-graph.mjs) without requiring native Smithers runtime.
// Capture the factory projection and declared target inputs without running commands.
const capture = new Set(["Flow", "Factory", "Policy", "Package", "Test"])
const identity = (value) => value
// Same shapes as Smithers: a list returns one glob per positive pattern, each with the `!` entries as exclusions.
const glob = (pattern, { exclude = [] } = {}) => {
  if (typeof pattern === "string") return { kind: "glob", path: pattern, exclude }
  const excluded = pattern.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1))
  return pattern.filter((entry) => !entry.startsWith("!")).map((path) => ({ kind: "glob", path, exclude: excluded }))
}
const inert = new Proxy(function () {}, {
  get: (_, key) => {
    if (capture.has(key)) return identity
    if (key === "file") return (path) => ({ kind: "file", path })
    if (key === "glob") return glob
    return key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : inert
  },
  apply: () => inert,
  construct: () => inert,
})

export const Smithers = inert
export default inert
