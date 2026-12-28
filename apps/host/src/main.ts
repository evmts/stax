import { BrowserHost } from "@effect/ui/html"
import { Effect, Scope } from "effect"
import type { IntegrityHash } from "@stax/core"
import { sanitizeAppSlug } from "./jit-helpers.ts"
import {
  HostMsg,
  initialHostModel,
  type HostEventMessage,
  type HostMessage,
  type HostModel,
  type SavedCustomApp,
} from "./model.ts"
import { PRACTICE_ACCOUNT, parseEthToWei } from "./practice-math.ts"
import type { LazyHostRuntime } from "./runtime.ts"
import { StaxHostComponent, registerSimulatorViews } from "./view.ts"

const SAVED_APPS_STORAGE_KEY = "stax.savedApps.v1"
const QUICK_PRESETS = ["0.05", "0.1", "0.25"] as const

/** Let the focused control handle Enter instead of invoking a page shortcut. */
export function isNativeEnterTarget(target: Element | null, within?: Element): boolean {
  const control = target?.closest?.("button, a[href], summary, select")
  return Boolean(control && (!within || within.contains(control)))
}

/** Ignore repeated UI actions while the first one is pending. */
export function singlePendingAction<Input, Result>(run: (input: Input) => Promise<Result>) {
  let pending = false
  return async (input: Input): Promise<Result | undefined> => {
    if (pending) return undefined
    pending = true
    try {
      return await run(input)
    } finally {
      pending = false
    }
  }
}

/** A resolved fetch can still be a failed command. */
export function checkAgentResponse(response: Pick<Response, "ok" | "status">): Promise<void> {
  return response.ok ? Promise.resolve() : Promise.reject(new Error(`HTTP ${response.status}`))
}

export async function copyText(text: string, browser: { readonly clipboard?: Pick<Clipboard, "writeText"> } | undefined): Promise<boolean> {
  try {
    if (!browser?.clipboard?.writeText) return false
    await browser.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function loadSavedAppsFromStorage(): ReadonlyArray<SavedCustomApp> {
  if (typeof window === "undefined" || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(SAVED_APPS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is SavedCustomApp =>
        typeof item === "object" &&
        item !== null &&
        typeof item.slug === "string" &&
        typeof item.version === "string" &&
        typeof item.slippageBps === "number" &&
        typeof item.defaultAmountEth === "string" &&
        typeof item.manifestDigest === "string" &&
        typeof item.staxUri === "string" &&
        typeof item.shareUrl === "string" &&
        typeof item.vfsPath === "string" &&
        typeof item.shared === "boolean",
    )
  } catch {
    return []
  }
}

function saveAppRecordToStorage(record: SavedCustomApp): void {
  if (typeof window === "undefined" || !window.localStorage) return
  try {
    const existing = loadSavedAppsFromStorage()
    const next = [record, ...existing.filter((a) => a.slug !== record.slug)].slice(0, 20)
    window.localStorage.setItem(SAVED_APPS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // storage disabled or quota full; in-memory VFS still holds the sealed bundle
  }
}

function detectPreferredTheme(base: HostModel): HostModel {
  if (typeof window === "undefined") return base
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""))
  const themeParam = params.get("theme")
  if (themeParam === "paper-dark" || themeParam === "dark" || themeParam === "night") {
    return { ...base, theme: "paper-dark" }
  }
  if (themeParam === "paper-light" || themeParam === "light" || themeParam === "paper") {
    return { ...base, theme: "paper-light" }
  }
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return { ...base, theme: "paper-dark" }
  }
  return { ...base, theme: "paper-light" }
}

async function computeSha384Sri(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-384", bytes)
  const arr = new Uint8Array(digest)
  let binary = ""
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]!)
  }
  return `sha384-${btoa(binary)}`
}

/**
 * Verifies the sealed host release (`/stax.json`) against `/index.html` via WebCrypto SHA-384.
 * Fails closed on sealed builds whenever WebCrypto, `/stax.json`, or `/index.html` fails or disagrees.
 */
async function verifyHostBundleRelease(
  send: (msg: HostMessage) => void,
  uri: string,
): Promise<{ readonly ok: boolean; readonly bridgeHeader: boolean }> {
  const isSealedBuild =
    typeof document !== "undefined" && document.querySelector("script[data-stax-sri]") !== null

  if (typeof fetch !== "function" || typeof crypto === "undefined" || !crypto.subtle) {
    if (isSealedBuild) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: "WebCrypto SHA-384 is required to verify a sealed Stax release.",
        }),
      )
      return { ok: false, bridgeHeader: false }
    }
    return { ok: true, bridgeHeader: false }
  }

  try {
    const manifestRes = await fetch("/stax.json", { cache: "no-store" })
    const bridgeHeader = manifestRes.headers.get("x-stax-bridge") === "1"
    if (!manifestRes.ok) {
      if (isSealedBuild) {
        send(
          HostMsg.IntegrityBlocked({
            uri,
            reason: `/stax.json returned HTTP ${manifestRes.status}`,
          }),
        )
        return { ok: false, bridgeHeader }
      }
      return { ok: true, bridgeHeader }
    }
    const manifest = (await manifestRes.json()) as {
      readonly resources?: Record<string, string>
    }
    const expectedHtmlDigest = manifest.resources?.["/index.html"]
    if (!expectedHtmlDigest) {
      if (isSealedBuild) {
        send(
          HostMsg.IntegrityBlocked({
            uri,
            reason: "/stax.json is missing /index.html SHA-384 pin.",
          }),
        )
        return { ok: false, bridgeHeader }
      }
      return { ok: true, bridgeHeader }
    }
    const htmlRes = await fetch("/index.html", { cache: "no-store" })
    if (!htmlRes.ok) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: `/index.html returned HTTP ${htmlRes.status}`,
        }),
      )
      return { ok: false, bridgeHeader }
    }
    const actualHtmlDigest = await computeSha384Sri(await htmlRes.arrayBuffer())
    if (actualHtmlDigest !== expectedHtmlDigest) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: `Expected ${expectedHtmlDigest}, received ${actualHtmlDigest}`,
        }),
      )
      return { ok: false, bridgeHeader }
    }
    send(HostMsg.IntegrityVerified({ uri, digest: actualHtmlDigest }))
    return { ok: true, bridgeHeader }
  } catch (err) {
    if (isSealedBuild) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: err instanceof Error ? err.message : String(err),
        }),
      )
      return { ok: false, bridgeHeader: false }
    }
    return { ok: true, bridgeHeader: false }
  }
}

export async function mountWebHost(rootElement: HTMLElement | null): Promise<() => void> {
  if (!rootElement) return () => {}
  const origin = typeof window !== "undefined" ? window.location.origin : "https://stack.tevm.sh"

  // Lazy code-split runtime housing StaxNode, WalletService, VfsService, and SHA-384 sealing.
  // Keeps Second 0 boot bundle lean while intent + post-load idle prefetch warms it off the paint path.
  let runtimeModulePromise: Promise<typeof import("./runtime.ts")> | null = null
  let runtimePromise: Promise<LazyHostRuntime> | null = null
  let resolvedRuntime: LazyHostRuntime | null = null
  let simViewPromise: Promise<void> | null = null

  const ensureSimulatorView = (): Promise<void> => {
    if (!simViewPromise) {
      simViewPromise = import("./simulator-view.ts")
        .then((mod) => {
          registerSimulatorViews({
            renderTraceInspectorPro: mod.renderTraceInspectorPro,
            renderSimulatorFramePro: mod.renderSimulatorFramePro,
          })
          mountedSend?.(HostMsg.SimulatorViewLoaded())
        })
        .catch(() => {
          simViewPromise = null
        })
    }
    return simViewPromise
  }

  const prefetchRuntimeChunk = (): Promise<typeof import("./runtime.ts")> => {
    void ensureSimulatorView()
    if (!runtimeModulePromise) {
      runtimeModulePromise = import("./runtime.ts")
      void runtimeModulePromise.catch(() => {
        runtimeModulePromise = null
      })
    }
    return runtimeModulePromise
  }

  const getRuntime = (): Promise<LazyHostRuntime> => {
    if (!runtimePromise) {
      runtimePromise = Promise.all([prefetchRuntimeChunk(), ensureSimulatorView()]).then(
        async ([mod]) => {
          const rt = await mod.createLazyHostRuntime(origin)
          resolvedRuntime = rt
          return rt
        },
      )
      void runtimePromise.catch(() => {
        runtimePromise = null
      })
    } else {
      // A previously failed view import can retry even if the runtime is ready.
      void ensureSimulatorView()
    }
    return runtimePromise
  }

  const warmRuntime = () => {
    void prefetchRuntimeChunk()
      .then(() => {
        if (runtimePromise) return
        if (typeof window !== "undefined") {
          requestAnimationFrame(() => {
            setTimeout(() => void getRuntime().catch(() => {}), 0)
          })
        } else {
          void getRuntime().catch(() => {})
        }
      })
      .catch(() => {})
  }

  const uiScope = Scope.makeUnsafe()
  const persistedApps = loadSavedAppsFromStorage()
  const seed: HostModel = {
    ...detectPreferredTheme(initialHostModel(origin)),
    savedApps: persistedApps,
  }
  rootElement.replaceChildren()

  let mountedSend: ((msg: HostMessage) => void) | null = null
  let scrollQueued = false
  let bridgeSessionToken = ""
  let agentEventSource: EventSource | null = null

  const scrollStreamToBottom = () => {
    if (scrollQueued || typeof window === "undefined") return
    scrollQueued = true
    requestAnimationFrame(() => {
      scrollQueued = false
      if (rootElement.querySelector(".stax-turn")) {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" })
      }
    })
  }

  const focusComposer = () => {
    const nameInput = rootElement.querySelector<HTMLInputElement>("[data-save-app-name]")
    if (nameInput) {
      nameInput.focus()
      nameInput.select()
      return
    }
    const input = rootElement.querySelector<HTMLInputElement>('input[name="composer"]')
    input?.focus()
  }

  const requestApproval = singlePendingAction((trigger: "user" | "agent") =>
    getRuntime().then((rt) => rt.signActivePreview(trigger)),
  )
  let simCopyTimer: ReturnType<typeof setTimeout> | undefined

  const handleEvent = (event: HostEventMessage) => {
    const send = mountedSend
    if (!send) return

    if (event._tag === "RequestedHostReverify") {
      void verifyHostBundleRelease(send, seed.addressBar)
      return
    }

    if (event._tag === "RequestedCopyText") {
      void copyText(event.text, typeof navigator === "undefined" ? undefined : navigator).then((copied) => {
        if (!copied) {
          send(HostMsg.AppendChat({
            entry: {
              id: `copy-err-${Date.now()}`,
              role: "system",
              text: "Couldn’t copy to the clipboard. Select the text and copy it manually.",
              tone: "danger",
            },
          }))
          return
        }
        if (event.kind === "share") send(HostMsg.MarkShareCopied())
        if (event.kind === "mcp") send(HostMsg.MarkMcpCopied())
        if (event.kind === "sim" && event.tag) {
          send(HostMsg.MarkSimCopied({ tag: event.tag }))
          clearTimeout(simCopyTimer)
          simCopyTimer = setTimeout(() => send(HostMsg.MarkSimCopied({ tag: "" })), 1600)
        }
      })
      return
    }

    if (event._tag === "RequestedInstallPublishedSwap") {
      void getRuntime()
        .then((rt) =>
          rt.sealApp({
            slug: "swap",
            version: "1.4.0",
            config: {
              slippageBps: 50,
              quickPresets: ["0.1"],
              defaultAmountEth: "0.1",
            },
          }),
        )
        .then((sealed) => {
          send(
            HostMsg.PublishedSwapInstalled({
              manifestDigest: sealed.manifestIntegrity,
              staxUri: sealed.staxUri,
              verifiedFiles: sealed.verifiedFiles,
            }),
          )
          scrollStreamToBottom()
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.IntegrityBlocked({
              uri: "stax://published/swap@1.4.0",
              reason,
            }),
          )
        })
      return
    }

    if (event._tag === "RequestedSaveCustomApp") {
      void getRuntime()
        .then((rt) =>
          rt.sealApp({
            slug: event.slug,
            version: "0.1.0",
            config: {
              slippageBps: event.slippageBps,
              quickPresets: QUICK_PRESETS,
              defaultAmountEth: event.defaultAmountEth,
            },
          }),
        )
        .then((sealed) => {
          const record: SavedCustomApp = {
            slug: sealed.slug,
            version: sealed.version,
            slippageBps: event.slippageBps,
            defaultAmountEth: event.defaultAmountEth,
            manifestDigest: sealed.manifestIntegrity,
            staxUri: sealed.staxUri,
            shareUrl: sealed.shareUrl,
            vfsPath: sealed.vfsPath,
            shared: event.makeShareable,
          }
          saveAppRecordToStorage(record)
          send(
            HostMsg.CustomAppSealed({
              slug: sealed.slug,
              version: sealed.version,
              manifestDigest: sealed.manifestIntegrity,
              staxUri: sealed.staxUri,
              shareUrl: sealed.shareUrl,
              vfsPath: sealed.vfsPath,
              shared: event.makeShareable,
            }),
          )
          scrollStreamToBottom()
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `seal-err-${Date.now()}`,
                role: "system",
                text: `Couldn't seal custom app. ${reason}`,
                tone: "danger",
              },
            }),
          )
          scrollStreamToBottom()
        })
      return
    }

    if (event._tag === "RequestedTestnetFaucet") {
      void getRuntime()
        .then((rt) => rt.mintFaucet())
        .then((res) => {
          send(
            HostMsg.TestnetFaucetApplied({
              nextEthWeiStr: res.nextEthWei.toString(),
              blockNumber: res.blockNumber.toString(),
            }),
          )
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `faucet-err-${Date.now()}`,
                role: "system",
                text: `Couldn't mint test ETH. ${reason}`,
                tone: "danger",
              },
            }),
          )
          scrollStreamToBottom()
        })
      return
    }

    if (event._tag === "RequestedTestnetReset") {
      void getRuntime()
        .then((rt) => rt.resetTestnet())
        .then((res) => {
          send(
            HostMsg.TestnetResetApplied({
              nextEthWeiStr: res.nextEthWei.toString(),
              blockNumber: res.blockNumber.toString(),
            }),
          )
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `reset-err-${Date.now()}`,
                role: "system",
                text: `Couldn't reset local testnet. ${reason}`,
                tone: "danger",
              },
            }),
          )
          scrollStreamToBottom()
        })
      return
    }

    if (event._tag === "RequestedSwapPreview") {
      const wei = parseEthToWei(event.amountEth)
      if (!wei) {
        send(
          HostMsg.AppendChat({
            entry: {
              id: `err-${Date.now()}`,
              role: "system",
              text: "Enter a positive ETH amount to preview.",
              tone: "danger",
            },
          }),
        )
        scrollStreamToBottom()
        return
      }
      const isRealFunds = event.network === "base"
      void getRuntime()
        .then((rt) => rt.previewSwap(wei, event.isTip, { slippageBps: event.slippageBps }))
        .then((preview) => {
          send(
            HostMsg.OpenWalletDrawer({
              simulation: {
                receiptId: preview.receipt.receiptId,
                to: preview.tx.to,
                valueEth: preview.ethDisplay,
                gasUsed: preview.gasUsedDisplay,
                succeeded: preview.receipt.succeeded,
                funds: isRealFunds ? "real" : "practice",
                kind: event.isTip ? "tip" : "swap",
                payLabel: `${preview.ethDisplay} ETH`,
                ...(event.isTip ? {} : { receiveLabel: `${preview.usdcDisplay} USDC` }),
                feeLabel: "less than $0.01",
                provenanceLine: isRealFunds
                  ? `Simulated on this computer against Base as of ${preview.simulatedAtTime}. Real funds mode.`
                  : `Ran on your local testnet against Base as of ${preview.simulatedAtTime}.`,
                envelopeDigest: preview.receipt.envelopeDigest,
                blockHash: preview.receipt.blockHash,
                trace: preview.trace,
                ...(isRealFunds ? { armedAtMs: Date.now() } : {}),
              },
            }),
          )
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `sim-err-${Date.now()}`,
                role: "system",
                text: `Couldn't run this preview. ${reason}`,
                tone: "danger",
              },
            }),
          )
          scrollStreamToBottom()
        })
      return
    }

    if (event._tag === "RequestedResimulateActivePreview") {
      const isRealFunds = event.network === "base"
      void getRuntime()
        .then((rt) =>
          rt.resimulateActivePreview({
            amountEth: event.amountEth,
            slippageBps: event.slippageBps,
            gasLimit: event.gasLimit,
            fromBalanceEth: event.fromBalanceEth,
            blockNumber: event.blockNumber,
            calldata: event.calldata,
          }),
        )
        .then((res) => {
          if (!res) return
          const { preview, isTip } = res
          send(
            HostMsg.OpenWalletDrawer({
              simulation: {
                receiptId: preview.receipt.receiptId,
                to: preview.tx.to,
                valueEth: preview.ethDisplay,
                gasUsed: preview.gasUsedDisplay,
                succeeded: preview.receipt.succeeded,
                funds: isRealFunds ? "real" : "practice",
                kind: isTip ? "tip" : "swap",
                payLabel: `${preview.ethDisplay} ETH`,
                ...(isTip ? {} : { receiveLabel: `${preview.usdcDisplay} USDC` }),
                feeLabel: "less than $0.01",
                provenanceLine: `Resimulated (Run #${preview.trace.runNumber}) on your local fork at ${preview.simulatedAtTime}.`,
                envelopeDigest: preview.receipt.envelopeDigest,
                blockHash: preview.receipt.blockHash,
                trace: preview.trace,
                traceOpen: true,
                traceTab: "storage",
                resimValueDraft: event.amountEth,
                resimGasDraft: event.gasLimit,
                resimBalanceDraft: event.fromBalanceEth,
                resimBlockDraft: event.blockNumber,
                resimCalldataDraft: preview.trace.decodedCall.rawCalldata,
                ...(isRealFunds ? { armedAtMs: Date.now() } : {}),
              },
            }),
          )
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `resim-err-${Date.now()}`,
                role: "system",
                text: `Resimulation failed. ${reason}`,
                tone: "danger",
              },
            }),
          )
        })
      return
    }

    if (event._tag === "RequestedRunSimulator") {
      void getRuntime()
        .then((rt) =>
          rt.simulateCustomTx({
            to: event.to,
            calldata: event.calldata,
            valueEth: event.valueEth,
            gasLimit: event.gasLimit,
            fromBalanceEth: event.fromBalanceEth,
            blockNumber: event.blockNumber,
            signatureHint: event.signatureHint,
            customBytecode: event.customBytecode,
          }),
        )
        .then((trace) => {
          send(HostMsg.SimulatorTraceReceived({ trace }))
          scrollStreamToBottom()
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(HostMsg.SimulatorError({ message: reason }))
        })
      return
    }

    if (event._tag === "RequestedEncodeAbi") {
      void getRuntime()
        .then((rt) => {
          const parsedArgs = event.argsJson.trim() ? JSON.parse(event.argsJson) : []
          if (!Array.isArray(parsedArgs)) throw new Error("ABI params must be a JSON array.")
          const encoded = rt.encodeCalldata(event.signature, parsedArgs)
          send(HostMsg.AbiEncodedResult(encoded))
          const decoded = rt.decodeCalldata(encoded.calldata, { signature: event.signature })
          send(HostMsg.AbiDecodedResult({ decoded }))
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(HostMsg.SimulatorError({ message: `ABI encode failed: ${reason}` }))
        })
      return
    }

    if (event._tag === "RequestedDecodeAbi") {
      void getRuntime()
        .then((rt) => {
          const decoded = rt.decodeCalldata(event.calldata, {
            ...(event.signature.trim() ? { signature: event.signature } : {}),
            ...(event.to.trim() ? { to: event.to } : {}),
            ...(event.bytecode.trim() ? { bytecode: event.bytecode } : {}),
          })
          send(HostMsg.AbiDecodedResult({ decoded }))
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(HostMsg.SimulatorError({ message: `ABI decode failed: ${reason}` }))
        })
      return
    }

    if (event._tag === "RequestedWhatsAbiExtract") {
      void getRuntime()
        .then((rt) => {
          const report = rt.inspectWhatsAbi(event.targetOrBytecode)
          send(HostMsg.WhatsAbiResultReceived({ report }))
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(HostMsg.SimulatorError({ message: `WhatsABI extraction failed: ${reason}` }))
        })
      return
    }

    if (event._tag === "RequestedConnectAgent") {
      if (!bridgeSessionToken) {
        send(
          HostMsg.AppendChat({
            entry: {
              id: `bridge-missing-${Date.now()}`,
              role: "system",
              text: "Start the local Stax host (`bun run dev:host`) to connect a live 2-way agent.",
              tone: "danger",
            },
          }),
        )
        return
      }
      void fetch("/api/agent/connect", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-session": bridgeSessionToken,
        },
        body: JSON.stringify({ client: event.client, mode: event.mode }),
      })
        .then(async (res) => {
          const data = (await res.json().catch(() => ({}))) as {
            ok?: boolean
            error?: string
            agent?: { name: string; mode: "local-cli" | "mcp" }
          }
          if (!res.ok || !data.ok) {
            throw new Error(data.error || `HTTP ${res.status}`)
          }
          if (data.agent) {
            send(
              HostMsg.AgentStatusUpdated({
                connected: true,
                agentName: data.agent.name,
                mode: data.agent.mode,
              }),
            )
            send(
              HostMsg.AppendChat({
                entry: {
                  id: `agent-conn-${Date.now()}`,
                  role: "system",
                  text: `Connected to ${data.agent.name}.`,
                },
              }),
            )
            scrollStreamToBottom()
          }
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `agent-conn-err-${Date.now()}`,
                role: "system",
                text: `Couldn't connect agent: ${reason}`,
                tone: "danger",
              },
            }),
          )
        })
      return
    }

    const agentFailure = (action: string, err: unknown) => {
      send(HostMsg.AppendChat({
        entry: {
          id: `agent-err-${Date.now()}`,
          role: "system",
          text: `Couldn't ${action}: ${err instanceof Error ? err.message : String(err)}`,
          tone: "danger",
        },
      }))
      scrollStreamToBottom()
    }

    if (event._tag === "RequestedDisconnectAgent") {
      if (!bridgeSessionToken) return
      void fetch("/api/agent/disconnect", {
        method: "POST",
        headers: { "x-stax-session": bridgeSessionToken },
      })
        .then(checkAgentResponse)
        .then(() => send(HostMsg.AgentStatusUpdated({ connected: false, agentName: "", mode: "none" })))
        .catch((err) => agentFailure("disconnect agent", err))
      return
    }

    if (event._tag === "RequestedStopAgent") {
      if (!bridgeSessionToken) return
      void fetch("/api/agent/stop", {
        method: "POST",
        headers: { "x-stax-session": bridgeSessionToken },
      })
        .then(checkAgentResponse)
        .then(() => send(HostMsg.AgentTypingUpdated({ typing: false })))
        .catch((err) => agentFailure("stop agent", err))
      return
    }

    if (event._tag === "RequestedSendAgentMessage") {
      if (!bridgeSessionToken) return
      void fetch("/api/agent/message", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-session": bridgeSessionToken,
        },
        body: JSON.stringify({
          text: event.text,
          context: {
            network: "local-testnet",
            savedApps: loadSavedAppsFromStorage().map((a) => a.slug),
          },
        }),
      })
        .then(checkAgentResponse)
        .catch((err) => {
          send(HostMsg.AgentTypingUpdated({ typing: false }))
          agentFailure("send message to agent", err)
        })
      scrollStreamToBottom()
      return
    }

    if (event._tag === "RequestedSignActivePreview") {
      void requestApproval(event.trigger)
        .then((res) => {
          if (!res) return
          const { executed, isTip, preview } = res
          send(
            HostMsg.RecordSwapSettlement({
              receiptId: executed.signed.receiptId,
              txDigest: executed.signed.txDigest,
              envelopeDigest: executed.signed.canonicalEnvelopeDigest,
              gasUsed: preview.gasUsedDisplay,
              ethDisplay: executed.ethDisplay,
              usdcDisplay: executed.usdcDisplay,
              matchedPreview: executed.matchedPreview,
              nextEthWeiStr: executed.nextEthWei.toString(),
              nextUsdcMicroStr: executed.nextPool.userUsdcMicro.toString(),
              nextPoolEthWeiStr: executed.nextPool.ethReserveWei.toString(),
              nextPoolUsdcMicroStr: executed.nextPool.usdcReserveMicro.toString(),
              isTip,
              blockNumber: executed.blockNumber.toString(),
              ...(isTip ? { tipAddedWeiStr: preview.amountInWei.toString() } : {}),
            }),
          )
          scrollStreamToBottom()
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          send(
            HostMsg.AppendChat({
              entry: {
                id: `sign-err-${Date.now()}`,
                role: "system",
                text: reason,
                tone: "danger",
              },
            }),
          )
          scrollStreamToBottom()
        })
    }
  }

  const mounted = await Effect.runPromise(
    Scope.provide(uiScope)(
      BrowserHost.mountEffect(StaxHostComponent, seed, rootElement, { onEmit: handleEvent }),
    ),
  )
  mountedSend = (msg) => mounted.send(msg)

  // Place initial focus in the unified composer at Second 0
  queueMicrotask(focusComposer)

  // Deep-link verification for shared JIT app links (#app=<slug>&slippage=50&amount=0.1&integrity=sha384-...)
  const openFromShareHash = () => {
    if (typeof window === "undefined") return
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""))
    const rawApp = params.get("app")
    if (!rawApp) return
    const slug = sanitizeAppSlug(rawApp)
    const rawIntegrity = params.get("integrity")
    const saved = persistedApps.find((a) => a.slug === slug)
    const parsedSlippage = Number(params.get("slippage"))
    const slippageBps = Number.isFinite(parsedSlippage) && parsedSlippage > 0 ? parsedSlippage : saved?.slippageBps ?? 50
    const defaultAmountEth = params.get("amount") || saved?.defaultAmountEth || "0.1"

    if (rawIntegrity && rawIntegrity.startsWith("sha384-")) {
      void getRuntime()
        .then((rt) =>
          rt.sealApp({
            slug,
            version: "0.1.0",
            config: {
              slippageBps,
              quickPresets: QUICK_PRESETS,
              defaultAmountEth,
            },
            expectedIntegrity: rawIntegrity as IntegrityHash,
          }),
        )
        .then((sealed) => {
          saveAppRecordToStorage({
            slug: sealed.slug,
            version: sealed.version,
            slippageBps,
            defaultAmountEth,
            manifestDigest: sealed.manifestIntegrity,
            staxUri: sealed.staxUri,
            shareUrl: sealed.shareUrl,
            vfsPath: sealed.vfsPath,
            shared: true,
          })
          mounted.send(
            HostMsg.OpenVerifiedSharedApp({
              slug: sealed.slug,
              version: sealed.version,
              slippageBps,
              defaultAmountEth,
              manifestDigest: sealed.manifestIntegrity,
              staxUri: sealed.staxUri,
              shareUrl: sealed.shareUrl,
              vfsPath: sealed.vfsPath,
            }),
          )
        })
        .catch((err) => {
          const reason = typeof err === "object" && err && "message" in err ? String(err.message) : String(err)
          mounted.send(
            HostMsg.IntegrityBlocked({
              uri: `stax://${PRACTICE_ACCOUNT}/${slug}@0.1.0`,
              reason,
            }),
          )
        })
      return
    }

    if (saved) {
      mounted.send(HostMsg.OpenSavedApp({ slug: saved.slug }))
    }
  }

  // Targeted O(1) intent-prefetch and focus/scroll hooks (replaces global MutationObserver)
  const onRootInteract = (event: Event) => {
    warmRuntime()
    const target = event.target as HTMLElement | null
    if (!target) return
    if (event.type === "click") {
      if (target.closest("[data-open-save-sheet], [data-open-share-sheet]")) {
        queueMicrotask(focusComposer)
      } else if (
        target.closest(
          "[data-start-practice], [data-build-custom-swap], [data-install-published-swap], .stax-cmd-option",
        )
      ) {
        scrollStreamToBottom()
      }
    }
  }

  const onRootSubmit = () => {
    warmRuntime()
    scrollStreamToBottom()
  }

  rootElement.addEventListener("pointerenter", onRootInteract, { capture: true, once: true })
  rootElement.addEventListener("pointerdown", onRootInteract, { capture: true, once: true })
  rootElement.addEventListener("click", onRootInteract, { passive: true })
  rootElement.addEventListener("submit", onRootSubmit, { passive: true })

  // Speculative post-load idle prefetch so the local StaxNode runtime is ready before first Preview
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  if (typeof window !== "undefined") {
    if (window.location.hash.includes("app=")) {
      void getRuntime().catch(() => {})
    } else {
      idleTimer = setTimeout(() => {
        void getRuntime().catch(() => {})
      }, 1050)
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const key = event.key
    const lower = key.toLowerCase()
    const mod = event.metaKey || event.ctrlKey
    const target = event.target as HTMLElement | null
    const inEditable =
      target !== null &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)

    if (key === "Enter" && !event.shiftKey) {
      warmRuntime()
    }

    // Handle the modal before any page shortcuts. Enter activates the focused button.
    const networkSheet = rootElement.querySelector<HTMLElement>(".stax-network-sheet")
    if (networkSheet) {
      if (key === "Escape") {
        event.preventDefault()
        mounted.send(HostMsg.DismissOverlay())
      } else if (key === "Tab") {
        const buttons = networkSheet.querySelectorAll<HTMLButtonElement>("button:enabled")
        const first = buttons[0]
        const last = buttons[buttons.length - 1]
        if (!networkSheet.contains(target) || target === (event.shiftKey ? first : last)) {
          event.preventDefault()
          const next = event.shiftKey ? last : first
          next?.focus()
        }
      }
      return
    }

    // Cmd/Ctrl+K focuses the unified composer from anywhere
    if (mod && lower === "k") {
      event.preventDefault()
      focusComposer()
      return
    }

    // Cmd/Ctrl+1 / Cmd/Ctrl+2 switch Browser / Creator conversation
    if (mod && key === "1") {
      event.preventDefault()
      mounted.send(HostMsg.SetMode({ mode: "normal" }))
      return
    }
    if (mod && key === "2") {
      event.preventDefault()
      mounted.send(HostMsg.SetMode({ mode: "creator" }))
      return
    }

    // Cmd/Ctrl+E toggles Expand / Minimize on active live view
    if (mod && lower === "e") {
      event.preventDefault()
      const maxFrame = rootElement.querySelector<HTMLElement>('.stax-frame-shell[data-maximized="true"]')
      if (maxFrame) {
        mounted.send(HostMsg.MinimizeFrame({ trigger: "user" }))
      } else {
        const liveFrame = rootElement.querySelector<HTMLElement>('.stax-frame-shell[data-collapsed="false"]')
        const frameId = liveFrame?.getAttribute("data-frame-id")
        if (frameId) mounted.send(HostMsg.MaximizeFrame({ frameId, trigger: "user" }))
      }
      return
    }

    // Escape stops active agent stream or pops one layer cleanly and restores focus
    if (key === "Escape") {
      event.preventDefault()
      if (rootElement.querySelector("[data-stop-agent]")) {
        mounted.send(HostMsg.RequestStopAgent())
      } else {
        mounted.send(HostMsg.DismissOverlay())
      }
      queueMicrotask(focusComposer)
      return
    }

    // Keyboard handling inside Save / Share composer sheet
    const saveSheet = rootElement.querySelector<HTMLElement>(".stax-save-sheet")
    if (saveSheet) {
      if (key === "Enter" && !event.shiftKey && target?.tagName !== "BUTTON") {
        event.preventDefault()
        const isShare = saveSheet.getAttribute("data-composer-sheet") === "share-app"
        mounted.send(HostMsg.SubmitSaveCustomApp({ makeShareable: isShare }))
        queueMicrotask(focusComposer)
      }
      return
    }

    // Keyboard handling inside the composer-slot Approval Sheet
    const sheet = rootElement.querySelector<HTMLElement>(".stax-wallet-drawer")
    if (sheet) {
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") {
        if (key === "Enter" && !event.shiftKey) {
          event.preventDefault()
          mounted.send(HostMsg.RequestResimulateActivePreview())
        }
        return
      }
      const isRisky =
        sheet.querySelector("[data-risk-warning]") !== null ||
        sheet.querySelector("[data-approval-use-testnet]") !== null ||
        sheet.textContent?.includes("permanent publish")
      if (mod && key === "Enter") {
        event.preventDefault()
        if (resolvedRuntime?.hasActivePreview()) {
          mounted.send(HostMsg.RequestSignActivePreview({ trigger: "user" }))
        } else if (isRisky) {
          mounted.send(HostMsg.ApproveWalletTx({ trigger: "user", nowMs: Date.now(), forceChord: true }))
        } else {
          mounted.send(HostMsg.RequestSignActivePreview({ trigger: "user" }))
        }
        return
      }
      if (key === "Enter" && !event.shiftKey && (isRisky || !isNativeEnterTarget(target, sheet))) {
        event.preventDefault()
        if (isRisky) {
          mounted.send(HostMsg.CancelWalletTx())
        } else {
          mounted.send(HostMsg.RequestSignActivePreview({ trigger: "user" }))
        }
        queueMicrotask(focusComposer)
        return
      }
      return
    }

    // Arrow navigation inside inline `/` command menu
    const cmdMenu = rootElement.querySelector(".stax-cmd-menu")
    if (cmdMenu) {
      if (key === "ArrowDown") {
        event.preventDefault()
        mounted.send(HostMsg.MoveCommandIndex({ delta: 1 }))
        return
      }
      if (key === "ArrowUp") {
        event.preventDefault()
        mounted.send(HostMsg.MoveCommandIndex({ delta: -1 }))
        return
      }
    }

    // Simulator Studio keyboard layer: Cmd+Enter anywhere (incl. inputs), bare keys when !inEditable
    const simStudio = rootElement.querySelector<HTMLElement>(".stax-sim-studio")
    if (simStudio) {
      if (mod && key === "Enter") {
        event.preventDefault()
        mounted.send(HostMsg.RequestRunSimulator())
        return
      }
      if (!inEditable && !mod && !event.altKey) {
        const tabKeys: Record<string, "trace" | "tokens" | "storage" | "calldata" | "logs" | "whatsabi"> = {
          "1": "trace",
          "2": "tokens",
          "3": "storage",
          "4": "calldata",
          "5": "logs",
          "6": "whatsabi",
        }
        const hitTab = tabKeys[key]
        if (hitTab) {
          event.preventDefault()
          mounted.send(HostMsg.SelectSimulatorTab({ tab: hitTab }))
          return
        }
        if (lower === "j" || key === "ArrowDown") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "step", arg: "1" }))
          return
        }
        if (lower === "k" || key === "ArrowUp") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "step", arg: "-1" }))
          return
        }
        if ((key === "Enter" && !isNativeEnterTarget(target)) || lower === "l") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "expand" }))
          return
        }
        if (lower === "h") {
          if (simStudio.querySelector("[data-frame-detail]")) {
            event.preventDefault()
            mounted.send(HostMsg.SimUi({ op: "expand" }))
            return
          }
        }
        if (lower === "e") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "error" }))
          return
        }
        if (lower === "r") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "raw" }))
          return
        }
        if (lower === "d") {
          event.preventDefault()
          mounted.send(HostMsg.SimUi({ op: "ghosts" }))
          return
        }
        if (lower === "f" && simStudio.querySelector("[data-apply-revert-fix]")) {
          event.preventDefault()
          mounted.send(HostMsg.ApplyRevertFix())
          return
        }
      }
    }

    // Slash outside an input focuses composer and opens command menu
    if (key === "/" && !inEditable) {
      event.preventDefault()
      mounted.send(HostMsg.UpdateComposerDraft({ value: "/" }))
      queueMicrotask(focusComposer)
    }
  }

  if (typeof window !== "undefined") {
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("hashchange", openFromShareHash)
  }

  const connectLiveAgentBridge = async () => {
    if (typeof fetch !== "function" || typeof EventSource === "undefined") return
    try {
      const res = await fetch("/api/agent/status", { cache: "no-store" })
      if (!res.ok) return
      const status = (await res.json()) as {
        bridgeAvailable?: boolean
        sessionToken?: string
        detectedClis?: ReadonlyArray<string>
        mcpEndpoint?: string
        connected?: boolean
        agent?: { name: string; mode: "local-cli" | "mcp" } | null
      }
      if (!status.bridgeAvailable || !status.sessionToken) return
      bridgeSessionToken = status.sessionToken
      mounted.send(
        HostMsg.BridgeDetected({
          available: true,
          detectedClis: [...(status.detectedClis ?? [])],
          ...(status.mcpEndpoint ? { mcpEndpoint: status.mcpEndpoint } : {}),
        }),
      )
      if (status.connected && status.agent) {
        mounted.send(
          HostMsg.AgentStatusUpdated({
            connected: true,
            agentName: status.agent.name,
            mode: status.agent.mode,
          }),
        )
      }

      const es = new EventSource("/api/agent/events")
      agentEventSource = es

      es.addEventListener("status", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            connected: boolean
            agent: { name: string; mode: "local-cli" | "mcp" } | null
          }
          mounted.send(
            HostMsg.AgentStatusUpdated({
              connected: data.connected,
              agentName: data.agent?.name ?? "",
              mode: data.agent?.mode ?? "none",
            }),
          )
        } catch {}
      })

      es.addEventListener("typing", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as { typing: boolean; agentName?: string }
          mounted.send(
            HostMsg.AgentTypingUpdated({
              typing: data.typing,
              ...(data.agentName ? { agentName: data.agentName } : {}),
            }),
          )
          if (data.typing) scrollStreamToBottom()
        } catch {}
      })

      es.addEventListener("delta", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            messageId: string
            delta: string
            agentName: string
          }
          mounted.send(
            HostMsg.AgentStreamDelta({
              messageId: data.messageId,
              delta: data.delta,
              agentName: data.agentName,
            }),
          )
          scrollStreamToBottom()
        } catch {}
      })

      es.addEventListener("message", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            message?: {
              id: string
              role: "user" | "agent" | "system"
              text: string
              agentName?: string
              action?: { kind: string; amountEth?: string; slippageBps?: number; to?: string; calldata?: string; valueEth?: string }
            }
          }
          const m = data.message
          if (!m) return
          if (m.role === "agent") {
            mounted.send(
              HostMsg.AgentMessageReceived({
                id: m.id,
                text: m.text,
                agentName: m.agentName ?? "Agent",
              }),
            )
            if (m.action?.kind === "open_swap") {
              if (m.action.amountEth) {
                mounted.send(HostMsg.UpdateSwapInput({ amountEth: m.action.amountEth }))
              }
              if (typeof m.action.slippageBps === "number") {
                mounted.send(HostMsg.SetCustomSlippageBps({ bps: m.action.slippageBps }))
              }
              mounted.send(HostMsg.BuildCustomSwapJit())
            } else if (m.action?.kind === "open_simulator") {
              mounted.send(HostMsg.OpenSimulatorWorkbench({}))
            } else if (m.action?.kind === "open_testnet") {
              mounted.send(HostMsg.OpenNetworkSheet())
            }
            scrollStreamToBottom()
          } else if (m.role === "system") {
            mounted.send(
              HostMsg.AppendChat({
                entry: { id: m.id, role: "system", text: m.text },
              }),
            )
            scrollStreamToBottom()
          }
        } catch {}
      })
    } catch {
      // bridge unavailable (static deployment)
    }
  }

  // Verify sealed host release FIRST, then connect live 2-way agent bridge (if present) and verify any share link
  void verifyHostBundleRelease((msg) => mounted.send(msg), seed.addressBar).then(({ ok, bridgeHeader }) => {
    if (ok) {
      openFromShareHash()
      if (bridgeHeader) {
        void connectLiveAgentBridge()
      }
    }
  })

  return () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
    clearTimeout(simCopyTimer)
    agentEventSource?.close()
    agentEventSource = null
    rootElement.removeEventListener("pointerenter", onRootInteract, { capture: true })
    rootElement.removeEventListener("pointerdown", onRootInteract, { capture: true })
    rootElement.removeEventListener("click", onRootInteract)
    rootElement.removeEventListener("submit", onRootSubmit)
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("hashchange", openFromShareHash)
    }
    if (resolvedRuntime) {
      void resolvedRuntime.dispose()
    }
    void Effect.runPromise(Scope.close(uiScope, undefined as never)).catch(() => {})
  }
}

if (typeof document !== "undefined") {
  void mountWebHost(document.getElementById("stax-root"))
}
