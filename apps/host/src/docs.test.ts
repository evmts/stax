import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as mcp from "@stax/mcp"
import * as node from "@stax/node"
import * as engineLocal from "@stax/node/engine-local"
import * as services from "@stax/services"
import * as effect from "effect"
import * as layers from "./layers.ts"

const ROOT = resolve(import.meta.dir, "../../..")
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8")

/** Modules a guide may import. `@stax/host` re-exports `./layers.ts`, which loads without the UI. */
const MODULES: Readonly<Record<string, object>> = {
  effect,
  "@stax/host": layers,
  "@stax/mcp": mcp,
  "@stax/node": node,
  "@stax/node/engine-local": engineLocal,
  "@stax/services": services,
}

/** Run the one `ts` fence of `page` that contains `marker`, and return its top-level `result` binding. */
async function runFence(page: string, marker: string, result: string): Promise<unknown> {
  const fences = [...read(page).matchAll(/```ts\n([\s\S]*?)```/g)]
    .map((m) => m[1] ?? "")
    .filter((code) => code.includes(marker))
  expect(fences).toHaveLength(1)
  const body = (fences[0] ?? "").replace(
    /^import \{([^}]+)\} from "([^"]+)"$/gm,
    (_line, names: string, from: string) => {
      for (const name of names.split(",").map((n) => n.trim())) {
        if (!(name in (MODULES[from] ?? {}))) throw new Error(`${page}: ${from} does not export ${name}`)
      }
      return `const {${names}} = modules[${JSON.stringify(from)}]`
    },
  )
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(
    `export default async (modules: any) => {\n${body}\nreturn ${result}\n}`,
  )
  const run = new Function(js.replace("export default", "return"))() as (modules: object) => Promise<unknown>
  return run(MODULES)
}

describe("developer guide examples run as written", () => {
  it("quickstart: the app program reads the funded local account", async () => {
    expect(await runFence("docs/quickstart.md", "makeWebHostLayers", "result")).toEqual({
      account: "0x1111111111111111111111111111111111111111",
      balanceWei: 1_000_000_000_000_000_000n,
      txCount: 0,
    })
  })

  it("effect-services: the wallet signs the simulated transaction", async () => {
    const signed = (await runFence("docs/effect-services.md", "signOnLocalChain", "signed")) as {
      signer: string
      signature: string
    }
    expect(signed.signer).toBe("0x1111111111111111111111111111111111111111")
    expect(signed.signature).toMatch(/^0x[0-9a-f]+$/)
  })

  it("code-mode-mcp: mint, redeem and run succeed over HTTP", async () => {
    const response = (await runFence("docs/code-mode-mcp.md", "x-stax-admin-token", "response")) as Response
    expect(response.status).toBe(200)
    const reply = (await response.json()) as { result: { isError?: boolean; content: ReadonlyArray<{ text: string }> } }
    expect(reply.result.isError).toBeUndefined()
    expect(reply.result.content[0]?.text).toContain('"ok":true')
  })

  it("quickstart: names the pinned VibeLang and Effect versions", () => {
    const manifest = JSON.parse(read("package.json")) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    const named = read("docs/quickstart.md").match(/VibeLang \(`([^`]+)`\) and Effect 4 \(`([^`]+)`\)/)
    expect([named?.[1], named?.[2]]).toEqual([manifest.devDependencies.vibelang, manifest.dependencies.effect])
  })
})
