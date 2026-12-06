import { defineConfig } from "vite"
import { staxIntegrityVitePlugin } from "@stax/integrity/vite"

export default defineConfig({
  plugins: [
    staxIntegrityVitePlugin({
      appName: "stax-site",
      appVersion: "0.1.0",
      capabilities: ["node:read"],
      sources: ["https://stack.tevm.sh/"],
    }),
  ],
  build: {
    cssCodeSplit: false,
    target: "es2022",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
})
