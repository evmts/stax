import { defineConfig } from "vite"
import { staxIntegrityVitePlugin, wasmBase64Plugin } from "@stax/integrity/vite"

export default defineConfig({
  plugins: [
    // Inlines the ZEVM WebAssembly engine into the runtime chunk, under the integrity seal.
    wasmBase64Plugin(),
    staxIntegrityVitePlugin({
      appName: "stax-host",
      appVersion: "0.1.0",
      capabilities: ["wallet:read", "wallet:sign", "node:read", "node:fork", "explorer:read", "vfs:read", "vfs:write", "sync:room", "mcp:invoke"],
      sources: ["https://stack.tevm.sh/"],
    }),
  ],
  resolve: {
    dedupe: ["effect", "vibelang-runtime"],
  },
  build: {
    cssCodeSplit: false,
    target: "es2022",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
})
