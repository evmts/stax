import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/mcp/auth", owner: "agent-protocol", owns: ["src/auth.ts", "src/auth.test.ts"], tier: "fable" }),
  unit({
    id: "@stax/mcp/server",
    owner: "agent-protocol",
    owns: ["src/server.ts", "src/chat-channel.ts", "src/chat-channel.test.ts"],
    deps: ["@stax/mcp/auth"],
    tier: "fable",
  }),
  unit({
    id: "@stax/mcp/stdio",
    owner: "agent-protocol",
    owns: ["src/stdio.ts", "src/stdio.e2e.test.ts"],
    deps: ["@stax/mcp/server"],
    tier: "sol",
  }),
  unit({
    id: "@stax/mcp/index",
    owner: "agent-protocol",
    owns: ["src/index.ts", "src/mcp.test.ts", "src/skill.test.ts"],
    deps: ["@stax/mcp/auth", "@stax/mcp/server", "@stax/mcp/stdio"],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/mcp", units)
