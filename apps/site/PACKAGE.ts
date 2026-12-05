import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/site/data", owner: "app-shell", owns: ["src/data.ts"], tier: "opus" }),
  unit({ id: "@stax/site/ui", owner: "app-shell", owns: ["src/site.css", "src/main.ts", "index.html"], deps: ["@stax/site/data"], tier: "fable" }),
  unit({ id: "@stax/site/tests", owner: "app-shell", owns: ["src/site.test.ts", "vite.config.ts"], deps: ["@stax/site/ui"], tier: "sol" }),
]

export const Package = definePackage("apps/site", units)
