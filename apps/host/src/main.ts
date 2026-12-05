import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer, Scope } from "effect"
import type { IntegrityHash } from "@stax/core"
import { sealAndVerifyAppBundle, sanitizeAppSlug } from "./jit.ts"
import { HostPlatform, makeWebHostLayers } from "./layers.ts"
import {
  HostMsg,
  initialHostModel,
  type HostEventMessage,
  type HostMessage,
  type HostModel,
  type SavedCustomApp,
} from "./model.ts"
import {
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  executePracticeSwap,
  mintLocalTestnetEth,
  parseEthToWei,
  resetLocalTestnet,
  runPracticeSwapPreview,
  type PracticePoolState,
  type RealSwapPreview,
} from "./practice.ts"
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

  // Build ONCE inside a session Scope so StaxNode, WalletService, VfsService, and ExplorerService
  // persist real mutable state across swaps, faucet mints, resets, and sealed JIT apps!
  const scope = Scope.makeUnsafe()
  const hostServices = await Effect.runPromise(
    Layer.buildWithScope(makeWebHostLayers(PRACTICE_ACCOUNT, origin), scope),
  )
  const runHost = <A, E>(eff: Effect.Effect<A, E, import("./layers.ts").HostServices>) =>
    Effect.runPromise(eff.pipe(Effect.provide(hostServices)))

  const platform = await runHost(HostPlatform)

  const persistedApps = loadSavedAppsFromStorage()
  const seed: HostModel = {
    ...detectPreferredTheme(initialHostModel(platform.origin)),
    savedApps: persistedApps,
  }
  rootElement.replaceChildren()

  let pool: PracticePoolState = INITIAL_PRACTICE_POOL
  let activePreview: { readonly preview: RealSwapPreview; readonly isTip: boolean } | null = null
  let mountedSend: ((msg: HostMessage) => void) | null = null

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
      void runHost(
        sealAndVerifyAppBundle({
          slug: "swap",
          version: "1.4.0",
          origin: platform.origin,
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
      void runHost(
        sealAndVerifyAppBundle({
          slug: event.slug,
          version: "0.1.0",
          origin: platform.origin,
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
        })
      return
    }

    if (event._tag === "RequestedTestnetFaucet") {
      void runHost(mintLocalTestnetEth())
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
        })
      return
    }

    if (event._tag === "RequestedTestnetReset") {
      void runHost(resetLocalTestnet())
        .then((res) => {
          pool = INITIAL_PRACTICE_POOL
          activePreview = null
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
        return
      }
      const target = event.isTip ? PRACTICE_TIP_CONTRACT : PRACTICE_SWAP_CONTRACT
      const isRealFunds = event.network === "base"
      void runHost(runPracticeSwapPreview(wei, pool, target))
        .then((preview) => {
          activePreview = { preview, isTip: event.isTip }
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
        })
      return
    }

    if (event._tag === "RequestedSignActivePreview") {
      const current = activePreview
      if (!current) return
      void runHost(executePracticeSwap(current.preview, pool, event.trigger))
        .then((executed) => {
          pool = executed.nextPool
          activePreview = null
          send(
            HostMsg.RecordSwapSettlement({
              receiptId: executed.signed.receiptId,
              txDigest: executed.signed.txDigest,
              envelopeDigest: executed.signed.canonicalEnvelopeDigest,
              gasUsed: current.preview.gasUsedDisplay,
              ethDisplay: executed.ethDisplay,
              usdcDisplay: executed.usdcDisplay,
              matchedPreview: executed.matchedPreview,
              nextEthWeiStr: executed.nextEthWei.toString(),
              nextUsdcMicroStr: executed.nextPool.userUsdcMicro.toString(),
              nextPoolEthWeiStr: executed.nextPool.ethReserveWei.toString(),
              nextPoolUsdcMicroStr: executed.nextPool.usdcReserveMicro.toString(),
              isTip: current.isTip,
              blockNumber: executed.blockNumber.toString(),
              ...(current.isTip ? { tipAddedWeiStr: current.preview.amountInWei.toString() } : {}),
            }),
          )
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
        })
    }
  }

  const mounted = await Effect.runPromise(
    Scope.provide(scope)(
      BrowserHost.mountEffect(StaxHostComponent, seed, rootElement, { onEmit: handleEvent }),
    ),
  )
  mountedSend = (msg) => mounted.send(msg)

  const focusComposer = () => {
    const nameInput = rootElement.querySelector<HTMLInputElement>("[data-save-app-name]")
    if (nameInput) {
      nameInput.focus()
      return
    }
    const input = rootElement.querySelector<HTMLInputElement>('input[name="composer"]')
    input?.focus()
  }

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
      void runHost(
        sealAndVerifyAppBundle({
          slug,
          version: "0.1.0",
          origin: platform.origin,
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

  const onKeyDown = (event: KeyboardEvent) => {
    const key = event.key
    const lower = key.toLowerCase()
    const mod = event.metaKey || event.ctrlKey
    const target = event.target as HTMLElement | null
    const inEditable =
      target !== null &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)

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
        if (activePreview) {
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

  let lastFocusedSheet: Element | null = null
  let lastTurnCount = 0
  const sheetObserver =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          const nameInput = rootElement.querySelector<HTMLInputElement>("[data-save-app-name]")
          if (nameInput && nameInput !== lastFocusedSheet) {
            lastFocusedSheet = nameInput
            nameInput.focus()
            nameInput.select()
          } else if (!nameInput) {
            lastFocusedSheet = null
          }
          const turns = rootElement.querySelectorAll(".stax-turn").length
          if (turns > lastTurnCount) {
            lastTurnCount = turns
            if (typeof window !== "undefined") {
              requestAnimationFrame(() => {
                window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" })
              })
            }
          } else {
            lastTurnCount = turns
          }
        })
      : null
  sheetObserver?.observe(rootElement, { childList: true, subtree: true })

  // Verify sealed host release FIRST, then verify any `#app=...&integrity=...` share link in sequence
  void verifyHostBundleRelease((msg) => mounted.send(msg), seed.addressBar).then((hostOk) => {
    if (hostOk) openFromShareHash()
  })

  return () => {
    sheetObserver?.disconnect()
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("hashchange", openFromShareHash)
    }
    void Effect.runPromise(Scope.close(scope, undefined as never)).catch(() => {})
  }
}

if (typeof document !== "undefined") {
  void mountWebHost(document.getElementById("stax-root"))
}
