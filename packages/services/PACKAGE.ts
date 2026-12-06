import { definePackage, unit } from "../../factory/smithers.ts"

export const units = [
  unit({ id: "@stax/services/registry", owner: "platform-services", owns: ["src/registry.ts"], tier: "sol" }),
  unit({ id: "@stax/services/wallet", owner: "platform-services", owns: ["src/wallet.ts"], tier: "fable" }),
  unit({
    id: "@stax/services/explorer",
    owner: "platform-services",
    owns: ["src/explorer.ts", "src/token-registry.ts"],
    tier: "sol",
  }),
  unit({ id: "@stax/services/vfs", owner: "platform-services", owns: ["src/vfs.ts"], tier: "sol" }),
  unit({ id: "@stax/services/sync", owner: "platform-services", owns: ["src/sync.ts"], tier: "opus" }),
  unit({ id: "@stax/services/channel", owner: "platform-services", owns: ["src/channel.ts"], tier: "fable" }),
  unit({ id: "@stax/services/ssrf", owner: "platform-services", owns: ["src/ssrf.ts"], tier: "fable" }),
  unit({
    id: "@stax/services/broker",
    owner: "platform-services",
    owns: ["src/broker.ts", "src/broker.test.ts"],
    deps: ["@stax/services/ssrf"],
    tier: "fable",
  }),
  unit({
    id: "@stax/services/sqlite-sync",
    owner: "platform-services",
    owns: ["src/sqlite-sync.ts", "src/sqlite-sync.test.ts"],
    deps: ["@stax/services/sync"],
    tier: "opus",
  }),
  unit({
    id: "@stax/services/index",
    owner: "platform-services",
    owns: ["src/index.ts", "src/services.test.ts"],
    deps: [
      "@stax/services/registry",
      "@stax/services/wallet",
      "@stax/services/explorer",
      "@stax/services/vfs",
      "@stax/services/sync",
      "@stax/services/channel",
      "@stax/services/ssrf",
      "@stax/services/broker",
    ],
    tier: "sol",
  }),
]

export const Package = definePackage("packages/services", units)
