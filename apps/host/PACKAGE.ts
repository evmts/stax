import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/host/layers", owner: "app-shell", owns: ["src/layers.ts"], tier: "opus" }),
  unit({ id: "@stax/host/model", owner: "app-shell", owns: ["src/model.ts"], deps: ["@stax/host/layers"], tier: "fable" }),
  unit({ id: "@stax/host/view", owner: "app-shell", owns: ["src/view.ts", "src/theme.css"], deps: ["@stax/host/model"], tier: "opus" }),
  unit({
    id: "@stax/host/main",
    owner: "app-shell",
    owns: ["src/main.ts", "src/index.ts", "src/host.test.ts", "index.html", "vite.config.ts"],
    deps: ["@stax/host/layers", "@stax/host/model", "@stax/host/view"],
    tier: "sol",
  }),
]

export const Package = definePackage("apps/host", units)
