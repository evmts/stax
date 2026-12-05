import { definePackage, unit } from "../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/infra/config", owner: "edge-infra", owns: ["src/config.ts"], tier: "fable" }),
  unit({ id: "@stax/infra/worker", owner: "edge-infra", owns: ["src/worker.ts"], deps: ["@stax/infra/config"], tier: "opus" }),
  unit({
    id: "@stax/infra/alchemy",
    owner: "edge-infra",
    owns: ["alchemy.run.ts", "src/infra.test.ts"],
    deps: ["@stax/infra/config", "@stax/infra/worker"],
    tier: "sol",
  }),
]

export const Package = definePackage("infra", units)
