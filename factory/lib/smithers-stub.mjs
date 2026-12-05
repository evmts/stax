// Inert proxy for `@smthrs/targets` so PACKAGE.ts and factory/smithers.ts can be inspected
// in lightweight Node scripts (such as .smithers/check-graph.mjs) without requiring native Smithers runtime.
const inert = new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : inert),
  apply: () => inert,
  construct: () => inert,
})

export const Smithers = inert
export default inert
