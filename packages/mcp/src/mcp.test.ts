import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sealManifest } from "@stax/integrity"
import {
  MAX_SCRIPT_BYTES,
  MAX_WIKI_FILE_BYTES,
  createStaxMcpServer,
} from "./index.ts"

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

  it("executes multi-flow Code-Mode scripts via run tool and local-dev HTTP handler", async () => {
    const server = createStaxMcpServer({
      workspaceRoot: ROOT,
      allowUnauthenticatedLocalDev: true,
    })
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
    await server.close()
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
    await server.close()
  })

  it("security (C1/H2/M12): blocks constructor/process escapes, prototype pollution, toJSON hijacks, and terminates all loop/hang patterns", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT, maxCallsPerRun: 3, timeoutMs: 200 })

    // Oversized script rejected
    await expect(server.runCode(" ".repeat(MAX_SCRIPT_BYTES + 10))).rejects.toThrow(/byte limit/i)

    // Call budget enforced (even if guest wraps ctx.call in try/catch!)
    await expect(
      server.runCode(`
        for (let i = 0; i < 6; i++) {
          try { await ctx.call("wiki/index", {}); } catch {}
        }
        return done(true);
      `),
    ).rejects.toThrow(/call budget/i)

    // Dangerous host globals unavailable inside disposable worker sandbox
    const globalsCheck = (await server.runCode(`
      return done({
        process: typeof process,
        Bun: typeof Bun,
        require: typeof require,
        fetch: typeof fetch,
        WebSocket: typeof WebSocket,
        XMLHttpRequest: typeof XMLHttpRequest,
        importScripts: typeof importScripts,
        Worker: typeof Worker,
        SharedArrayBuffer: typeof SharedArrayBuffer,
      });
    `)) as Record<string, string>
    expect(globalsCheck).toEqual({
      process: "undefined",
      Bun: "undefined",
      require: "undefined",
      fetch: "undefined",
      WebSocket: "undefined",
      XMLHttpRequest: "undefined",
      importScripts: "undefined",
      Worker: "undefined",
      SharedArrayBuffer: "undefined",
    })

    // C1 regression: done.constructor("return process.pid")() MUST FAIL safely without leaking process.pid
    const hostPid = String(process.pid)
    let doneEscapeErr = ""
    try {
      await server.runCode(`return done(done.constructor("return process.pid")());`)
    } catch (err) {
      doneEscapeErr = err instanceof Error ? err.message : String(err)
    }
    expect(doneEscapeErr.length).toBeGreaterThan(0)
    expect(doneEscapeErr).not.toContain(hostPid)

    // ctx.call.constructor and AsyncFunction.constructor escapes also fail safely
    let ctxEscapeErr = ""
    try {
      await server.runCode(`return done(ctx.call.constructor("return process.pid")());`)
    } catch (err) {
      ctxEscapeErr = err instanceof Error ? err.message : String(err)
    }
    expect(ctxEscapeErr.length).toBeGreaterThan(0)
    expect(ctxEscapeErr).not.toContain(hostPid)

    let asyncEscapeErr = ""
    try {
      await server.runCode(`return done((async () => {}).constructor("return globalThis.Bun || globalThis.process")());`)
    } catch (err) {
      asyncEscapeErr = err instanceof Error ? err.message : String(err)
    }
    expect(asyncEscapeErr.length).toBeGreaterThan(0)
    expect(asyncEscapeErr).not.toContain(hostPid)

    // Dynamic import() blocked inside isolated sandbox
    await expect(server.runCode(`const fs = await import("node:fs"); return done(Boolean(fs));`)).rejects.toThrow()

    // C1/H2 regression: Object.prototype pollution inside guest MUST NOT pollute host OR next run
    const pollRes = await server.runCode(`
      Object.prototype.staxPolluted = true;
      Object.prototype.toJSON = () => "HIJACKED";
      return done({ clean: 42 });
    `)
    expect(pollRes).toEqual({ clean: 42 })
    expect(({} as { staxPolluted?: unknown }).staxPolluted).toBeUndefined()
    expect(({} as { toJSON?: unknown }).toJSON).toBeUndefined()
    // Verify subsequent run gets a brand-new disposable worker with clean Object.prototype
    const nextRunClean = await server.runCode(`return done({ polluted: ({}).staxPolluted === true });`)
    expect(nextRunClean).toEqual({ polluted: false })

    // Cross-realm error serialization preserves message cleanly (never "Unknown execution error")
    await expect(server.runCode(`throw new Error("custom-guest-failure-123");`)).rejects.toThrow(
      "custom-guest-failure-123",
    )
    await expect(server.runCode(`throw "raw-string-guest-failure";`)).rejects.toThrow(
      "raw-string-guest-failure",
    )

    // H2/M12 regression: sync infinite loop, async infinite loop, AND stalled promise ALL terminate cleanly on timeout
    await expect(server.runCode(`while (true) {} return done(1);`)).rejects.toThrow(/timed out/i)
    await expect(server.runCode(`await null; for (;;) {} return done(1);`)).rejects.toThrow(/timed out/i)
    await expect(server.runCode(`await new Promise(() => {}); return done(1);`)).rejects.toThrow(/timed out/i)

    await server.close()
  })

  it("security (M4): wiki/read refuses symlinks, non-files, escapes, and oversized files (>512 KiB)", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "stax-mcp-wiki-test-"))
    try {
      const wikiPath = join(tempRoot, "wiki")
      mkdirSync(wikiPath, { recursive: true })

      // Valid page inside wiki/
      writeFileSync(join(wikiPath, "ok.md"), "# Valid Wiki\nHello Stax", "utf8")

      // External secret file outside wiki/
      const outsideSecret = join(tempRoot, "secret.md")
      writeFileSync(outsideSecret, "TOP_SECRET_DATA", "utf8")

      // Symlink inside wiki/ pointing outside wiki/
      symlinkSync(outsideSecret, join(wikiPath, "escape-link.md"))

      // Symlink inside wiki/ pointing to valid file inside wiki/ (still must be refused!)
      symlinkSync(join(wikiPath, "ok.md"), join(wikiPath, "internal-link.md"))

      // Directory with .md suffix inside wiki/
      mkdirSync(join(wikiPath, "subdir.md"), { recursive: true })

      // Oversized file > 512 KiB inside wiki/
      writeFileSync(join(wikiPath, "huge.md"), "x".repeat(MAX_WIKI_FILE_BYTES + 1), "utf8")

      const server = createStaxMcpServer({ workspaceRoot: tempRoot })

      // Valid file succeeds
      const ok = (await server.callFlow("wiki/read", { page: "ok.md" }, "agent")) as {
        page: string
        content: string
      }
      expect(ok.page).toBe("ok.md")
      expect(ok.content).toContain("Hello Stax")

      // Symlink outside wiki/ refused
      await expect(
        server.callFlow("wiki/read", { page: "escape-link.md" }, "agent"),
      ).rejects.toThrow(/symbolic link/i)

      // Internal symlink also refused
      await expect(
        server.callFlow("wiki/read", { page: "internal-link.md" }, "agent"),
      ).rejects.toThrow(/symbolic link/i)

      // Directory named *.md refused
      await expect(
        server.callFlow("wiki/read", { page: "subdir.md" }, "agent"),
      ).rejects.toThrow(/regular file/i)

      // Oversized file (>512 KiB) refused before reading
      await expect(
        server.callFlow("wiki/read", { page: "huge.md" }, "agent"),
      ).rejects.toThrow(/byte limit/i)

      // Traversal refused
      await expect(
        server.callFlow("wiki/read", { page: "../secret.md" }, "agent"),
      ).rejects.toThrow(/plain \.md filename/i)

      // wiki/index excludes symlinks and directories
      const idx = (await server.callFlow("wiki/index", {}, "agent")) as { pages: Array<string> }
      expect(idx.pages).toEqual(["huge.md", "ok.md"])

      await server.close()
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it("keeps the chat reply without opening a simulator on partial calldata", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT })
    const text = "Preview this call"
    try {
      const send = (calldata: string) =>
        server.callFlow("chat/send", { text, action: { kind: "open_simulator", calldata } }, "agent")
      const calldata = `0x${"ab".repeat(8_191)}`
      await send(calldata)
      await send(calldata + "00")
      const [accepted, oversized] = server.chatChannel.readMessages()
      expect(accepted?.action).toEqual({ kind: "open_simulator", calldata })
      expect(oversized?.text).toBe(text)
      expect(oversized?.action).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it("supports 2-way agent chat (connect, async long-poll read, send with safe action, disconnect) plus abi/encode, abi/decode, whatsabi/inspect while keeping personOnly unconditional", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT })

    // 1. Agent connects over MCP
    const connected = (await server.callFlow(
      "chat/connect",
      { name: "Claude Code Test", client: "claude" },
      "agent",
    )) as { connected: boolean; agent: { name: string; client: string } }
    expect(connected.connected).toBe(true)
    expect(connected.agent.name).toBe("Claude Code Test")
    expect(connected.agent.client).toBe("claude")

    // 2. Async long-poll chat/read wakes up immediately when user sends a message
    const waitPromise = server.callFlow("chat/read", { afterSeq: 0, waitMs: 2000 }, "agent") as Promise<{
      messages: Array<{ seq: number; role: string; text: string }>
      lastSeq: number
      connected: boolean
    }>
    setTimeout(() => {
      server.chatChannel.appendMessage({ role: "user", text: "simulate swapping 0.1 ETH to USDC" })
    }, 25)
    const readRes = await waitPromise
    expect(readRes.connected).toBe(true)
    expect(readRes.messages).toHaveLength(1)
    expect(readRes.messages[0]!.text).toBe("simulate swapping 0.1 ETH to USDC")

    // 3. Agent replies with a safe UI action (and malicious action types are stripped)
    const sent = (await server.callFlow(
      "chat/send",
      {
        text: "Opening swap preview for 0.1 ETH to USDC.",
        action: { kind: "open_swap", amountEth: "0.1" },
      },
      "agent",
    )) as { sent: boolean; message: { role: string; action?: { kind: string; amountEth?: string } } }
    expect(sent.sent).toBe(true)
    expect(sent.message.action?.kind).toBe("open_swap")
    expect(sent.message.action?.amountEth).toBe("0.1")

    const unsafeSent = (await server.callFlow(
      "chat/send",
      {
        text: "Trying disallowed action.",
        action: { kind: "approve_wallet_tx" },
      },
      "agent",
    )) as { sent: boolean; message: { action?: unknown } }
    expect(unsafeSent.message.action).toBeUndefined()

    // 4. personOnly STILL unconditionally refuses wallet/approve while agent is connected!
    let refusedErr: unknown = null
    try {
      await server.callFlow("wallet/approve", { txId: "tx-1" }, "agent")
    } catch (err) {
      refusedErr = err
    }
    expect(refusedErr).not.toBeNull()
    expect((refusedErr as { _tag?: string })._tag).toBe("PersonOnlyViolationError")

    // 5. ABI encode, decode, and WhatsABI flows work via MCP
    const enc = (await server.callFlow(
      "abi/encode",
      {
        signature: "approve(address spender, uint256 amount)",
        args: ["0x2626664c2603336e57b271c5c0b26f421741e481", "1000000"],
      },
      "agent",
    )) as { selector: string; calldata: string }
    expect(enc.selector).toBe("0x095ea7b3")

    const dec = (await server.callFlow("abi/decode", { calldata: enc.calldata }, "agent")) as {
      functionName: string
      params: Array<{ name: string; value: string }>
    }
    expect(dec.functionName).toBe("approve")
    expect(dec.params).toHaveLength(2)

    const wabi = (await server.callFlow(
      "whatsabi/inspect",
      { bytecode: "0x63095ea7b31460105763a9059cbb146020575b545500" },
      "agent",
    )) as { selectorCount: number; hasSstore: boolean; hasSload: boolean }
    expect(wabi.selectorCount).toBeGreaterThanOrEqual(2)
    expect(wabi.hasSstore).toBe(true)
    expect(wabi.hasSload).toBe(true)

    // 6. Disconnect
    const disc = (await server.callFlow("chat/disconnect", {}, "agent")) as { connected: boolean }
    expect(disc.connected).toBe(false)
    await server.close()
  })
})

describe("@stax/mcp Code-Mode sandbox realm boundary (regression)", () => {
  // The bridge functions behind `ctx.call` and `done` live in the outer worker realm. A guest
  // that recursed to the stack limit and then called them used to receive the outer realm's
  // RangeError. Its constructor chain reached the outer `Function` constructor, which compiled
  // `return Bun.fetch` and gave agent code arbitrary outbound network access.
  function overflowProbe(bridgeUse: string): string {
    return `
      let budget = 0;
      const settled = [];
      function recurse(depth) {
        try { recurse(depth + 1); } catch (e) { budget = 24; }
        if (budget > 0) { budget--; ${bridgeUse} }
      }
      recurse(0);
      let total = 0;
      let foreign = 0;
      let outerFunction = "unreachable";
      for (const p of settled) {
        try { await p; } catch (e) {
          total++;
          // Every error the guest can observe must be an inner-realm Error.
          if (!(e instanceof Error)) {
            foreign++;
            const F = e && e.constructor && e.constructor.constructor;
            if (typeof F === "function") {
              try { outerFunction = String(F("return typeof Bun")()); } catch (err) { outerFunction = "blocked"; }
            }
          }
        }
      }
      return done({ total, foreign, outerFunction });
    `
  }

  it("ctx.call at the stack limit never hands guest code an outer-realm exception", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT, maxCallsPerRun: 64, timeoutMs: 5_000 })
    try {
      const out = (await server.runCode(
        overflowProbe(`settled.push(ctx.call("no/such-flow", {}));`),
        "agent",
      )) as { total: number; foreign: number; outerFunction: string }
      expect(out.total).toBeGreaterThan(0)
      expect(out.foreign).toBe(0)
      expect(out.outerFunction).toBe("unreachable")
    } finally {
      await server.close()
    }
  })

  it("done() at the stack limit never hands guest code an outer-realm exception", async () => {
    const server = createStaxMcpServer({ workspaceRoot: ROOT, maxCallsPerRun: 64, timeoutMs: 5_000 })
    try {
      const out = (await server.runCode(
        overflowProbe(`try { done({ a: 1 }); } catch (e) { settled.push(Promise.reject(e)); }`),
        "agent",
      )) as { total: number; foreign: number; outerFunction: string }
      expect(out.foreign).toBe(0)
      expect(out.outerFunction).toBe("unreachable")
    } finally {
      await server.close()
    }
  })
})
