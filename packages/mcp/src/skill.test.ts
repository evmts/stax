import { describe, expect, it } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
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

/**
 * A package runner fetching the npm package `stax` (with or without a version), or a bare `stax mcp`
 * command that no package installs. Another package such as `stax-tools` is not a match.
 */
const STAX_PACKAGE_RUNNER =
  /\b(?:bunx|npx|pnpx|pnpm dlx|yarn dlx|bun x)\s+(?:-\S+\s+)*stax(?:@[\w.-]+)?(?![\w@/-])|(?<![\w@/.-])stax mcp\b/

/**
 * `wiki/` lines that still print the command. Engineering work may not write to `wiki/` (AGENTS.md
 * section 4), and the server serves these pages to agents through `wiki/read`, so the scan reads them
 * and holds the list to what evmts/stax#3 tracks. Delete an entry when the wiki owner fixes its line.
 */
const KNOWN_STALE_WIKI_LINES: ReadonlyArray<string> = [
  "wiki/Code-Mode-MCP.md: - **Local:** `bunx stax mcp` (stdio JSON-RPC 2.0) or `http://127.0.0.1:47474/mcp` (Electrobun local host, free forever).",
  "wiki/Design-Language.md: │ stax mcp                                                Copy  │",
  "wiki/PRD.md: 1. Switches to Creator Mode or copies the single MCP snippet (`https://stack.tevm.sh/mcp` or `bunx stax mcp`) into Claude Code, Codex, or Antigravity.",
]

/** Lines of `files` that run the unrelated package, as `file: line`. A line that warns against it is exempt. */
function packageRunnerLines(files: ReadonlyArray<string>): ReadonlyArray<string> {
  return files.flatMap((file) =>
    read(file)
      .split("\n")
      .filter((line) => STAX_PACKAGE_RUNNER.test(line) && !/unrelated/.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  )
}

const TEXT_FILE = /\.(?:md|mdx|txt|html|json|css|ts|tsx|js|mjs|vibe)$/

/** Repository-relative text files under `dir`, without installed or built output and without tests. */
function textFiles(dir: string): ReadonlyArray<string> {
  return readdirSync(resolve(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return /^(?:node_modules|dist|\..*)$/.test(entry.name) ? [] : textFiles(path)
    return entry.isFile() && TEXT_FILE.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name) ? [path] : []
  })
}

describe("how the docs tell a person to start the MCP server", () => {
  const pages = ["README.md", "docs/quickstart.md", "docs/code-mode-mcp.md", "skills/stax/SKILL.md"]

  it("names the stdio entrypoint that exists in this repository", () => {
    for (const page of pages) expect(`${page}: ${read(page).includes("packages/mcp/src/stdio.ts")}`).toBe(`${page}: true`)
  })

  it("never tells a person to run `bunx stax`, which downloads an unrelated npm package", () => {
    // Every text file a person or agent reads: docs, the skill, the site and host UI source, scripts.
    const surfaces = ["README.md", "AGENTS.md", ...["docs", "skills", "apps", "packages", "scripts", "infra"].flatMap(textFiles)]
    expect(surfaces).toContain("apps/site/src/data.ts")
    expect(surfaces).toContain("apps/host/src/model.ts")
    expect(surfaces).toContain("apps/site/public/SKILL.md")
    expect(packageRunnerLines(surfaces)).toEqual([])
  })

  it("lets no new wiki line print the command, beyond the lines the wiki owner has yet to fix", () => {
    const wiki = textFiles("wiki")
    expect(wiki).toContain("wiki/Code-Mode-MCP.md")
    const unexpected = packageRunnerLines(wiki).filter((line) => !KNOWN_STALE_WIKI_LINES.includes(line))
    expect(unexpected).toEqual([])
  })

  it("recognises each way of running an npm package named stax, and leaves real commands alone", () => {
    for (const bad of [
      "bunx stax mcp",
      "npx stax",
      "npx -y stax mcp",
      "bunx stax@latest mcp",
      "pnpm dlx stax",
      "yarn dlx stax mcp",
      "bun x stax",
      "run `npx stax`.",
      "$ stax mcp",
    ]) {
      expect(`${bad}: ${STAX_PACKAGE_RUNNER.test(bad)}`).toBe(`${bad}: true`)
    }
    for (const good of [
      "npx skills add evmts/stax",
      "bunx stax-tools build",
      "npx @stax/mcp",
      "claude mcp add stax -- bun --cwd /path/to/stax packages/mcp/src/stdio.ts",
      "codex mcp add stax --url http://127.0.0.1:4177/api/mcp",
      "import { createStaxMcpServer } from \"@stax/mcp\"",
    ]) {
      expect(`${good}: ${STAX_PACKAGE_RUNNER.test(good)}`).toBe(`${good}: false`)
    }
  })

  it("starts a stdio server that lists the run tool, from the checkout and from another directory", async () => {
    // The site prints `bun packages/mcp/src/stdio.ts` after `cd stax`. The README, the quickstart and
    // the skill register `bun --cwd /path/to/stax packages/mcp/src/stdio.ts` from wherever the client runs.
    for (const [args, cwd] of [
      [["packages/mcp/src/stdio.ts"], ROOT],
      [["--cwd", ROOT, "packages/mcp/src/stdio.ts"], tmpdir()],
    ] as const) {
      const child = Bun.spawn([process.execPath, ...args], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
      await child.stdin.end()
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(`${code}${stderr}`).toBe("0")
      const reply = JSON.parse(stdout) as { result: { tools: ReadonlyArray<{ name: string }> } }
      expect(reply.result.tools.map((tool) => tool.name)).toEqual(["run"])
    }
  }, 60_000)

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

it("does not flag scoped packages or explicit executable paths ending in stax mcp", () => {
  for (const command of ["npx @acme/stax mcp", "./stax mcp", "/opt/bin/stax mcp"]) {
    expect(`${command}: ${STAX_PACKAGE_RUNNER.test(command)}`).toBe(`${command}: false`)
  }
})
