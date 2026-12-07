import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  BUILTIN_FLOWS,
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_CALLS_PER_RUN,
  MAX_JSON_BYTES,
  MAX_JSON_DEPTH,
  MAX_SCRIPT_BYTES,
  createStaxMcpServer,
} from "./index.ts"

const ROOT = resolve(import.meta.dir, "../../..")
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8")
const skill = read("skills/stax/SKILL.md")

/** The fenced `js` cells of a Markdown file, in order. */
function cells(markdown: string): ReadonlyArray<string> {
  return [...markdown.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1] ?? "")
}

/** Rows of the skill's flow table as `[flowName, agentColumn]`. */
function flowRows(markdown: string): ReadonlyArray<readonly [string, string]> {
  return [...markdown.matchAll(/^\| `([a-z]+\/[a-z]+)` \| ([^|]+) \|/gm)].map(
    (m) => [m[1] ?? "", (m[2] ?? "").trim()] as const,
  )
}

async function run(code: string): Promise<{ isError: boolean; text: string }> {
  const server = createStaxMcpServer({ workspaceRoot: ROOT })
  const reply = await server.handleJsonRpc(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run", arguments: { code } } },
    "agent",
  )
  const result = reply?.result as { isError?: boolean; content: ReadonlyArray<{ text: string }> }
  return { isError: result.isError === true, text: result.content[0]?.text ?? "" }
}

describe("skills/stax/SKILL.md", () => {
  it("has the frontmatter an agent skill loader reads", () => {
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? ""
    expect(frontmatter).toMatch(/^name: stax$/m)
    expect(frontmatter.match(/^description: (.+)$/m)?.[1]?.length ?? 0).toBeGreaterThan(80)
  })

  it("lists exactly the flows the server serves, with the same personOnly marking", () => {
    const rows = flowRows(skill)
    expect(rows.map(([name]) => name)).toEqual(BUILTIN_FLOWS.map((f) => f.name))
    for (const flow of BUILTIN_FLOWS) {
      const column = rows.find(([name]) => name === flow.name)?.[1]
      expect(column).toBe(flow.personOnly ? "Refused" : "Allowed")
    }
  })

  it("states the run limits the server enforces", () => {
    for (const [label, value] of [
      ["script", MAX_SCRIPT_BYTES],
      ["calls", MAX_CALLS_PER_RUN],
      ["timeout", DEFAULT_RUN_TIMEOUT_MS],
      ["depth", MAX_JSON_DEPTH],
      ["payload", MAX_JSON_BYTES],
    ] as const) {
      expect(`${label}: ${skill.includes(value.toLocaleString("en-US"))}`).toBe(`${label}: true`)
    }
  })

  it("teaches cells that run: every allowed example returns and the personOnly example is refused", async () => {
    const examples = cells(skill)
    expect(examples.length).toBeGreaterThanOrEqual(3)
    for (const code of examples) {
      const out = await run(code)
      if (code.includes("wallet/approve")) {
        expect(out.isError).toBe(true)
        expect(out.text).toContain("PersonOnlyViolationError")
      } else {
        expect(`${out.isError ? out.text : "ok"}`).toBe("ok")
        expect(() => JSON.parse(out.text)).not.toThrow()
      }
    }
  })

  it("is served unchanged by the site at /SKILL.md", () => {
    expect(read("apps/site/public/SKILL.md")).toBe(skill)
  })
})

describe("how the docs tell a person to start the MCP server", () => {
  const pages = ["README.md", "docs/quickstart.md", "docs/code-mode-mcp.md", "skills/stax/SKILL.md"]

  it("names the stdio entrypoint that exists in this repository", () => {
    for (const page of pages) expect(`${page}: ${read(page).includes("packages/mcp/src/stdio.ts")}`).toBe(`${page}: true`)
  })

  it("never tells a person to run `bunx stax`, which downloads an unrelated npm package", () => {
    for (const page of pages) {
      const offending = read(page)
        .split("\n")
        .filter((line) => /\b(?:bunx|npx|pnpx|pnpm dlx)\s+stax\b/.test(line) && !/unrelated/.test(line))
      expect(`${page}: ${offending.join(" | ")}`).toBe(`${page}: `)
    }
  })

  it("documents the skill install and each client's MCP registration in the README", () => {
    const readme = read("README.md")
    for (const needle of [
      "npx skills add evmts/stax",
      "claude mcp add stax -- bun --cwd",
      "[mcp_servers.stax]",
      '"mcpServers"',
    ]) {
      expect(`${needle}: ${readme.includes(needle)}`).toBe(`${needle}: true`)
    }
  })
})
