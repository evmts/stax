export type AgentBridgeMode = "mcp" | "local-cli"
export type AgentClientKind = "claude" | "codex" | "antigravity" | "cli" | "mcp"

export interface ConnectedAgentInfo {
  readonly name: string
  readonly client: AgentClientKind
  readonly mode: AgentBridgeMode
  readonly sessionId: string
  readonly connectedAtMs: number
}

export type SafeAgentUiAction =
  | { readonly kind: "open_swap"; readonly amountEth?: string; readonly slippageBps?: number }
  | { readonly kind: "open_simulator"; readonly to?: string; readonly calldata?: string; readonly valueEth?: string }
  | { readonly kind: "open_testnet" }

export interface AgentChatMessage {
  readonly seq: number
  readonly id: string
  readonly role: "user" | "agent" | "system"
  readonly text: string
  readonly agentName?: string
  readonly createdAtMs: number
  readonly action?: SafeAgentUiAction
}

export type AgentChannelEvent =
  | {
      readonly type: "status"
      readonly connected: boolean
      readonly agent: ConnectedAgentInfo | null
      readonly typing: boolean
    }
  | { readonly type: "typing"; readonly typing: boolean; readonly agentName: string }
  | { readonly type: "delta"; readonly messageId: string; readonly delta: string; readonly agentName: string }
  | { readonly type: "message"; readonly message: AgentChatMessage }

export interface AgentChannelSnapshot {
  readonly connected: boolean
  readonly agent: ConnectedAgentInfo | null
  readonly typing: boolean
  readonly lastSeq: number
  readonly messages: ReadonlyArray<AgentChatMessage>
}

export interface AgentChatChannel {
  readonly connect: (info: {
    readonly name: string
    readonly client?: AgentClientKind
    readonly mode?: AgentBridgeMode
    readonly sessionId?: string
  }) => ConnectedAgentInfo
  readonly disconnect: () => void
  readonly setTyping: (typing: boolean, agentName?: string) => void
  readonly pushDelta: (messageId: string, delta: string, agentName: string) => void
  readonly appendMessage: (input: {
    readonly role: "user" | "agent" | "system"
    readonly text: string
    readonly agentName?: string
    readonly action?: SafeAgentUiAction
    readonly id?: string
  }) => AgentChatMessage
  readonly readMessages: (afterSeq?: number, role?: "user" | "agent" | "system") => ReadonlyArray<AgentChatMessage>
  readonly waitForUserMessage: (afterSeq?: number, waitMs?: number) => Promise<ReadonlyArray<AgentChatMessage>>
  readonly snapshot: () => AgentChannelSnapshot
  readonly subscribe: (listener: (event: AgentChannelEvent) => void) => () => void
}

const MAX_MESSAGES = 200
const MAX_WAIT_MS = 15_000

export function sanitizeSafeAgentAction(raw: unknown): SafeAgentUiAction | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.kind === "open_swap") {
    return {
      kind: "open_swap",
      ...(typeof obj.amountEth === "string" ? { amountEth: obj.amountEth.slice(0, 32) } : {}),
      ...(typeof obj.slippageBps === "number" && Number.isFinite(obj.slippageBps)
        ? { slippageBps: Math.max(1, Math.min(5000, Math.round(obj.slippageBps))) }
        : {}),
    }
  }
  if (obj.kind === "open_simulator") {
    // A shortened field describes a different call. Keep the message but omit the whole action.
    const { to, calldata, valueEth } = obj
    if (
      (typeof to === "string" && to.length > 64) ||
      (typeof calldata === "string" && calldata.length > 16_384) ||
      (typeof valueEth === "string" && valueEth.length > 32)
    ) {
      return undefined
    }
    return {
      kind: "open_simulator",
      ...(typeof to === "string" ? { to } : {}),
      ...(typeof calldata === "string" ? { calldata } : {}),
      ...(typeof valueEth === "string" ? { valueEth } : {}),
    }
  }
  if (obj.kind === "open_testnet") {
    return { kind: "open_testnet" }
  }
  return undefined
}

export function createAgentChatChannel(nowMs: () => number = () => Date.now()): AgentChatChannel {
  let connectedAgent: ConnectedAgentInfo | null = null
  let typing = false
  let seq = 0
  const messages: Array<AgentChatMessage> = []
  const listeners = new Set<(event: AgentChannelEvent) => void>()
  const userWaiters = new Set<{
    readonly afterSeq: number
    readonly resolve: (msgs: ReadonlyArray<AgentChatMessage>) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()

  const emit = (event: AgentChannelEvent) => {
    for (const fn of listeners) {
      try {
        fn(event)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const flushUserWaiters = () => {
    for (const waiter of [...userWaiters]) {
      const matched = messages.filter((m) => m.role === "user" && m.seq > waiter.afterSeq)
      if (matched.length > 0) {
        clearTimeout(waiter.timer)
        userWaiters.delete(waiter)
        waiter.resolve(matched)
      }
    }
  }

  return {
    connect(info) {
      const cleanName = info.name.trim().slice(0, 64) || "Connected Agent"
      connectedAgent = {
        name: cleanName,
        client: info.client ?? "mcp",
        mode: info.mode ?? "mcp",
        sessionId: info.sessionId?.trim().slice(0, 128) || `stax-agent-${nowMs()}`,
        connectedAtMs: nowMs(),
      }
      typing = false
      emit({ type: "status", connected: true, agent: connectedAgent, typing: false })
      return connectedAgent
    },

    disconnect() {
      connectedAgent = null
      typing = false
      emit({ type: "status", connected: false, agent: null, typing: false })
    },

    setTyping(nextTyping, agentName) {
      typing = nextTyping
      emit({
        type: "typing",
        typing: nextTyping,
        agentName: agentName ?? connectedAgent?.name ?? "Agent",
      })
    },

    pushDelta(messageId, delta, agentName) {
      if (!delta) return
      emit({ type: "delta", messageId, delta, agentName })
    },

    appendMessage(input) {
      const cleanText = input.text.trim().slice(0, 32_768)
      seq += 1
      const msg: AgentChatMessage = {
        seq,
        id: input.id ?? `ch-${seq}-${nowMs()}`,
        role: input.role,
        text: cleanText,
        ...(input.agentName ? { agentName: input.agentName } : {}),
        createdAtMs: nowMs(),
        ...(input.action ? { action: input.action } : {}),
      }
      messages.push(msg)
      if (messages.length > MAX_MESSAGES) {
        messages.splice(0, messages.length - MAX_MESSAGES)
      }
      if (input.role === "agent") {
        typing = false
      }
      emit({ type: "message", message: msg })
      if (input.role === "user") {
        flushUserWaiters()
      }
      return msg
    },

    readMessages(afterSeq = 0, role) {
      return messages.filter((m) => m.seq > afterSeq && (role === undefined || m.role === role))
    },

    waitForUserMessage(afterSeq = 0, waitMs = 0) {
      const existing = messages.filter((m) => m.role === "user" && m.seq > afterSeq)
      if (existing.length > 0 || waitMs <= 0) {
        return Promise.resolve(existing)
      }
      const boundedWait = Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(waitMs)))
      return new Promise((resolve) => {
        const entry = {
          afterSeq,
          resolve,
          timer: setTimeout(() => {
            userWaiters.delete(entry)
            resolve([])
          }, boundedWait),
        }
        userWaiters.add(entry)
      })
    },

    snapshot() {
      return {
        connected: connectedAgent !== null,
        agent: connectedAgent,
        typing,
        lastSeq: seq,
        messages: [...messages],
      }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
