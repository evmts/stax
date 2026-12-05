import { describe, expect, it } from "bun:test"
import { resolve } from "node:path"
import { sealManifest } from "@stax/integrity"
import { createStaxMcpServer, MAX_SCRIPT_BYTES } from "./index.ts"

const ROOT = resolve(import.meta.dir, "../../..")

describe("@stax/mcp Code-Mode MCP Server", () => {
  it("implements JSON-RPC 2.0 initialize, ping, tools/list (single run tool), and error codes", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT })

    const init = await server.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" })
    expect(init?.result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "stax-mcp", version: "0.1.0" },
    })

    const ping = await server.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "ping" })
    expect(ping?.result).toEqual({})

    const list = await server.handleJsonRpc({ jsonrpc: "2.0", id: 3, method: "tools/list" })
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools
    expect(tools).toHaveLength(1)
    expect(tools[0]!.name).toBe("run")

    // Error compliance
    const parseErr = JSON.parse((await server.handleJsonRpcLine("{bad json"))!)
    expect(parseErr.error.code).toBe(-32700)

    const badReq = await server.handleJsonRpc({ hello: "world" })
    expect(badReq?.error?.code).toBe(-32600)

    const badMethod = await server.handleJsonRpc({ jsonrpc: "2.0", id: 4, method: "nope/method" })
    expect(badMethod?.error?.code).toBe(-32601)

    const badTool = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "not-run", arguments: {} },
    })
    expect(badTool?.error?.code).toBe(-32602)
  })

  it("executes multi-flow Code-Mode scripts via run tool and HTTP handler", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT })
    const sealed = await sealManifest(
      { "/index.html": "<!doctype html><h1>Stax</h1>" },
      { appName: "demo-app", appVersion: "1.0.0", capabilities: ["node:read"] },
    )

    const code = `
      const plan = await ctx.call("greenfield/plan", {
        appName: "demo-app",
        appVersion: "1.0.0",
        creatorAddress: "0x1111111111111111111111111111111111111111",
        targetChainId: 8453
      });
      const verified = await ctx.call("integrity/verify", {
        manifest: ${JSON.stringify(sealed.manifest)},
        expectedAppName: "demo-app",
        expectedIntegrity: ${JSON.stringify(sealed.manifestIntegrity)},
        resourcePath: "/index.html",
        resourceText: "<!doctype html><h1>Stax</h1>"
      });
      const routed = await ctx.call("node/read", {
        kind: "mutable_account",
        address: "0x1111111111111111111111111111111111111111"
      });
      const history = await ctx.call("history/log", {});
      return done({ appId: plan.appId, verified: verified.verified, target: routed.target, epics: history.epics.length });
    `

    const req = new Request("https://stack.tevm.sh/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "run", arguments: { code } },
      }),
    })
    const httpRes = await server.handleHttpRequest(req)
    expect(httpRes.status).toBe(200)
    const body = (await httpRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(body.result.isError).toBeUndefined()
    const payload = JSON.parse(body.result.content[0]!.text)
    expect(payload).toEqual({
      appId: "0x1111111111111111111111111111111111111111/demo-app@1.0.0",
      verified: true,
      target: "fork_engine",
      epics: 5,
    })
  })

  it("security: unconditionally refuses ALL personOnly flows for agent triggers", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT })
    const personOnlyFlows = ["wallet/approve", "app/publish", "view/maximize", "view/minimize"]

    for (const flow of personOnlyFlows) {
      // Direct agent call must throw PersonOnlyViolationError
      await expect(server.callFlow(flow, {}, "agent")).rejects.toThrow()

      // Code-Mode script attempting to invoke personOnly flow must return isError=true with PersonOnlyViolationError
      const resp = await server.handleJsonRpc({
        jsonrpc: "2.0",
        id: `deny-${flow}`,
        method: "tools/call",
        params: {
          name: "run",
          arguments: { code: `return done(await ctx.call(${JSON.stringify(flow)}, {}));` },
        },
      })
      const result = resp?.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toContain("PersonOnlyViolationError")

      // User trigger is permitted
      const allowed = await server.callFlow(flow, { frameId: "f1" }, "user")
      expect((allowed as { ok: boolean }).ok).toBe(true)
    }
  })

  it("security: enforces script size limit, call budget, timeout, and sandbox isolation", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT, maxCallsPerRun: 3, timeoutMs: 250 })

    // Oversized script rejected
    await expect(server.runCode(" ".repeat(MAX_SCRIPT_BYTES + 10))).rejects.toThrow(/byte limit/i)

    // Call budget enforced
    await expect(
      server.runCode(`
        for (let i = 0; i < 5; i++) await ctx.call("wiki/index", {});
        return done(true);
      `),
    ).rejects.toThrow(/call budget/i)

    // Host globals (process) unavailable inside vm sandbox
    const noHost = await server.runCode(`return done(typeof process === "undefined");`)
    expect(noHost).toBe(true)

    // Infinite loop interrupted by VM timeout
    await expect(server.runCode(`while (true) {} return done(1);`)).rejects.toThrow()
  })
})
