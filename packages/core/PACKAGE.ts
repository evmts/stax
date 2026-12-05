import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/core/errors", owner: "platform-core", owns: ["src/errors.ts"], tier: "sol" }),
  unit({ id: "@stax/core/schemas", owner: "platform-core", owns: ["src/schemas.ts"], deps: ["@stax/core/errors"], tier: "sol" }),
  unit({ id: "@stax/core/index", owner: "platform-core", owns: ["src/index.ts", "src/core.test.ts"], deps: ["@stax/core/schemas", "@stax/core/errors"], tier: "sol" }),
]

export const Package = definePackage("packages/core", units)
