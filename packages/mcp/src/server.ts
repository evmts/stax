import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import vm from "node:vm"
import { Effect } from "effect"
import {
  PersonOnlyViolationError,
  decodeAppManifest,
  parseStaxUri,
  type InvocationTrigger,
} from "@stax/core"
import { verifyManifest, verifyResourceBytes } from "@stax/integrity"
import { makeStaxNode, type NodeReadRequest, type StaxNodeShape } from "@stax/node"

export const MAX_SCRIPT_BYTES = 32_768
export const MAX_CALLS_PER_RUN = 32
export const DEFAULT_RUN_TIMEOUT_MS = 2_000

export interface McpFlowDescriptor {
  readonly name: string
  readonly description: string
  readonly personOnly: boolean
}

export const BUILTIN_FLOWS: ReadonlyArray<McpFlowDescriptor> = [
  { name: "wiki/index", description: "List Markdown pages in wiki/ (read-only)", personOnly: false },
  { name: "wiki/read", description: "Read a Markdown page from wiki/ by basename (read-only)", personOnly: false },
  { name: "history/log", description: "Read .smithers/mythical/history.json epics", personOnly: false },
  { name: "greenfield/plan", description: "Compute a typed Stax greenfield app plan", personOnly: false },
  { name: "integrity/verify", description: "Hard-fail verify a stax.json manifest and optional resource payload", personOnly: false },
  { name: "node/read", description: "Route and execute a read against the unified local-first StaxNode", personOnly: false },
  { name: "app/inspect", description: "Parse a stax:// URI and summarize declared manifest capabilities", personOnly: false },
  { name: "wallet/approve", description: "Approve and sign a transaction (personOnly)", personOnly: true },
  { name: "app/publish", description: "Publish an immutable app release on Base AppEntrypoint (personOnly)", personOnly: true },
  { name: "view/maximize", description: "Maximize an embedded view frame to full screen (personOnly)", personOnly: true },
  { name: "view/minimize", description: "Minimize a maximized view frame back to chat (personOnly)", personOnly: true },
]

const PERSON_ONLY_SET = new Set(
  BUILTIN_FLOWS.filter((f) => f.personOnly).map((f) => f.name),
)

export function isPersonOnlyFlow(flowName: string): boolean {
  return PERSON_ONLY_SET.has(flowName)
}

export interface StaxMcpServerOptions {
  readonly workspaceRoot: string
  readonly node?: StaxNodeShape
  readonly timeoutMs?: number
  readonly maxCallsPerRun?: number
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0"
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

const enc = new TextEncoder()

export function createStaxMcpServer(options: StaxMcpServerOptions) {
  const root = resolve(options.workspaceRoot)
  const wikiDir = resolve(root, "wiki")
  const node = options.node ?? makeStaxNode({ mode: "trusted_fork", chainId: 8453 })
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
  const maxCallsPerRun = options.maxCallsPerRun ?? MAX_CALLS_PER_RUN

  const runTool = {
    name: "run",
    description:
      "Execute bounded JavaScript in Code-Mode MCP. Call `await ctx.call(flowName, input)` and finish with `return done(value)`. " +
      "Available flows: " +
      BUILTIN_FLOWS.map((f) => `${f.name}${f.personOnly ? " [personOnly]" : ""}`).join(", ") +
      ".",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", maxLength: MAX_SCRIPT_BYTES },
      },
      required: ["code"],
      additionalProperties: false,
    },
  }

  /**
   * Dispatch a single named flow with strict `personOnly` enforcement:
   * whenever `trigger === "agent"`, any `personOnly: true` flow unconditionally fails
   * with `PersonOnlyViolationError`.
   */
  async function callFlow(
    flowName: string,
    input: Record<string, unknown> = {},
    trigger: InvocationTrigger = "agent",
  ): Promise<unknown> {
    if (isPersonOnlyFlow(flowName) && trigger === "agent") {
      throw new PersonOnlyViolationError({ flow: flowName, trigger })
    }

    switch (flowName) {
      case "wiki/index": {
        if (!existsSync(wikiDir)) return { pages: [] }
        const pages = readdirSync(wikiDir)
          .filter((name) => name.endsWith(".md"))
          .sort()
        return { pages }
      }

      case "wiki/read": {
        const rawPage = String(input.page ?? "")
        const safeName = basename(rawPage)
        if (!safeName || !safeName.endsWith(".md") || safeName !== rawPage) {
          throw new Error("wiki/read requires a plain .md filename inside wiki/")
        }
        const target = resolve(wikiDir, safeName)
        if (!target.startsWith(wikiDir) || !existsSync(target)) {
          throw new Error(`Wiki page not found: ${safeName}`)
        }
        return { page: safeName, content: readFileSync(target, "utf8") }
      }

      case "history/log": {
        const histPath = resolve(root, ".smithers/mythical/history.json")
        if (!existsSync(histPath)) return { epics: [] }
        return JSON.parse(readFileSync(histPath, "utf8"))
      }

      case "greenfield/plan": {
        const appName = String(input.appName ?? "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-")
        const appVersion = String(input.appVersion ?? "0.1.0")
        const creator = String(input.creatorAddress ?? "0x0000000000000000000000000000000000000000").toLowerCase()
        const targetChainId = Number(input.targetChainId ?? 8453)
        if (!appName) throw new Error("greenfield/plan requires non-empty appName")
        return {
          appId: `${creator}/${appName}@${appVersion}`,
          targetChainId,
          manifestPath: "dist/stax.json",
          steps: [
            { id: "scaffold", personOnly: false },
            { id: "seal-sri", personOnly: false },
            { id: "verify-formal", personOnly: false },
            { id: "publish-base", personOnly: true },
          ],
        }
      }

      case "integrity/verify": {
        const manifest = decodeAppManifest(input.manifest)
        const expectedAppName = String(input.expectedAppName ?? "")
        const expectedIntegrity = String(input.expectedIntegrity ?? "")
        const verified = await Effect.runPromise(
          verifyManifest(manifest, expectedAppName, expectedIntegrity),
        )
        if (typeof input.resourcePath === "string" && typeof input.resourceText === "string") {
          await Effect.runPromise(
            verifyResourceBytes(verified, input.resourcePath, enc.encode(input.resourceText)),
          )
        }
        return {
          verified: true,
          appName: verified.appName,
          appVersion: verified.appVersion,
          resourceCount: Object.keys(verified.resources).length,
        }
      }

      case "node/read": {
        const kind = String(input.kind ?? "mutable_account")
        let req: NodeReadRequest
        if (kind === "block_by_number") {
          req = { kind: "block_by_number", blockNumber: BigInt(String(input.blockNumber ?? "0")) }
        } else if (kind === "immutable_bytecode") {
          req = { kind: "immutable_bytecode", address: String(input.address ?? "") }
        } else if (kind === "address_history") {
          req = { kind: "address_history", address: String(input.address ?? "") }
        } else {
          req = { kind: "mutable_account", address: String(input.address ?? "") }
        }
        const target = await Effect.runPromise(node.route(req))
        const epoch = await Effect.runPromise(node.epoch())
        return { mode: node.mode, chainId: node.chainId, epoch, target }
      }

      case "app/inspect": {
        const uri = String(input.uri ?? "")
        const parsed = parseStaxUri(uri)
        if (!parsed) throw new Error(`Invalid stax:// URI: ${uri}`)
        return parsed
      }

      case "wallet/approve":
      case "app/publish":
      case "view/maximize":
      case "view/minimize": {
        // Reachable ONLY when trigger === "user"
        return { ok: true, flow: flowName, trigger, input }
      }

      default:
        throw new Error(`Unknown Stax MCP flow: ${flowName}`)
    }
  }

  /**
   * Run a bounded Code-Mode script with `ctx.call` and `done`.
   * Executes in an isolated `node:vm` context with zero access to host globals.
   */
  async function runCode(
    code: string,
    trigger: InvocationTrigger = "agent",
  ): Promise<unknown> {
    if (typeof code !== "string") {
      throw new Error("Code-Mode script must be a non-empty string")
    }
    if (Buffer.byteLength(code, "utf8") > MAX_SCRIPT_BYTES) {
      throw new Error(`Code-Mode script exceeds ${MAX_SCRIPT_BYTES} byte limit`)
    }
    if (code.trim().length === 0) {
      throw new Error("Code-Mode script must be a non-empty string")
    }

    let calls = 0
    let doneCalled = false
    let doneValue: unknown = undefined

    const done = (value: unknown) => {
      doneCalled = true
      doneValue = value
      return { __staxDone: true, value }
    }

    const ctx = Object.freeze({
      call: async (name: string, payload?: Record<string, unknown>) => {
        calls += 1
        if (calls > maxCallsPerRun) {
          throw new Error(`Code-Mode call budget exceeded (max ${maxCallsPerRun} calls per run)`)
        }
        return callFlow(name, payload ?? {}, trigger)
      },
    })

    const sandbox = vm.createContext(
      Object.assign(Object.create(null), {
        ctx,
        done,
        JSON,
        Math,
        Array,
        Object,
        String,
        Number,
        Boolean,
        Map,
        Set,
        Promise,
      }),
      {
        codeGeneration: { strings: false, wasm: false },
      },
    )

    const wrapped = `(async () => {\n${code}\n})()`
    const script = new vm.Script(wrapped, { filename: "stax-mcp-run.js" })
    const promise = script.runInContext(sandbox, { timeout: timeoutMs }) as Promise<unknown>

    const result = await Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Code-Mode execution timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ])

    if (!doneCalled) {
      if (result && typeof result === "object" && (result as { __staxDone?: boolean }).__staxDone) {
        return (result as { value: unknown }).value
      }
      throw new Error("Code-Mode script must conclude by calling done(value)")
    }
    return doneValue
  }

  async function handleJsonRpc(
    raw: unknown,
    trigger: InvocationTrigger = "agent",
  ): Promise<JsonRpcResponse | null> {
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      (raw as { jsonrpc?: unknown }).jsonrpc !== "2.0" ||
      typeof (raw as { method?: unknown }).method !== "string"
    ) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      }
    }

    const msg = raw as JsonRpcRequest
    // JSON-RPC notifications have no id and produce no response
    if (msg.id === undefined) return null

    switch (msg.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "stax-mcp", version: "0.1.0" },
          },
        }

      case "ping":
        return { jsonrpc: "2.0", id: msg.id, result: {} }

      case "tools/list":
        return { jsonrpc: "2.0", id: msg.id, result: { tools: [runTool] } }

      case "tools/call": {
        const params = msg.params ?? {}
        if (params.name !== "run") {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: `Unknown tool: ${String(params.name ?? "")}` },
          }
        }
        const args = (params.arguments ?? {}) as { code?: unknown }
        try {
          const out = await runCode(String(args.code ?? ""), trigger)
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(out) }] },
          }
        } catch (err) {
          const message =
            err instanceof PersonOnlyViolationError
              ? `PersonOnlyViolationError: flow "${err.flow}" cannot be invoked by trigger "${err.trigger}"`
              : err instanceof Error
                ? err.message
                : String(err)
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: message }],
            },
          }
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }
    }
  }

  async function handleJsonRpcLine(
    line: string,
    trigger: InvocationTrigger = "agent",
  ): Promise<string | null> {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      })
    }
    const resp = await handleJsonRpc(parsed, trigger)
    return resp === null ? null : JSON.stringify(resp)
  }

  async function handleHttpRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { "content-type": "application/json" },
      })
    }
    const text = await request.text()
    const reply = await handleJsonRpcLine(text, "agent")
    if (reply === null) {
      return new Response(null, { status: 202 })
    }
    return new Response(reply, {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  return {
    tool: runTool,
    flows: BUILTIN_FLOWS,
    callFlow,
    runCode,
    handleJsonRpc,
    handleJsonRpcLine,
    handleHttpRequest,
  }
}
