// Inert proxy for `@smthrs/targets` so PACKAGE.ts and factory/smithers.ts can be inspected
// in lightweight Node scripts (such as .smithers/check-graph.mjs) without requiring native Smithers runtime.
// Capture the factory values as data so the JSON projection can be checked.
const capture = new Set(["Flow", "Factory", "Policy"])
const identity = (value) => value
const inert = new Proxy(function () {}, {
  get: (_, key) => {
    if (capture.has(key)) return identity
    return key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : inert
  },
  apply: () => inert,
  construct: () => inert,
})

export const Smithers = inert
export default inert
