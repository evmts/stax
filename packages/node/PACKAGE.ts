import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/node/router", owner: "evm-runtime", owns: ["src/router.ts"], tier: "opus" }),
  unit({
    id: "@stax/node/abi-inspector",
    owner: "evm-runtime",
    owns: ["src/abi-inspector.ts", "src/trace-simulator.ts"],
    deps: ["@stax/node/router", "@stax/node/execution-engine"],
    tier: "opus",
  }),
  unit({
    id: "@stax/node/execution-engine",
    owner: "evm-runtime",
    owns: [
      "src/execution-engine.ts",
      "src/execution-engine-local.ts",
      "src/execution-engine-web.ts",
      "src/wasm-base64.d.ts",
      "src/world-state.ts",
    ],
    tier: "fable",
  }),
  unit({
    id: "@stax/node/dev-chain",
    owner: "evm-runtime",
    owns: ["src/dev-chain.ts", "src/dev-contracts.ts"],
    deps: ["@stax/node/abi-inspector"],
    tier: "opus",
  }),
  unit({
    id: "@stax/node/node",
    owner: "evm-runtime",
    owns: ["src/node.ts"],
    deps: ["@stax/node/router", "@stax/node/abi-inspector", "@stax/node/execution-engine"],
    tier: "fable",
  }),
  unit({
    id: "@stax/node/index",
    owner: "evm-runtime",
    owns: [
      "src/index.ts",
      "src/node.test.ts",
      "src/execution.test.ts",
      "src/witness-verifier.ts",
      "src/witness-verifier.test.ts",
    ],
    deps: [
      "@stax/node/router",
      "@stax/node/abi-inspector",
      "@stax/node/execution-engine",
      "@stax/node/dev-chain",
      "@stax/node/node",
    ],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/node", units)
