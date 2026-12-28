#!/usr/bin/env bun
// Local Stax Host Server + Live 2-Way Agent Bridge (Code-Mode MCP + SSE + Local CLI Streaming).
// Serves Brotli/Gzip sealed apps/host/dist/ alongside:
//   POST /api/mcp               -> Live @stax/mcp Code-Mode HTTP endpoint (chat/connect, chat/read, chat/send, abi/*, whatsabi/*, node/*)
//   GET  /api/agent/status      -> Local bridge health, detected local CLIs (claude/codex), and session CSRF token
//   GET  /api/agent/events      -> Real-time Server-Sent Events stream for 2-way UI <-> Agent chat
//   POST /api/agent/connect     -> 1-click connect local Claude Code / Codex CLI OR external MCP agent
//   POST /api/agent/message     -> Send user message from Stax UI to connected agent (streams live deltas back)
//   POST /api/agent/stop        -> Abort an in-flight local CLI reply
//   POST /api/agent/disconnect  -> Disconnect active agent cleanly
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"
import { createStaxMcpServer } from "../packages/mcp/src/index.ts"

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, "..")
const DIST_DIR = join(ROOT, "apps/host/dist")
const PUB_DIR = join(ROOT, "apps/host/public")
const PROTO_PATH = join(ROOT, "docs/stax-ui-prototype.html")
const PORT = Number(process.env.PORT || 4177)
const HOST = "127.0.0.1"
const SESSION_TOKEN = randomBytes(32).toString("hex")

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
}
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"])

const claudeBin = Bun.which("claude")
const codexBin = Bun.which("codex")
const agyBin = Bun.which("agy")

const detectedClis = [
  ...(claudeBin ? ["claude"] : []),
  ...(codexBin ? ["codex"] : []),
  ...(agyBin ? ["agy"] : []),
]

const mcpServer = createStaxMcpServer({
  workspaceRoot: ROOT,
  allowUnauthenticatedLocalDev: true,
})
const channel = mcpServer.chatChannel

// Ephemeral MCP config pointing local CLI sessions back at this Stax host's live /api/mcp
const mcpConfigPath = join(tmpdir(), `stax-mcp-${PORT}-${process.pid}.json`)
writeFileSync(
  mcpConfigPath,
  JSON.stringify(
    {
      mcpServers: {
        stax: {
          type: "http",
          url: `http://${HOST}:${PORT}/api/mcp`,
        },
      },
    },
    null,
    2,
  ),
  "utf8",
)

process.on("exit", () => {
  try {
    unlinkSync(mcpConfigPath)
  } catch {}
})

const KILL_GRACE_MS = 2_000

let activeCliSession = null
// One CLI process runs at a time: turns share a CLI session, which cannot be resumed concurrently.
let activeTurn = null
let pendingTurns = []

function enqueueTurn(text, context) {
  const { promise: whenCancelled, resolve: resolveCancelled } = Promise.withResolvers()
  pendingTurns.push({
    session: activeCliSession,
    text,
    context,
    proc: null,
    cancelled: false,
    whenCancelled,
    resolveCancelled,
  })
  void drainTurns()
}

async function drainTurns() {
  if (activeTurn) return
  while (pendingTurns.length > 0) {
    const turn = pendingTurns.shift()
    activeTurn = turn
    try {
      await (turn.session.client === "codex" ? runCodexTurn(turn) : runClaudeTurn(turn))
    } finally {
      activeTurn = null
    }
  }
}

// Cancels the running turn and drops queued ones. Returns how many queued turns were dropped.
function cancelTurns() {
  const dropped = pendingTurns.length
  pendingTurns = []
  const turn = activeTurn
  if (turn && !turn.cancelled) {
    turn.cancelled = true
    turn.resolveCancelled()
    turn.proc?.kill()
    const forceKill = setTimeout(() => turn.proc?.kill("SIGKILL"), KILL_GRACE_MS)
    void turn.proc?.exited.then(() => clearTimeout(forceKill))
  }
  return dropped
}

// Waits for a cancelled child to exit, then keeps any visible partial reply, labelled as stopped.
async function finishCancelledTurn(turn, messageId, partialText) {
  await turn.proc.exited
  const text = partialText.trim()
  if (!text) return
  turn.session.turnCount += 1
  if (activeCliSession !== turn.session) return
  channel.appendMessage({
    id: messageId,
    role: "agent",
    text: `${text}\n\n(Stopped before finishing.)`,
    agentName: turn.session.name,
  })
}

const fileCache = new Map()

function isAllowedLocalOrigin(req) {
  const host = (req.headers.get("host") || "").toLowerCase()
  if (host && !host.startsWith("127.0.0.1") && !host.startsWith("localhost")) {
    return false
  }
  const origin = req.headers.get("origin")
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"
  } catch {
    return false
  }
}

function checkSessionCsrf(req) {
  if (!isAllowedLocalOrigin(req)) return false
  const provided = req.headers.get("x-stax-session")
  return typeof provided === "string" && provided === SESSION_TOKEN
}

function buildSystemPrompt(context) {
  const ctxSummary = context && typeof context === "object"
    ? JSON.stringify({
        network: context.network ?? "local-testnet",
        ethBalance: context.ethBalance ?? "1",
        usdcBalance: context.usdcBalance ?? "0",
        blockNumber: context.blockNumber ?? "25000000",
        savedApps: Array.isArray(context.savedApps) ? context.savedApps : [],
      })
    : "{}"
  return [
    "You are connected 2-way inside the Stax local-first Ethereum wallet and app browser UI.",
    `Current Stax session context: ${ctxSummary}.`,
    "Keep replies concise, concrete, and directly helpful for an Ethereum engineer.",
    "You have access to the live Stax MCP server (`stax`) with Code-Mode `run` tool (`node/read`, `abi/decode`, `abi/encode`, `whatsabi/inspect`, `wiki/read`, `chat/send`, `greenfield/plan`).",
    "Never claim to have signed or broadcast a transaction yourself: wallet signing and publishing are strictly personOnly in Stax.",
  ].join(" ")
}

async function runClaudeTurn(turn) {
  const { session, text: userText, context } = turn
  const turnMsgId = `cli-${Date.now()}`
  const agentName = session.name
  channel.setTyping(true, agentName)

  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--mcp-config",
    mcpConfigPath,
    "--append-system-prompt",
    buildSystemPrompt(context),
  ]
  if (session.turnCount === 0) {
    // Claude refuses a session ID that an earlier attempt already used, even one that never replied.
    if (session.cliSessionStarted) session.cliSessionId = randomUUID()
    session.cliSessionStarted = true
    args.push("--session-id", session.cliSessionId)
  } else {
    args.push("--resume", session.cliSessionId)
  }
  args.push(userText)

  const env = { ...process.env }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT

  try {
    const proc = Bun.spawn([claudeBin, ...args], {
      cwd: ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    turn.proc = proc

    let streamedText = ""
    let finalResultText = ""
    let stderrText = ""

    const readStderr = (async () => {
      const dec = new TextDecoder()
      for await (const chunk of proc.stderr) {
        stderrText += dec.decode(chunk, { stream: true })
      }
    })()

    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    let buffer = ""
    while (true) {
      const chunk = await Promise.race([reader.read(), turn.whenCancelled])
      if (turn.cancelled || chunk.done) break
      const { value } = chunk
      buffer += dec.decode(value, { stream: true })
      let nl = buffer.indexOf("\n")
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line.startsWith("{")) {
          try {
            const ev = JSON.parse(line)
            if (ev.type === "stream_event" && ev.event?.type === "content_block_delta") {
              const delta = ev.event?.delta?.text
              if (typeof delta === "string" && delta.length > 0) {
                streamedText += delta
                channel.pushDelta(turnMsgId, delta, agentName)
              }
            } else if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
              const full = ev.message.content
                .filter((b) => b && b.type === "text" && typeof b.text === "string")
                .map((b) => b.text)
                .join("")
              if (full.length > streamedText.length) {
                const diff = full.slice(streamedText.length)
                streamedText = full
                channel.pushDelta(turnMsgId, diff, agentName)
              }
            } else if (ev.type === "result" && typeof ev.result === "string") {
              finalResultText = ev.result
            }
          } catch {
            // ignore non-json trace lines
          }
        }
        nl = buffer.indexOf("\n")
      }
    }
    const exit = await Promise.race([Promise.all([proc.exited, readStderr]), turn.whenCancelled])
    if (turn.cancelled) return await finishCancelledTurn(turn, turnMsgId, streamedText)
    const [code] = exit

    const finalText = (streamedText || finalResultText).trim()
    if (finalText.length > 0) {
      session.turnCount += 1
      channel.appendMessage({
        id: turnMsgId,
        role: "agent",
        text: finalText,
        agentName,
      })
    } else if (code !== 0) {
      channel.setTyping(false, agentName)
      channel.appendMessage({
        role: "system",
        text: `Claude Code exited with code ${code}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 240)}` : "."}`,
      })
    } else {
      channel.setTyping(false, agentName)
    }
  } catch (err) {
    channel.setTyping(false, agentName)
    channel.appendMessage({
      role: "system",
      text: `Claude Code bridge interrupted: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
}

async function runCodexTurn(turn) {
  const { session, text: userText, context } = turn
  const turnMsgId = `cli-${Date.now()}`
  const agentName = session.name
  channel.setTyping(true, agentName)

  const prompt =
    session.turnCount === 0
      ? `${buildSystemPrompt(context)}\n\nUser: ${userText}`
      : userText

  const args =
    session.turnCount === 0 || !session.threadId
      ? ["exec", "--json", "--skip-git-repo-check", prompt]
      : ["exec", "resume", session.threadId, "--json", prompt]

  try {
    const proc = Bun.spawn([codexBin, ...args], {
      cwd: ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    turn.proc = proc

    let fullText = ""
    let stderrText = ""
    const readStderr = (async () => {
      const dec = new TextDecoder()
      for await (const chunk of proc.stderr) {
        stderrText += dec.decode(chunk, { stream: true })
      }
    })()

    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    let buffer = ""
    while (true) {
      const chunk = await Promise.race([reader.read(), turn.whenCancelled])
      if (turn.cancelled || chunk.done) break
      const { value } = chunk
      buffer += dec.decode(value, { stream: true })
      let nl = buffer.indexOf("\n")
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line.startsWith("{")) {
          try {
            const ev = JSON.parse(line)
            if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
              session.threadId = ev.thread_id
            } else if (
              (ev.type === "item.completed" || ev.type === "item.updated") &&
              ev.item?.type === "agent_message" &&
              typeof ev.item?.text === "string"
            ) {
              const next = ev.item.text
              if (next.length > fullText.length) {
                const diff = next.slice(fullText.length)
                fullText = next
                channel.pushDelta(turnMsgId, diff, agentName)
              }
            }
          } catch {
            // ignore non-json lines
          }
        }
        nl = buffer.indexOf("\n")
      }
    }
    const exit = await Promise.race([Promise.all([proc.exited, readStderr]), turn.whenCancelled])
    if (turn.cancelled) return await finishCancelledTurn(turn, turnMsgId, fullText)
    const [code] = exit

    const trimmed = fullText.trim()
    if (trimmed.length > 0) {
      session.turnCount += 1
      channel.appendMessage({
        id: turnMsgId,
        role: "agent",
        text: trimmed,
        agentName,
      })
    } else if (code !== 0) {
      channel.setTyping(false, agentName)
      channel.appendMessage({
        role: "system",
        text: `Codex exited with code ${code}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 240)}` : "."}`,
      })
    } else {
      channel.setTyping(false, agentName)
    }
  } catch (err) {
    channel.setTyping(false, agentName)
    channel.appendMessage({
      role: "system",
      text: `Codex bridge interrupted: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
}

function serveStatic(req, pathname) {
  if (pathname.includes("..")) {
    return new Response("Bad path", { status: 400 })
  }
  if (pathname === "/prototype" || pathname === "/prototype.html") {
    if (!existsSync(PROTO_PATH)) return new Response("Not found", { status: 404 })
    return new Response(readFileSync(PROTO_PATH), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    })
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  let target = join(DIST_DIR, rel)
  if (!existsSync(target) || statSync(target).isDirectory()) {
    const pubTarget = join(PUB_DIR, rel)
    if (existsSync(pubTarget) && !statSync(pubTarget).isDirectory()) target = pubTarget
  }
  if (!existsSync(target) || statSync(target).isDirectory()) {
    return new Response("Not found", { status: 404 })
  }

  const st = statSync(target)
  const ext = extname(target).toLowerCase()
  const key = `${target}:${st.mtimeMs}`
  let entry = fileCache.get(key)
  if (!entry) {
    const raw = readFileSync(target)
    entry = {
      raw,
      br: COMPRESSIBLE.has(ext)
        ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
        : null,
      gz: COMPRESSIBLE.has(ext) ? gzipSync(raw, { level: 6 }) : null,
    }
    fileCache.set(key, entry)
  }

  const ae = req.headers.get("accept-encoding") || ""
  const headers = {
    "content-type": MIME[ext] || "application/octet-stream",
    "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    vary: "Accept-Encoding",
    ...(rel === "stax.json" ? { "x-stax-bridge": "1" } : {}),
  }

  if (entry.br && ae.includes("br")) {
    return new Response(entry.br, {
      status: 200,
      headers: { ...headers, "content-encoding": "br" },
    })
  }
  if (entry.gz && ae.includes("gzip")) {
    return new Response(entry.gz, {
      status: 200,
      headers: { ...headers, "content-encoding": "gzip" },
    })
  }
  return new Response(entry.raw, { status: 200, headers })
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url)
    const { pathname } = url

    // Live Code-Mode MCP HTTP endpoint (shared with the 2-way chat channel!)
    if (pathname === "/api/mcp" || pathname.startsWith("/api/mcp/")) {
      return mcpServer.handleHttpRequest(req)
    }

    // Bridge status & session CSRF token bootstrap (localhost only)
    if (pathname === "/api/agent/status" && req.method === "GET") {
      if (!isAllowedLocalOrigin(req)) {
        return Response.json({ error: "Forbidden origin" }, { status: 403 })
      }
      const snap = channel.snapshot()
      return Response.json(
        {
          bridgeAvailable: true,
          sessionToken: SESSION_TOKEN,
          mcpEndpoint: `http://${HOST}:${PORT}/api/mcp`,
          detectedClis,
          ...snap,
        },
        { headers: { "cache-control": "no-store" } },
      )
    }

    // Live 2-way Server-Sent Events stream for browser UI
    if (pathname === "/api/agent/events" && req.method === "GET") {
      if (!isAllowedLocalOrigin(req)) {
        return Response.json({ error: "Forbidden origin" }, { status: 403 })
      }
      const encoder = new TextEncoder()
      let unsub = null
      let keepalive = null
      const stream = new ReadableStream({
        start(controller) {
          const sendEvent = (eventName, payload) => {
            try {
              controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`))
            } catch {
              // closed
            }
          }
          sendEvent("snapshot", {
            detectedClis,
            mcpEndpoint: `http://${HOST}:${PORT}/api/mcp`,
            ...channel.snapshot(),
          })
          unsub = channel.subscribe((ev) => {
            sendEvent(ev.type, ev)
          })
          keepalive = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": ping\n\n"))
            } catch {
              if (keepalive) clearInterval(keepalive)
            }
          }, 15_000)
        },
        cancel() {
          if (unsub) unsub()
          if (keepalive) clearInterval(keepalive)
        },
      })
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      })
    }

    // 1-click connect local CLI (Claude Code / Codex) or register external MCP wait state
    if (pathname === "/api/agent/connect" && req.method === "POST") {
      if (!checkSessionCsrf(req)) {
        return Response.json({ error: "Invalid session token or origin" }, { status: 403 })
      }
      const body = await req.json().catch(() => ({}))
      const client = body.client === "codex" ? "codex" : body.client === "antigravity" ? "antigravity" : body.client === "cli" ? "cli" : "claude"
      const mode = body.mode === "mcp" ? "mcp" : "local-cli"

      if (mode === "local-cli") {
        if (client === "codex" && !codexBin) {
          return Response.json({ error: "Codex CLI (`codex`) not found on PATH." }, { status: 400 })
        }
        // Every other local client runs through the `claude` CLI.
        if (client !== "codex" && !claudeBin) {
          return Response.json({ error: "Claude Code CLI (`claude`) not found on PATH." }, { status: 400 })
        }
      }
      // A rejected connect leaves the running turn and its queue alone.
      cancelTurns()

      if (mode === "local-cli") {
        const label = client === "codex" ? "Codex" : "Claude Code"
        const cliSessionId = randomUUID()
        activeCliSession = {
          client,
          name: label,
          cliSessionId,
          cliSessionStarted: false,
          threadId: null,
          turnCount: 0,
        }
        const agent = channel.connect({
          name: label,
          client,
          mode: "local-cli",
          sessionId: cliSessionId,
        })
        return Response.json({ ok: true, agent })
      }

      activeCliSession = null
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : `${client} (MCP)`
      const agent = channel.connect({ name, client, mode: "mcp" })
      return Response.json({ ok: true, agent })
    }

    // Send user chat message from Stax UI -> connected agent (MCP long-poll AND/OR local CLI)
    if (pathname === "/api/agent/message" && req.method === "POST") {
      if (!checkSessionCsrf(req)) {
        return Response.json({ error: "Invalid session token or origin" }, { status: 403 })
      }
      const body = await req.json().catch(() => ({}))
      const text = typeof body.text === "string" ? body.text.trim() : ""
      if (!text) return Response.json({ error: "Message text is required" }, { status: 400 })

      const msg = channel.appendMessage({ role: "user", text })
      const snap = channel.snapshot()

      if (snap.agent?.mode === "local-cli" && activeCliSession) {
        enqueueTurn(text, body.context)
      }

      return Response.json({ ok: true, message: msg })
    }

    if (pathname === "/api/agent/stop" && req.method === "POST") {
      if (!checkSessionCsrf(req)) {
        return Response.json({ error: "Invalid session token or origin" }, { status: 403 })
      }
      const dropped = cancelTurns()
      channel.setTyping(false)
      if (dropped > 0) {
        channel.appendMessage({
          role: "system",
          text: `Stopped. ${dropped} queued ${dropped === 1 ? "message was" : "messages were"} not sent to ${activeCliSession?.name ?? "the agent"}.`,
        })
      }
      return Response.json({ ok: true })
    }

    if (pathname === "/api/agent/disconnect" && req.method === "POST") {
      if (!checkSessionCsrf(req)) {
        return Response.json({ error: "Invalid session token or origin" }, { status: 403 })
      }
      cancelTurns()
      activeCliSession = null
      channel.disconnect()
      return Response.json({ ok: true })
    }

    return serveStatic(req, pathname)
  },
})

// Take the CLI child and the temporary MCP config down with the host.
async function shutdown() {
  void server.stop(true)
  const child = activeTurn?.proc
  cancelTurns()
  await child?.exited
  process.exit(0)
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, shutdown)

console.log(
  `Stax Local Host + 2-Way Agent Bridge listening at http://${HOST}:${server.port}/ (MCP: /api/mcp, CLIs: ${detectedClis.join(", ") || "none"})`,
)
