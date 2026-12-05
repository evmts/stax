import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/node/router", owner: "evm-runtime", owns: ["src/router.ts"], tier: "opus" }),
  unit({
    id: "@stax/node/node",
    owner: "evm-runtime",
    owns: ["src/node.ts"],
    deps: ["@stax/node/router"],
    tier: "fable",
  }),
  unit({
    id: "@stax/node/index",
    owner: "evm-runtime",
    owns: ["src/index.ts", "src/node.test.ts"],
    deps: ["@stax/node/router", "@stax/node/node"],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/node", units)
