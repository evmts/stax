import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/host/layers", owner: "app-shell", owns: ["src/layers.ts"], tier: "opus" }),
  unit({
    id: "@stax/host/practice",
    owner: "app-shell",
    owns: ["src/practice.ts", "src/practice-math.ts"],
    deps: ["@stax/host/layers"],
    tier: "opus",
  }),
  unit({
    id: "@stax/host/jit",
    owner: "app-shell",
    owns: ["src/jit.ts", "src/jit-helpers.ts"],
    deps: ["@stax/host/practice"],
    tier: "opus",
  }),
  unit({
    id: "@stax/host/runtime",
    owner: "app-shell",
    owns: ["src/runtime.ts"],
    deps: ["@stax/host/layers", "@stax/host/practice", "@stax/host/jit"],
    tier: "opus",
  }),
  unit({
    id: "@stax/host/model",
    owner: "app-shell",
    owns: ["src/model.ts"],
    deps: ["@stax/host/layers", "@stax/host/practice", "@stax/host/jit"],
    tier: "fable",
  }),
  unit({
    id: "@stax/host/view",
    owner: "app-shell",
    owns: ["src/view.ts", "src/shell.ts", "src/sheet.ts", "src/browser-view.ts", "src/interactive-view.ts", "src/simulator-view.ts", "src/theme.css"],
    deps: ["@stax/host/model"],
    tier: "opus",
  }),
  unit({
    id: "@stax/host/main",
    owner: "app-shell",
    owns: ["src/main.ts", "src/host-ui.test.ts", "src/index.ts", "src/host.test.ts", "src/docs.test.ts", "index.html", "vite.config.ts"],
    deps: ["@stax/host/layers", "@stax/host/runtime", "@stax/host/model", "@stax/host/view"],
    tier: "sol",
  }),
]

export const Package = definePackage("apps/host", units)
