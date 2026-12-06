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
import { StaxHostComponent } from "./view.ts"

const SAVED_APPS_STORAGE_KEY = "stax.savedApps.v1"
const QUICK_PRESETS = ["0.05", "0.1", "0.25"] as const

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
): Promise<boolean> {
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
      return false
    }
    return true
  }

  try {
    const manifestRes = await fetch("/stax.json", { cache: "no-store" })
    if (!manifestRes.ok) {
      if (isSealedBuild) {
        send(
          HostMsg.IntegrityBlocked({
            uri,
            reason: `/stax.json returned HTTP ${manifestRes.status}`,
          }),
        )
        return false
      }
      return true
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
        return false
      }
      return true
    }
    const htmlRes = await fetch("/index.html", { cache: "no-store" })
    if (!htmlRes.ok) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: `/index.html returned HTTP ${htmlRes.status}`,
        }),
      )
      return false
    }
    const actualHtmlDigest = await computeSha384Sri(await htmlRes.arrayBuffer())
    if (actualHtmlDigest !== expectedHtmlDigest) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: `Expected ${expectedHtmlDigest}, received ${actualHtmlDigest}`,
        }),
      )
      return false
    }
    send(HostMsg.IntegrityVerified({ uri, digest: actualHtmlDigest }))
    return true
  } catch (err) {
    if (isSealedBuild) {
      send(
        HostMsg.IntegrityBlocked({
          uri,
          reason: err instanceof Error ? err.message : String(err),
        }),
      )
      return false
    }
    return true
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

  const prefetchRuntimeChunk = (): Promise<typeof import("./runtime.ts")> => {
    if (!runtimeModulePromise) {
      runtimeModulePromise = import("./runtime.ts")
    }
    return runtimeModulePromise
  }

  const getRuntime = (): Promise<LazyHostRuntime> => {
    if (!runtimePromise) {
      runtimePromise = prefetchRuntimeChunk().then(async (mod) => {
        const rt = await mod.createLazyHostRuntime(origin)
        resolvedRuntime = rt
        return rt
      })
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

  const handleEvent = (event: HostEventMessage) => {
    const send = mountedSend
    if (!send) return

    if (event._tag === "RequestedHostReverify") {
      void verifyHostBundleRelease(send, seed.addressBar)
      return
    }

    if (event._tag === "RequestedCopyText") {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(event.text).catch(() => {})
      }
      if (event.kind === "share") {
        send(HostMsg.MarkShareCopied())
      }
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
        .then((rt) => rt.previewSwap(wei, event.isTip))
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

    if (event._tag === "RequestedSignActivePreview") {
      void getRuntime()
        .then((rt) => rt.signActivePreview(event.trigger))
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

    // Escape pops one layer cleanly and restores focus
    if (key === "Escape") {
      event.preventDefault()
      mounted.send(HostMsg.DismissOverlay())
      queueMicrotask(focusComposer)
      return
    }

    // Keyboard handling inside Network / Local testnet sheet
    const networkSheet = rootElement.querySelector<HTMLElement>(".stax-network-sheet")
    if (networkSheet) {
      if (key === "Enter" && !event.shiftKey && target?.tagName !== "BUTTON") {
        event.preventDefault()
        if (networkSheet.querySelector("[data-switch-to-testnet]")) {
          mounted.send(HostMsg.SetNetwork({ network: "local-testnet" }))
        } else {
          mounted.send(HostMsg.DismissOverlay())
        }
        queueMicrotask(focusComposer)
      }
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
      if (key === "Enter" && !event.shiftKey) {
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

  // Verify sealed host release FIRST, then verify any `#app=...&integrity=...` share link in sequence
  void verifyHostBundleRelease((msg) => mounted.send(msg), seed.addressBar).then((hostOk) => {
    if (hostOk) openFromShareHash()
  })

  return () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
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
