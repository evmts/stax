import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/mcp/server", owner: "agent-protocol", owns: ["src/server.ts"], tier: "fable" }),
  unit({
    id: "@stax/mcp/stdio",
    owner: "agent-protocol",
    owns: ["src/stdio.ts"],
    deps: ["@stax/mcp/server"],
    tier: "sol",
  }),
  unit({
    id: "@stax/mcp/index",
    owner: "agent-protocol",
    owns: ["src/index.ts", "src/mcp.test.ts"],
    deps: ["@stax/mcp/server", "@stax/mcp/stdio"],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/mcp", units)
