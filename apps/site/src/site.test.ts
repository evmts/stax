import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { APP_STORY, CONTACT_SHEET, MCP_CLIENTS, SPECIMENS, SPEC_LEDGER } from "./data.ts"

const siteRoot = fileURLToPath(new URL("..", import.meta.url))
const publicDir = join(siteRoot, "public")

const BANNED_CLAIMS = [
  "fully autonomous",
  "guaranteed secure",
  "unlimited",
  "unhackable",
  "zero bugs",
  "revolutionizing",
]

describe("@stax/site Archival Instrument Folio marketing site", () => {
  it("backs every GIF specimen and 2x contact-sheet plate with real non-empty captured files", () => {
    expect(SPECIMENS.length).toBe(6)
    expect(CONTACT_SHEET.length).toBe(15)

    for (const s of SPECIMENS) {
      const gifPath = join(publicDir, s.gif.replace(/^\//, ""))
      const webmPath = join(publicDir, s.webm.replace(/^\//, ""))
      const mp4Path = join(publicDir, s.mp4.replace(/^\//, ""))
      const posterPath = join(publicDir, s.poster.replace(/^\//, ""))
      expect(existsSync(gifPath)).toBe(true)
      expect(statSync(gifPath).size).toBeGreaterThan(50_000)
      expect(existsSync(webmPath)).toBe(true)
      expect(statSync(webmPath).size).toBeGreaterThan(20_000)
      expect(existsSync(mp4Path)).toBe(true)
      expect(statSync(mp4Path).size).toBeGreaterThan(20_000)
      expect(existsSync(posterPath)).toBe(true)
      expect(statSync(posterPath).size).toBeGreaterThan(50_000)
    }

    for (const fig of CONTACT_SHEET) {
      const imgPath = join(publicDir, fig.src.replace(/^\//, ""))
      const webpPath = imgPath.replace(/\.png$/i, ".webp")
      const avifPath = imgPath.replace(/\.png$/i, ".avif")
      expect(existsSync(imgPath)).toBe(true)
      expect(statSync(imgPath).size).toBeGreaterThan(50_000)
      expect(existsSync(webpPath)).toBe(true)
      expect(statSync(webpPath).size).toBeGreaterThan(5_000)
      expect(existsSync(avifPath)).toBe(true)
      expect(statSync(avifPath).size).toBeGreaterThan(5_000)
    }

    for (const step of APP_STORY) {
      expect(existsSync(join(publicDir, step.primaryShot.replace(/^\//, "")))).toBe(true)
      expect(existsSync(join(publicDir, step.secondaryShot.replace(/^\//, "")))).toBe(true)
    }
  })

  it("enforces Claims-Gate prose hygiene (zero em-dashes, zero semicolons, zero banned hype claims)", () => {
    const allProse = [
      ...SPECIMENS.flatMap((s) => [s.title, s.subtitle, ...s.beats]),
      ...APP_STORY.flatMap((s) => [s.title, s.body, s.caption, s.secondaryLabel]),
      ...CONTACT_SHEET.flatMap((f) => [f.title, f.caption]),
      ...SPEC_LEDGER.flatMap((r) => [r.label, r.metric, r.detail]),
    ]

    for (const line of allProse) {
      expect(line.includes("\u2014")).toBe(false)
      expect(line.includes(";")).toBe(false)
      for (const banned of BANNED_CLAIMS) {
        expect(line.toLowerCase().includes(banned)).toBe(false)
      }
    }
  })

  it("registers the local stdio server from the Stax checkout for each agent", () => {
    expect(MCP_CLIENTS.map((c) => c.id)).toEqual(["claude", "codex", "antigravity", "cli"])
    for (const id of ["claude", "codex"]) {
      expect(MCP_CLIENTS.find((c) => c.id === id)?.command).toBe(
        `${id} mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts`,
      )
    }
    const config = MCP_CLIENTS.find((c) => c.id === "antigravity")!.command
    expect(JSON.parse(config)).toEqual({
      mcpServers: { stax: { command: "bun", args: ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"] } },
    })
  })

  it("starts the local MCP server from a checkout, never through a package runner", () => {
    // No Stax package is on npm, and the npm name `stax` belongs to an unrelated project.
    for (const client of MCP_CLIENTS) {
      expect(`${client.id}: ${/\b(?:bunx|npx|pnpx|dlx)\b/.test(client.command)}`).toBe(`${client.id}: false`)
    }
    const steps = (MCP_CLIENTS.find((c) => c.id === "cli")?.command ?? "").split(" && ")
    expect(steps).toEqual([
      "git clone https://github.com/evmts/stax",
      "cd stax",
      "pnpm install",
      "bun packages/mcp/src/stdio.ts",
    ])
    const repoRoot = join(siteRoot, "../..")
    const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      repository: { url: string }
      packageManager: string
    }
    expect(manifest.repository.url).toBe("git+https://github.com/evmts/stax.git")
    expect(manifest.packageManager.startsWith("pnpm@")).toBe(true)
    expect(statSync(join(repoRoot, "packages/mcp/src/stdio.ts")).isFile()).toBe(true)
  })
})

it("keeps alternate video formats paired with their specimen capture", () => {
  for (const s of SPECIMENS) {
    expect(s.gif).toMatch(/\.gif$/)
    expect(s.webm).toBe(s.gif.replace(/\.gif$/, ".webm"))
    expect(s.mp4).toBe(s.gif.replace(/\.gif$/, ".mp4"))
  }
})
