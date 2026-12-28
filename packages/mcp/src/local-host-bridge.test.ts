import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../../..")

// Stands in for the `claude` and `codex` CLIs. The prompt argument selects the behavior, and every start is
// logged so tests can assert on real process lifetimes. No model provider is contacted.
const FAKE_CLI = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs"
const args = process.argv.slice(2)
const codex = args[0] === "exec"
const text = args.at(-1).split("User: ").at(-1)
const idFlag = codex ? (args[1] === "resume" ? "resume" : "exec") : args.includes("--resume") ? "--resume" : "--session-id"
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, text, idFlag, id: args[args.indexOf(idFlag) + 1] }) + "\\n")
const print = (value) => console.log(JSON.stringify(value))
const delta = (value) => print(codex ? { type: "item.updated", item: { type: "agent_message", text: value } } : { type: "stream_event", event: { type: "content_block_delta", delta: { text: value } } })
const used = process.env.FAKE_LOG + ".sessions"
if (idFlag === "--session-id") {
  const id = args[args.indexOf(idFlag) + 1]
  if (existsSync(used) && readFileSync(used, "utf8").includes(id)) {
    console.error("Error: Session ID " + id + " is already in use.")
    process.exit(1)
  }
  appendFileSync(used, id + "\\n")
}
if (codex) print({ type: "thread.started", thread_id: "thread-1" })
if (text.startsWith("stubborn")) process.on("SIGTERM", () => {})
if (text.startsWith("partial")) delta("half an answer")
if (!text.startsWith("quick")) while (!existsSync(process.env.FAKE_LATCH)) await Bun.sleep(10)
print(codex ? { type: "item.completed", item: { type: "agent_message", text: "reply to " + text } } : { type: "result", result: "reply to " + text })
`

interface Start {
  readonly pid: number
  readonly text: string
  readonly idFlag: string
  readonly id: string
}
interface Snapshot {
  readonly sessionToken: string
  readonly typing: boolean
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (label: string, check: () => boolean | Promise<boolean>, timeoutMs = 6_000) => {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(15)
  }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function startHost(client: "claude" | "codex" = "claude") {
  const dir = mkdtempSync(join(tmpdir(), "stax-bridge-test-"))
  const bin = join(dir, "bin")
  const temp = join(dir, "tmp")
  mkdirSync(bin)
  mkdirSync(temp)
  writeFileSync(join(bin, client), FAKE_CLI, { mode: 0o755 })
  const log = join(dir, "starts.jsonl")
  const latch = join(dir, "latch")
  writeFileSync(log, "")

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port
  await probe.stop(true)

  const host = Bun.spawn([process.execPath, join(ROOT, "scripts/stax-local-host.mjs")], {
    cwd: ROOT,
    env: { PATH: bin, HOME: dir, TMPDIR: temp, PORT: String(port), FAKE_LOG: log, FAKE_LATCH: latch },
    stdout: "ignore",
    stderr: "ignore",
  })
  const starts = (): ReadonlyArray<Start> =>
    readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Start)
  cleanups.push(() => {
    host.kill("SIGKILL")
    for (const { pid } of starts()) if (isAlive(pid)) process.kill(pid, "SIGKILL")
  })

  const base = `http://127.0.0.1:${port}/api/agent`
  const status = async () => (await (await fetch(`${base}/status`)).json()) as Snapshot
  await until("host", () => fetch(`${base}/status`).then((r) => r.ok, () => false))
  const { sessionToken } = await status()
  const post = async (path: string, body: object = {}, expectedStatus = 200) => {
    const res = await fetch(`${base}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stax-session": sessionToken },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(expectedStatus)
  }
  const send = (text: string) => post("message", { text })
  const transcript = async () => (await status()).messages.map((m) => `${m.role}: ${m.text}`)
  await post("connect", { client })
  return { host, bin, temp, starts, post, send, status, transcript, release: () => writeFileSync(latch, "") }
}

describe("local host CLI bridge lifecycle", () => {
  it("runs quick messages one at a time and resumes the same CLI session", async () => {
    const h = await startHost()
    await h.send("first")
    await h.send("second")
    await until("first start", () => h.starts().length > 0)
    await Bun.sleep(300)
    expect(h.starts().map((s) => s.text)).toEqual(["first"])

    h.release()
    await until("both replies", async () => (await h.transcript()).length === 4)
    expect(await h.transcript()).toEqual([
      "user: first",
      "user: second",
      "agent: reply to first",
      "agent: reply to second",
    ])
    const [first, second] = h.starts()
    expect([first!.idFlag, second!.idFlag]).toEqual(["--session-id", "--resume"])
    expect(second!.id).toBe(first!.id)
  }, 15_000)

  it("stops without an exit-code line and accepts the next message", async () => {
    const h = await startHost()
    await h.send("hold")
    await until("start", () => h.starts().length === 1)
    await h.post("stop")
    await until("child exit", () => !isAlive(h.starts()[0]!.pid))
    await h.send("quick")
    await until("reply", async () => (await h.transcript()).includes("agent: reply to quick"))
    expect(await h.transcript()).toEqual(["user: hold", "user: quick", "agent: reply to quick"])
  }, 15_000)

  it("labels a reply that was stopped midway", async () => {
    const h = await startHost()
    await h.send("partial")
    await until("start", () => h.starts().length === 1)
    await Bun.sleep(300)
    await h.post("stop")
    await until("partial reply", async () => (await h.transcript()).length === 2)
    expect((await h.transcript())[1]).toBe("agent: half an answer\n\n(Stopped before finishing.)")
    expect((await h.status()).typing).toBe(false)
  }, 15_000)

  it("still reports a CLI that dies on its own", async () => {
    const h = await startHost()
    await h.send("hold")
    await until("start", () => h.starts().length === 1)
    process.kill(h.starts()[0]!.pid, "SIGTERM")
    await until("exit line", async () => (await h.transcript()).length === 2)
    expect((await h.transcript())[1]).toBe("system: Claude Code exited with code 143.")
  }, 15_000)

  it("applies the same queue and Stop handling to Codex", async () => {
    const h = await startHost("codex")
    await h.send("partial")
    await until("start", () => h.starts().length === 1)
    await Bun.sleep(300)
    await h.post("stop")
    await until("partial reply", async () => (await h.transcript()).length === 2)
    await h.send("quick one")
    await h.send("quick two")
    await until("replies", async () => (await h.transcript()).length === 6)
    expect(await h.transcript()).toEqual([
      "user: partial",
      "agent: half an answer\n\n(Stopped before finishing.)",
      "user: quick one",
      "user: quick two",
      "agent: reply to quick one",
      "agent: reply to quick two",
    ])
    expect(h.starts().map((s) => s.idFlag)).toEqual(["exec", "resume", "resume"])
  }, 15_000)

  it("reports queued messages that Stop discards", async () => {
    const h = await startHost()
    await h.send("hold")
    await h.send("quick")
    await until("start", () => h.starts().length > 0)
    await h.post("stop")
    await until("child exit", () => h.starts().every((s) => !isAlive(s.pid)))
    await Bun.sleep(300)
    expect(h.starts().map((s) => s.text)).toEqual(["hold"])
    expect(await h.transcript()).toEqual([
      "user: hold",
      "user: quick",
      "system: Stopped. 1 queued message was not sent to Claude Code.",
    ])
  }, 15_000)

  it("a rejected connect leaves the running turn and its queue alone", async () => {
    const h = await startHost()
    await h.send("hold")
    await h.send("quick")
    await until("start", () => h.starts().length === 1)
    await h.post("connect", { client: "codex" }, 400)
    h.release()
    await until("both replies", async () => (await h.transcript()).length === 4)
    expect((await h.transcript()).slice(2)).toEqual(["agent: reply to hold", "agent: reply to quick"])
  }, 15_000)

  for (const client of ["cli", "antigravity"]) {
    it(`refuses the ${client} client when the claude CLI it needs is missing`, async () => {
      const h = await startHost("codex")
      await h.post("connect", { client }, 400)
      await h.send("quick")
      await until("reply", async () => (await h.transcript()).includes("agent: reply to quick"))
    }, 15_000)
  }

  for (const client of ["claude", "codex"] as const) {
    it(`reports a ${client} CLI that cannot start and keeps serving`, async () => {
      const h = await startHost(client)
      rmSync(join(h.bin, client))
      await h.send("one")
      await h.send("two")
      await until("both failures", async () => (await h.transcript()).length === 4)
      const failures = (await h.transcript()).filter((line) => line.startsWith("system: "))
      expect(failures).toHaveLength(2)
      for (const line of failures) expect(line).toContain("bridge interrupted")
      expect((await h.status()).typing).toBe(false)
    }, 15_000)
  }

  it("leaves no child and no late reply after Disconnect, even when the CLI ignores SIGTERM", async () => {
    const h = await startHost()
    await h.send("stubborn one")
    await h.send("stubborn two")
    await until("start", () => h.starts().length > 0)
    await Bun.sleep(300)
    await h.post("disconnect")
    await until("children to exit", () => h.starts().every((s) => !isAlive(s.pid)))
    h.release()
    await Bun.sleep(300)
    expect(await h.transcript()).toEqual(["user: stubborn one", "user: stubborn two"])
  }, 15_000)

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${signal} stops the CLI child and removes the MCP config`, async () => {
      const h = await startHost()
      await h.send("hold")
      await until("start", () => h.starts().length === 1)
      const configs = () => readdirSync(h.temp).filter((f) => f.startsWith("stax-mcp-"))
      expect(configs()).toHaveLength(1)
      h.host.kill(signal)
      await h.host.exited
      expect(isAlive(h.starts()[0]!.pid)).toBe(false)
      expect(configs()).toEqual([])
    }, 15_000)
  }
})
