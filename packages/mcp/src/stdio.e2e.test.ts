import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { BUILTIN_FLOWS, DEFAULT_RUN_TIMEOUT_MS } from "./index.ts"

// Runs the documented agent entrypoint as a separate process over real pipes, in a throwaway
// workspace. mcp.test.ts covers the server in-process. These tests cover what exists only across the
// process boundary: framing, reply order, session lifetime, workspace root and the flow trigger.

const HOME = "# Scratch\n\nOnly this fixture has this line.\n"
const READ_HOME = 'return done((await ctx.call("wiki/read", { page: "Home.md" })).content)'
const CONNECT = 'return done((await ctx.call("chat/connect", { name: "E2E agent" })).connected)'
const CONNECTED = 'return done((await ctx.call("chat/read", {})).connected)'

interface Reply {
  readonly id: number | null
  readonly result?: { readonly isError?: boolean; readonly content?: ReadonlyArray<{ readonly text: string }> }
  readonly error?: { readonly code: number; readonly message: string }
}

const frame = (id: number, method: string, params: unknown = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params })
const cell = (id: number, code: string): string => frame(id, "tools/call", { name: "run", arguments: { code } })
const outcome = ({ id, result, error }: Reply) => ({
  id,
  failed: error !== undefined || result?.isError === true,
  value: result?.content?.[0]?.text ?? error?.message,
})
const ok = (id: number, value: unknown) => ({ id, failed: false, value: JSON.stringify(value) })

function startServer(cwd: string) {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "stdio.ts")], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ""

  /** The next reply, or null once the server has closed stdout. */
  async function next(): Promise<Reply | null> {
    while (!buffered.includes("\n")) {
      const { done, value } = await reader.read()
      if (done) {
        expect(buffered).toBe("")
        return null
      }
      buffered += decoder.decode(value, { stream: true })
    }
    const end = buffered.indexOf("\n")
    const line = buffered.slice(0, end)
    buffered = buffered.slice(end + 1)
    const reply = JSON.parse(line) as Reply
    // A stray `null` line must fail here, not read as the end of the stream.
    expect(reply).toMatchObject({ jsonrpc: "2.0" })
    return reply
  }

  async function write(chunk: string | Uint8Array): Promise<void> {
    child.stdin.write(chunk)
    await child.stdin.flush()
  }

  async function read() {
    const reply = await next()
    if (reply === null) throw new Error(`server closed stdout, stderr: ${await stderr}`)
    return outcome(reply)
  }

  return {
    child,
    write,
    next,
    read,
    async run(id: number, code: string) {
      await write(`${cell(id, code)}\n`)
      return read()
    },
    /** Closes stdin like a finished client. Returns the replies still unread and how the server exited. */
    async close() {
      await child.stdin.end()
      const unread: Array<ReturnType<typeof outcome>> = []
      for (let reply = await next(); reply !== null; reply = await next()) unread.push(outcome(reply))
      return { unread, exitCode: await child.exited, stderr: await stderr }
    },
  }
}

const CLEAN_EXIT = { unread: [], exitCode: 0, stderr: "" }

describe("@stax/mcp stdio session (real process)", () => {
  let workspace = ""
  let servers: Array<ReturnType<typeof startServer>> = []
  const start = () => {
    const server = startServer(workspace)
    servers.push(server)
    return server
  }

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "stax-stdio-e2e-"))
    mkdirSync(join(workspace, "wiki"))
    writeFileSync(join(workspace, "wiki/Home.md"), HOME)
  })

  afterEach(async () => {
    for (const { child } of servers) {
      child.kill("SIGKILL")
      await child.exited
    }
    servers = []
    rmSync(workspace, { recursive: true, force: true })
  })

  it("carries an agent from initialize to a clean exit in the workspace it was started in", async () => {
    const server = start()
    await server.write(`${frame(1, "initialize")}\n`)
    expect(await server.next()).toMatchObject({ id: 1, result: { serverInfo: { name: "stax-mcp" } } })
    // A notification gets no reply. If the server wrote one, the next read would return it.
    await server.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    expect(await server.run(2, READ_HOME)).toEqual(ok(2, HOME))
    expect(await server.run(3, `globalThis.leaked = 1; ${CONNECT}`)).toEqual(ok(3, true))

    // The user edits the workspace while the session is open.
    writeFileSync(join(workspace, "wiki/Added.md"), "added later")
    const second = await server.run(
      4,
      `const { pages } = await ctx.call("wiki/index", {});
       const { message } = await ctx.call("chat/send", { text: "done reading" });
       return done([pages, message.agentName, typeof globalThis.leaked]);`,
    )
    // The chat session lives as long as the process. Guest globals do not outlive their cell.
    expect(second).toEqual(ok(4, [["Added.md", "Home.md"], "E2E agent", "undefined"]))
    expect(await server.close()).toEqual(CLEAN_EXIT)
  }, 60_000)

  it("answers split, batched, CRLF and blank-line input once each and in request order", async () => {
    const server = start()
    // One frame in two writes, cut inside the three bytes of the euro sign.
    const bytes = new TextEncoder().encode(`${cell(1, 'return done("5 \u20ac due")')}\n`)
    const cut = bytes.indexOf(0xe2) + 1
    expect(cut).toBeGreaterThan(0)
    await server.write(bytes.slice(0, cut))
    await Bun.sleep(50)
    await server.write(bytes.slice(cut))
    expect(await server.read()).toEqual(ok(1, "5 \u20ac due"))

    // Several frames in one write. The slow first cell must not be overtaken by the instant pings.
    const slow = cell(2, 'await ctx.call("chat/read", { waitMs: 300 }); return done("slow")')
    await server.write(`${slow}\r\n\n${frame(3, "ping")}\r\n   \n${frame(4, "ping")}\n`)
    expect([await server.read(), await server.read(), await server.read()].map((r) => r.id)).toEqual([2, 3, 4])
    expect(await server.close()).toEqual(CLEAN_EXIT)
  }, 60_000)

  it("answers once per request when a CRLF delimiter is split across input chunks", async () => {
    const server = start()
    await server.write(`${cell(1, "return done(1)")}\r`)
    // Reading the reply ensures the CR was consumed before the LF is written.
    expect(await server.read()).toEqual(ok(1, 1))
    await server.write(`\n${cell(2, "return done(2)")}\n`)
    expect(await server.close()).toEqual({ ...CLEAN_EXIT, unread: [ok(2, 2)] })
  }, 60_000)

  it("refuses every personOnly flow, because a stdio client is always an agent", async () => {
    const flows = BUILTIN_FLOWS.filter((flow) => flow.personOnly).map((flow) => flow.name)
    expect(flows).toContain("wallet/approve")
    const reply = await start().run(
      1,
      `const seen = [];
       for (const flow of ${JSON.stringify(flows)}) {
         seen.push(await ctx.call(flow, { trigger: "user" }).then(() => flow + " ran", (err) => err.message));
       }
       return done(seen);`,
    )
    const refusal = (flow: string) =>
      `PersonOnlyViolationError: flow "${flow}" cannot be invoked by trigger "agent"`
    expect(reply).toEqual(ok(1, flows.map(refusal)))
  }, 60_000)

  it("keeps the session usable after a malformed frame, a failing cell and a runaway cell", async () => {
    const server = start()
    expect(await server.run(1, CONNECT)).toEqual(ok(1, true))
    await server.write('{"jsonrpc":"2.0","id":99,\n')
    expect(await server.next()).toMatchObject({ id: null, error: { code: -32700 } })
    expect(await server.run(2, 'await ctx.call("wiki/read", { page: "Gone.md" })')).toEqual({
      id: 2,
      failed: true,
      value: "Wiki page not found: Gone.md",
    })
    expect(await server.run(3, "while (true) {}")).toEqual({
      id: 3,
      failed: true,
      value: `Code-Mode execution timed out after ${DEFAULT_RUN_TIMEOUT_MS}ms`,
    })
    expect(await server.run(4, CONNECTED)).toEqual(ok(4, true))
    expect(await server.run(5, READ_HOME)).toEqual(ok(5, HOME))
    expect(await server.close()).toEqual(CLEAN_EXIT)
  }, 60_000)

  it("delivers every reply still owed when the client closes stdin", async () => {
    const server = start()
    const slow = cell(1, 'await ctx.call("chat/read", { waitMs: 200 }); return done(1)')
    // The last frame has no newline: the client closed the pipe right after it.
    await server.write(`${slow}\n${cell(2, READ_HOME)}\n${cell(3, "return done(3)")}`)
    expect(await server.close()).toEqual({ ...CLEAN_EXIT, unread: [ok(1, 1), ok(2, HOME), ok(3, 3)] })
  }, 60_000)

  it("starts clean over the same workspace after the previous server was killed owing a reply", async () => {
    const crashed = start()
    expect(await crashed.run(1, CONNECT)).toEqual(ok(1, true))
    await crashed.write(`${cell(2, "while (true) {}")}\n`)
    crashed.child.kill("SIGKILL")
    expect(await crashed.next()).toBeNull()

    const replacement = start()
    expect(await replacement.run(1, CONNECTED)).toEqual(ok(1, false))
    expect(await replacement.run(2, READ_HOME)).toEqual(ok(2, HOME))
    expect(await replacement.close()).toEqual(CLEAN_EXIT)
  }, 60_000)

  it("keeps U+2028 and U+2029 inside JSON strings in a single frame", async () => {
    const server = start()
    expect(await server.run(1, 'return done("a\u2028b".length)')).toEqual(ok(1, 3))
    expect(await server.run(2, 'return done("c\u2029d".length)')).toEqual(ok(2, 3))
    expect(await server.close()).toEqual(CLEAN_EXIT)
  }, 60_000)
})
