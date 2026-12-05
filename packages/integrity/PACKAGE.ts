import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/integrity/verifier", owner: "security-integrity", owns: ["src/verifier.ts"], tier: "fable" }),
  unit({
    id: "@stax/integrity/vite-plugin",
    owner: "security-integrity",
    owns: ["src/vite-plugin.ts"],
    deps: ["@stax/integrity/verifier"],
    tier: "opus",
  }),
  unit({
    id: "@stax/integrity/index",
    owner: "security-integrity",
    owns: ["src/index.ts", "src/integrity.test.ts"],
    deps: ["@stax/integrity/verifier", "@stax/integrity/vite-plugin"],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/integrity", units)
