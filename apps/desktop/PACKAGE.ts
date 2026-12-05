import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({
    id: "@stax/desktop/config",
    owner: "desktop-runtime",
    owns: ["electrobun.config.ts"],
    tier: "sol",
  }),
  unit({
    id: "@stax/desktop/main",
    owner: "desktop-runtime",
    owns: ["src/bun/main.ts", "src/bun/desktop.test.ts"],
    deps: ["@stax/desktop/config"],
    tier: "fable",
  }),
]

export const Package = definePackage("apps/desktop", units)
