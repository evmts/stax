export interface CustomSwapConfig {
  readonly slippageBps: number
  readonly quickPresets: ReadonlyArray<string>
  readonly defaultAmountEth: string
}

/** Normalize a human app name into a safe lowercase slug. */
export function sanitizeAppSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "")
  return cleaned || "my-swap"
}

/** Generate clean, readable stock `@effect/ui` + `@stax/node` source for a custom JIT swap app. */
export function generateCustomSwapSource(name: string, config: CustomSwapConfig): string {
  const slippagePct = (config.slippageBps / 100).toFixed(config.slippageBps % 100 === 0 ? 1 : 2)
  const presets = config.quickPresets.map((p) => `"${p}"`).join(", ")
  return [
    `// ${name}: JIT Stax app (Effect 4 + @effect/ui + @stax/node)`,
    `import { StaxNode } from "@stax/node"`,
    `import { WalletService } from "@stax/services"`,
    ``,
    `export const appConfig = {`,
    `  name: "${name}",`,
    `  chain: "base",`,
    `  maxSlippageBps: ${config.slippageBps}, // ${slippagePct}%`,
    `  quickAmountsEth: [${presets}],`,
    `  defaultAmountEth: "${config.defaultAmountEth}",`,
    `} as const`,
    ``,
    `export const previewSwap = (amountWei: bigint) =>`,
    `  StaxNode.simulateBeforeSign({ amountWei, maxSlippageBps: appConfig.maxSlippageBps })`,
  ].join("\n")
}
