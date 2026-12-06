import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/node/router", owner: "evm-runtime", owns: ["src/router.ts"], tier: "opus" }),
  unit({
    id: "@stax/node/abi-inspector",
    owner: "evm-runtime",
    owns: ["src/abi-inspector.ts", "src/trace-simulator.ts"],
    deps: ["@stax/node/router"],
    tier: "opus",
  }),
  unit({
    id: "@stax/node/node",
    owner: "evm-runtime",
    owns: ["src/node.ts"],
    deps: ["@stax/node/router", "@stax/node/abi-inspector"],
    tier: "fable",
  }),
  unit({
    id: "@stax/node/index",
    owner: "evm-runtime",
    owns: ["src/index.ts", "src/node.test.ts"],
    deps: ["@stax/node/router", "@stax/node/abi-inspector", "@stax/node/node"],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/node", units)
