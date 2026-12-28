import {
  APP_STORY,
  CONTACT_SHEET,
  MCP_CLIENTS,
  SPECIMENS,
  SPEC_LEDGER,
  TAMPER_LAB_CLEAN,
  type ContactFigure,
} from "./data.ts"

const encoder = new TextEncoder()

function getLiveAppUrl(): string {
  if (typeof window === "undefined") return "/app/"
  if (window.location.hostname === "127.0.0.1" && window.location.port === "4178") {
    return "http://127.0.0.1:4177/"
  }
  if (window.location.hostname === "localhost" && window.location.port === "4178") {
    return "http://localhost:4177/"
  }
  return "/app/"
}

function getAuditUrl(): string {
  const appUrl = getLiveAppUrl()
  return appUrl.endsWith("/") ? `${appUrl}audit/report.html` : `${appUrl}/audit/report.html`
}

async function sha384Sri(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-384", encoder.encode(text))
  const bytes = new Uint8Array(digest)
  let bin = ""
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!)
  }
  return `sha384-${btoa(bin)}`
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function toAvif(pngPath: string): string {
  return pngPath.replace(/\.png$/i, ".avif")
}

function toWebp(pngPath: string): string {
  return pngPath.replace(/\.png$/i, ".webp")
}

interface PictureOpts {
  readonly className?: string
  readonly picAttr?: string
  readonly imgAttr?: string
  readonly width?: number
  readonly height?: number
  readonly eager?: boolean
  readonly highPriority?: boolean
  readonly crossorigin?: boolean
}

function renderPicture(pngPath: string, alt: string, opts: PictureOpts = {}): string {
  const w = opts.width ?? 1680
  const h = opts.height ?? 1080
  const loading = opts.eager ? "eager" : "lazy"
  const decoding = opts.highPriority ? "sync" : "async"
  const fp = opts.highPriority ? ' fetchpriority="high"' : ""
  const cors = opts.crossorigin ? ' crossorigin="anonymous"' : ""
  const cls = opts.className ? ` class="${opts.className}"` : ""
  const picAttr = opts.picAttr ? ` ${opts.picAttr}` : ""
  const imgAttr = opts.imgAttr ? ` ${opts.imgAttr}` : ""
  return `<picture${picAttr}><source type="image/avif" srcset="${toAvif(pngPath)}" /><source type="image/webp" srcset="${toWebp(pngPath)}" /><img${cls}${imgAttr} src="${pngPath}" alt="${escapeHtml(alt)}" width="${w}" height="${h}" loading="${loading}" decoding="${decoding}"${fp}${cors} /></picture>`
}

function swapPicture(picture: HTMLElement, nextPngPath: string, nextAlt?: string): void {
  const avifSource = picture.querySelector<HTMLSourceElement>('source[type="image/avif"]')
  const webpSource = picture.querySelector<HTMLSourceElement>('source[type="image/webp"]')
  const img = picture.querySelector<HTMLImageElement>("img")
  if (avifSource) avifSource.srcset = toAvif(nextPngPath)
  if (webpSource) webpSource.srcset = toWebp(nextPngPath)
  if (img) {
    img.src = nextPngPath
    if (nextAlt !== undefined) img.alt = nextAlt
  }
}

const prefetchedUrls = new Set<string>()
function prefetchImage(pngPath: string): void {
  const url = toAvif(pngPath)
  if (prefetchedUrls.has(url) || typeof Image === "undefined") return
  prefetchedUrls.add(url)
  const img = new Image()
  img.decoding = "async"
  img.src = url
}

function prefetchDocumentOrAsset(href: string, asType: "document" | "fetch"): void {
  if (prefetchedUrls.has(href) || typeof document === "undefined") return
  prefetchedUrls.add(href)
  const link = document.createElement("link")
  link.rel = "prefetch"
  link.as = asType
  link.href = href
  document.head.appendChild(link)
}

function buildTamperPayload(state: {
  readonly slippageMutated: boolean
  readonly routerMutated: boolean
  readonly scriptMutated: boolean
}): string {
  const router = state.routerMutated
    ? "0xdead00000000000000000000000000000000e481"
    : TAMPER_LAB_CLEAN.router
  const slippage = state.slippageMutated ? 10 : TAMPER_LAB_CLEAN.slippageBps
  const entry = state.scriptMutated ? "/assets/index-TAMPERED.js" : TAMPER_LAB_CLEAN.entryScript
  return JSON.stringify(
    {
      schemaVersion: 1,
      appName: TAMPER_LAB_CLEAN.appName,
      appVersion: TAMPER_LAB_CLEAN.appVersion,
      entryScript: entry,
      router,
      maxSlippageBps: slippage,
    },
    null,
    2,
  )
}

export async function mountMarketingSite(rootElement: HTMLElement | null): Promise<void> {
  if (!rootElement) return
  const root = rootElement
  const appUrl = getLiveAppUrl()
  const auditUrl = getAuditUrl()
  const repoUrl = "https://github.com/evmts/stax"

  const initialTheme: "paper-light" | "paper-dark" =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.hash.replace(/^#/, "")).get("theme") === "dark"
      ? "paper-dark"
      : "paper-light"

  let theme: "paper-light" | "paper-dark" = initialTheme
  let activeSpecimenIdx = 0
  let activeStoryIdx = 0
  let activeMcpIdx = 0
  let copyAttempt = 0
  let darkroomMode: "still" | "video" = "still"
  let tamperPreviewTab: "integrity" | "risk" = "integrity"
  let contactFilter: "all" | ContactFigure["category"] = "all"
  let lightboxIdx = -1
  let lightboxZoom: "1x" | "2x" = "1x"
  let theaterLoaded = false

  const tamperState = {
    slippageMutated: false,
    routerMutated: false,
    scriptMutated: false,
  }

  const cleanPayload = buildTamperPayload({
    slippageMutated: false,
    routerMutated: false,
    scriptMutated: false,
  })
  // Start WebCrypto SHA-384 concurrently without delaying synchronous first paint of the Hero
  const expectedDigestPromise = sha384Sri(cleanPayload)
  let expectedCleanDigest = "sha384-computing..."

  document.documentElement.setAttribute("data-theme", theme)

  const initialHeroPng = theme === "paper-dark" ? "/media/shot-second0-night.png" : "/media/shot-second0-paper.png"

  root.innerHTML = `
    <div class="folio-page" data-theme="${theme}">
      <!-- Top Instrument Rail -->
      <header class="folio-nav">
        <div class="folio-nav-inner">
          <a class="folio-brand" href="#top" aria-label="Stax home">
            <span class="folio-brand-mark" aria-hidden="true"><span></span><span></span><span></span></span>
            <span>stax</span>
          </a>
          <nav class="folio-nav-links" aria-label="Primary sections">
            <a class="folio-nav-link" href="#theater">Live captures</a>
            <a class="folio-nav-link" href="#how-apps-work">How apps work</a>
            <a class="folio-nav-link" href="#tamper-lab">Tamper lab</a>
            <a class="folio-nav-link" href="#testnet-specs">Local testnet</a>
            <a class="folio-nav-link" href="#contact-sheet">Contact sheet</a>
          </nav>
          <div class="folio-spacer"></div>
          <div class="folio-nav-actions">
            <div class="folio-segmented" role="group" aria-label="Theme light-table switch">
              <button type="button" class="folio-seg-btn" data-theme-pick="paper-light" aria-pressed="${theme === "paper-light"}">Paper</button>
              <button type="button" class="folio-seg-btn" data-theme-pick="paper-dark" aria-pressed="${theme === "paper-dark"}">Night</button>
            </div>
            <a class="folio-btn-primary sm" href="${appUrl}" data-launch-app="nav">
              <span>Launch Stax</span>
              <span class="folio-kbd">\u21b5</span>
            </a>
          </div>
        </div>
      </header>

      <main id="top">
        <!-- PLATE 01 · Hero Spread (5:7 Asymmetrical Broadsheet + Mobile Bezel) -->
        <section class="hero-section">
          <div class="folio-container">
            <div class="hero-grid">
              <div class="hero-copy">
                <div class="folio-eyebrow">
                  <span class="folio-dot"></span>
                  <span>PLATE 01 · LOCAL-FIRST ETHEREUM WALLET AND BROWSER</span>
                </div>
                <h1 class="hero-h1">The only wallet you need.</h1>
                <p class="hero-lead">
                  Ethereum apps that run on your computer. Try anything safely on a built-in local testnet, build custom apps just in time, and check every byte against an on-chain SHA-384 hash before it executes.
                </p>
                <div class="hero-ctas">
                  <a class="folio-btn-primary" href="${appUrl}" data-launch-app="hero">
                    <span>Try Stax live</span>
                    <span class="folio-kbd">\u21b5</span>
                  </a>
                  <a class="folio-btn-secondary" href="#theater">
                    <span>Watch 6 live captures</span>
                  </a>
                </div>
                <div class="hero-sublinks">
                  <a href="${repoUrl}" target="_blank" rel="noreferrer">GitHub (MIT)</a>
                  <a href="${auditUrl}">97/100 Audit Report</a>
                  <a href="#creator-mcp">Connect an agent</a>
                </div>
                <div class="hero-specs-strip">
                  <div class="hero-spec-item">
                    <span class="hero-spec-val">Built-in local testnet</span>
                    <span class="hero-spec-lbl">Try apps with +1 test ETH and fork reset</span>
                  </div>
                  <div class="hero-spec-item">
                    <span class="hero-spec-val">SHA-384 hard-fail SRI</span>
                    <span class="hero-spec-lbl">1 tampered byte blocks execution cleanly</span>
                  </div>
                  <div class="hero-spec-item">
                    <span class="hero-spec-val">JIT custom apps</span>
                    <span class="hero-spec-lbl">Generate, inspect source, name, seal, share</span>
                  </div>
                  <div class="hero-spec-item">
                    <span class="hero-spec-val">115 Lean 4 theorems</span>
                    <span class="hero-spec-lbl">0 sorrys, 3,094 differential oracle vectors</span>
                  </div>
                </div>
              </div>

              <div class="hero-stage">
                <div class="folio-plate" data-hero-plate>
                  <div class="folio-plate-bar">
                    <span class="folio-plate-bar-left">
                      <span class="folio-dot"></span>
                      <span data-hero-plate-meta>LIVE HOST · 2240×1440 @2X · ${theme === "paper-dark" ? "OBSIDIAN NIGHT" : "PAPER"}</span>
                    </span>
                    <span>CLICK TO INSPECT</span>
                  </div>
                  <button type="button" class="folio-plate-img-btn" data-open-lightbox-src="${initialHeroPng}" aria-label="Inspect full-resolution Stax opening screen">
                    ${renderPicture(initialHeroPng, "Stax local-first Ethereum wallet browser opening screen", {
                      className: "folio-plate-img",
                      picAttr: "data-hero-main-pic",
                      imgAttr: "data-hero-main-img",
                      width: 1680,
                      height: 1080,
                      eager: true,
                      highPriority: true,
                    })}
                  </button>
                </div>

                <div class="hero-mobile-inset">
                  <span class="hero-mobile-tag">390PX @2X</span>
                  <button type="button" class="folio-plate-img-btn" data-open-lightbox-src="/media/shot-mobile-390.png" aria-label="Inspect mobile Stax swap capture">
                    ${renderPicture("/media/shot-mobile-390.png", "Stax custom JIT swap running cleanly at 390px mobile width", {
                      width: 780,
                      height: 1688,
                      eager: true,
                    })}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 02 · Interactive Specimen Theater (5 Hardware-Decoded Live Captures) -->
        <section class="folio-section" id="theater">
          <div class="folio-container">
            <div class="theater-head folio-reveal">
              <div>
                <div class="folio-eyebrow">
                  <span>PLATE 02 · INTERACTIVE SPECIMEN THEATER</span>
                </div>
                <h2 class="folio-h2">Watch the real app run.</h2>
                <p class="folio-sub">
                  Six unedited live captures recorded straight from the running Stax build in Chromium. Press keys 1 through 6 or pick a reel to inspect each workflow.
                </p>
              </div>
              <button type="button" class="folio-btn-secondary sm" data-restart-gif>
                <span>Restart loop</span>
                <span class="folio-kbd">R</span>
              </button>
            </div>

            <div class="theater-grid folio-reveal">
              <div class="theater-rail" role="tablist" aria-label="Product demo reels">
                ${SPECIMENS.map(
                  (s, i) => `
                  <button
                    type="button"
                    class="cassette-btn"
                    role="tab"
                    data-specimen-idx="${i}"
                    data-sealed="${s.sealed}"
                    aria-selected="${i === 0}"
                  >
                    <div class="cassette-top">
                      <span>REEL ${s.index} · ${escapeHtml(s.durationLabel)}</span>
                      <span class="folio-kbd">${s.key}</span>
                    </div>
                    <div class="cassette-title">${escapeHtml(s.title)}</div>
                    <div class="cassette-sub">${escapeHtml(s.subtitle)}</div>
                  </button>
                `,
                ).join("")}
              </div>

              <div class="theater-stage">
                <div class="folio-plate" data-theater-plate data-sealed="${SPECIMENS[0]!.sealed}">
                  <div class="folio-plate-bar">
                    <span class="folio-plate-bar-left">
                      <span class="folio-dot" data-theater-dot></span>
                      <span data-theater-meta>${escapeHtml(SPECIMENS[0]!.meta)}</span>
                    </span>
                    <span data-theater-duration>${escapeHtml(SPECIMENS[0]!.durationLabel)}</span>
                  </div>
                  <div class="theater-gif-wrap">
                    ${renderPicture(SPECIMENS[0]!.poster, SPECIMENS[0]!.title, {
                      className: "theater-poster-bg",
                      picAttr: "data-theater-poster-pic",
                      width: 1680,
                      height: 1080,
                    })}
                    <video
                      class="folio-plate-video"
                      data-theater-video
                      loop
                      muted
                      playsinline
                      preload="none"
                      width="920"
                      height="590"
                      aria-label="${escapeHtml(SPECIMENS[0]!.title)}"
                    >
                      <source data-theater-webm data-src="${SPECIMENS[0]!.webm}" type="video/webm" />
                      <source data-theater-mp4 data-src="${SPECIMENS[0]!.mp4}" type="video/mp4" />
                    </video>
                  </div>
                </div>

                <div class="theater-beats" data-theater-beats>
                  ${SPECIMENS[0]!.beats.map(
                    (beat, bi) => `
                    <div class="theater-beat">
                      <span class="theater-beat-idx">BEAT 0${bi + 1}</span>
                      <p class="theater-beat-text">${escapeHtml(beat)}</p>
                    </div>
                  `,
                  ).join("")}
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 03 · How Stax Applications Work (5:7 Sticky Book Spread) -->
        <section class="folio-section" id="how-apps-work">
          <div class="folio-container">
            <div class="folio-reveal">
              <div class="folio-eyebrow">
                <span>PLATE 03 · APPLICATION ARCHITECTURE</span>
              </div>
              <h2 class="folio-h2">How a Stax app goes from prompt to sealed file.</h2>
              <p class="folio-sub">
                No mystery web frontends talking to centralized RPC servers. Every Stax app is a local-first Effect module with inspectable source, local fork previews, and deterministic SHA-384 sealing.
              </p>
            </div>

            <div class="story-grid folio-reveal">
              <div class="story-steps">
                ${APP_STORY.map(
                  (step, idx) => `
                  <button
                    type="button"
                    class="story-step"
                    data-story-idx="${idx}"
                    data-sealed="${step.sealed}"
                    data-active="${idx === 0}"
                  >
                    <span class="story-step-num">CHAPTER ${step.index}</span>
                    <h3 class="story-step-title">${escapeHtml(step.title)}</h3>
                    <p class="story-step-body">${escapeHtml(step.body)}</p>
                  </button>
                `,
                ).join("")}
              </div>

              <div class="story-sticky">
                <div class="story-optical-stack">
                  <div class="folio-plate" data-story-plate data-sealed="${APP_STORY[0]!.sealed}">
                    <div class="folio-plate-bar">
                      <span class="folio-plate-bar-left">
                        <span class="folio-dot ${APP_STORY[0]!.sealed ? "gold" : ""}" data-story-dot></span>
                        <span data-story-bar-label>CHAPTER 01 · REAL 2X CAPTURE</span>
                      </span>
                      <span>CLICK TO ZOOM</span>
                    </div>
                    <button type="button" class="folio-plate-img-btn" data-story-zoom-btn data-open-lightbox-src="${APP_STORY[0]!.primaryShot}" aria-label="Zoom chapter primary capture">
                      ${renderPicture(APP_STORY[0]!.primaryShot, APP_STORY[0]!.title, {
                        className: "folio-plate-img",
                        picAttr: "data-story-primary-pic",
                        imgAttr: "data-story-primary-img",
                      })}
                    </button>
                  </div>

                  <div class="story-inset-plate">
                    <div class="folio-plate-bar">
                      <span data-story-inset-label>${escapeHtml(APP_STORY[0]!.secondaryLabel)}</span>
                    </div>
                    <button type="button" class="folio-plate-img-btn" data-story-inset-zoom data-open-lightbox-src="${APP_STORY[0]!.secondaryShot}" aria-label="Zoom chapter detail capture">
                      ${renderPicture(APP_STORY[0]!.secondaryShot, APP_STORY[0]!.secondaryLabel, {
                        className: "folio-plate-img",
                        picAttr: "data-story-secondary-pic",
                        imgAttr: "data-story-secondary-img",
                      })}
                    </button>
                  </div>
                </div>
                <p class="story-caption" data-story-caption>${escapeHtml(APP_STORY[0]!.caption)}</p>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 04 · Live 1-Byte SHA-384 Tamper Lab (Real WebCrypto) -->
        <section class="folio-section" id="tamper-lab">
          <div class="folio-container">
            <div class="folio-reveal">
              <div class="folio-eyebrow">
                <span>PLATE 04 · LIVE CRYPTOGRAPHIC INTEGRITY BENCH</span>
              </div>
              <h2 class="folio-h2">Flip one byte. Watch Stax refuse to run.</h2>
              <p class="folio-sub">
                Click any highlighted token in the sealed manifest below. Your browser recomputes a real WebCrypto SHA-384 digest immediately. Any mismatch extinguishes the gilded Proof Line and halts launch with zero bypass.
              </p>
            </div>

            <div class="tamper-grid folio-reveal">
              <div class="tamper-bench">
                <div class="folio-plate-bar">
                  <span class="folio-plate-bar-left">
                    <span>stax.json · wills-swap@0.1.0</span>
                  </span>
                  <span>CLICK ANY DASHED TOKEN TO TAMPER</span>
                </div>
                <pre class="tamper-code" data-tamper-code></pre>
                <div class="tamper-hashes">
                  <div class="tamper-hash-row">
                    <span class="tamper-hash-lbl">Expected pin (Base AppEntrypoint / Share URI)</span>
                    <div class="tamper-hash-val" data-expected-hash>${expectedCleanDigest}</div>
                  </div>
                  <div class="tamper-hash-row">
                    <span class="tamper-hash-lbl">Computed live by WebCrypto SHA-384</span>
                    <div class="tamper-hash-val" data-computed-hash>${expectedCleanDigest}</div>
                  </div>
                </div>
                <div class="tamper-status-foot">
                  <span class="tamper-badge clean" data-tamper-badge>
                    <span class="folio-dot gold" data-tamper-dot></span>
                    <span data-tamper-status-text>SEAL VERIFIED · EXACT BYTE MATCH</span>
                  </span>
                  <button type="button" class="folio-btn-secondary sm" data-tamper-restore hidden>
                    Restore clean bytes
                  </button>
                </div>
              </div>

              <div class="folio-plate" data-tamper-plate data-sealed="true" data-blocked="false">
                <div class="folio-plate-bar">
                  <span class="folio-plate-bar-left" data-tamper-plate-label>HOST OUTCOME · VERIFIED RELEASE</span>
                  <div class="folio-segmented" role="group" aria-label="Security preview mode">
                    <button type="button" class="folio-seg-btn" data-tamper-tab="integrity" aria-pressed="true">SRI Seal</button>
                    <button type="button" class="folio-seg-btn" data-tamper-tab="risk" aria-pressed="false">Risky Approval</button>
                  </div>
                </div>
                <button type="button" class="folio-plate-img-btn" data-tamper-zoom data-open-lightbox-src="/media/shot-published-swap.png" aria-label="Zoom security capture">
                  ${renderPicture("/media/shot-published-swap.png", "Verified Stax app with 2px gilded Proof Line", {
                    className: "folio-plate-img",
                    picAttr: "data-tamper-pic",
                    imgAttr: "data-tamper-img",
                  })}
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 05 · Local Testnet, Spec Ledger & Volunteered Forensics -->
        <section class="folio-section" id="testnet-specs">
          <div class="folio-container">
            <div class="folio-reveal">
              <div class="folio-eyebrow">
                <span>PLATE 05 · LOCAL TESTNET AND VERIFIED RECEIPTS</span>
              </div>
              <h2 class="folio-h2">Built-in local testnet. Verified boundaries.</h2>
              <p class="folio-sub">
                Every onboarding flow and custom app starts on a local Tevm fork on your computer. Mint test ETH, inspect exact simulation diffs, or reset state before you ever switch to Base.
              </p>
            </div>

            <div class="spec-grid folio-reveal">
              <div class="spec-left">
                <div class="folio-plate">
                  <div class="folio-plate-bar">
                    <span class="folio-plate-bar-left">
                      <span class="folio-dot"></span>
                      <span>NETWORK · LOCAL TESTNET · STAXNODE LIVE FORK</span>
                    </span>
                    <span>+1 ETH FAUCET · RESET · BASE TOGGLE</span>
                  </div>
                  <button type="button" class="folio-plate-img-btn" data-open-lightbox-src="/media/shot-local-testnet.png" aria-label="Inspect local testnet control sheet">
                    ${renderPicture(
                      "/media/shot-local-testnet.png",
                      "Stax built-in local testnet sheet with balance, block height, +1 test ETH faucet, reset, and Base toggle",
                      { className: "folio-plate-img" },
                    )}
                  </button>
                </div>

                <div class="spec-ledger" aria-label="Verified engineering receipts">
                  ${SPEC_LEDGER.map(
                    (row) => `
                    <div class="spec-row">
                      <div class="spec-label">${escapeHtml(row.label)}</div>
                      <div>
                        <div class="spec-metric">${escapeHtml(row.metric)}</div>
                        <p class="spec-detail">${escapeHtml(row.detail)}</p>
                      </div>
                    </div>
                  `,
                  ).join("")}
                </div>
              </div>

              <div class="forensics-col">
                <article class="forensics-card">
                  <span class="forensics-tag">LOCAL-FIRST · FREE FOREVER</span>
                  <h3 class="forensics-title">Stax Desktop and local CLI</h3>
                  <p class="forensics-body">
                    MIT-licensed forever. Runs directly on your computer against your own Tevm node with isolated OS Keychain signing, local SQLite sync, and zero dependency on our servers.
                  </p>
                </article>

                <article class="forensics-card">
                  <span class="forensics-tag">HOSTED · PREPAID BASE BILLING</span>
                  <h3 class="forensics-title">stack.tevm.sh hosted mode</h3>
                  <p class="forensics-body">
                    Hosted apps and remote sandboxes are trusted convenience billed strictly on-chain through StaxBillingVault.sol on Base. Deposit ETH or USDC, pay only for active sandbox seconds, pay $0 while waiting, and pull-withdraw unspent deposits anytime. Zero subscriptions.
                  </p>
                </article>

                <article class="forensics-card">
                  <span class="forensics-tag">VOLUNTEERED FORENSICS</span>
                  <h3 class="forensics-title">Exact v1 trust boundaries</h3>
                  <p class="forensics-body">
                    v1 ships Local/Fork and Light client modes with hard-fail SHA-384 SRI pinning and person-only wallet approval. State channels are designed cleanly for v1.1 after v1 ships. Full live scorecard is published at the audit link below.
                  </p>
                  <div style="margin-top: 6px;">
                    <a class="folio-btn-secondary sm" href="${auditUrl}">Open 98/100 Audit Report</a>
                  </div>
                </article>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 06 · Full-Bleed Inverted Obsidian Band (Creator Mode & BYOA MCP) -->
        <section class="darkroom-band" id="creator-mcp">
          <div class="folio-container">
            <div class="darkroom-grid folio-reveal">
              <div>
                <div class="folio-plate">
                  <div class="folio-plate-bar">
                    <span class="folio-plate-bar-left">
                      <span class="folio-dot"></span>
                      <span data-darkroom-label>CREATOR MODE · OBSIDIAN NIGHT · 2X STILL</span>
                    </span>
                    <button type="button" class="folio-btn-secondary sm" data-darkroom-toggle>
                      Play live reel
                    </button>
                  </div>
                  <button type="button" class="folio-plate-img-btn" data-darkroom-zoom data-open-lightbox-src="/media/shot-creator-mcp-night.png" aria-label="Inspect Creator Mode MCP screen">
                    ${renderPicture(
                      "/media/shot-creator-mcp-night.png",
                      "Stax Creator Mode Connect your agent screen in Obsidian Night",
                      {
                        className: "folio-plate-img",
                        picAttr: "data-darkroom-pic",
                        imgAttr: "data-darkroom-img",
                      },
                    )}
                  </button>
                  <video
                    class="folio-plate-video"
                    data-darkroom-video
                    loop
                    muted
                    playsinline
                    preload="none"
                    width="920"
                    height="590"
                    hidden
                  >
                    <source data-src="/media/night-expand-byoa.webm" type="video/webm" />
                    <source data-src="/media/night-expand-byoa.mp4" type="video/mp4" />
                  </video>
                </div>
              </div>

              <div>
                <div class="folio-eyebrow">
                  <span>PLATE 06 · CREATOR MODE AND CODE-MODE MCP</span>
                </div>
                <h2 class="folio-h2">Bring your own coding agent.</h2>
                <p class="folio-sub">
                  Stax runs a local MCP server with Bun and pnpm. For an agent, <a href="${repoUrl}" style="text-decoration: underline;">clone Stax</a>, run <code>pnpm install</code> in the checkout and replace <code>/path/to/stax</code> with its absolute path. The Local CLI command includes setup.
                </p>

                <div class="mcp-installer">
                  <div class="folio-segmented" role="tablist" aria-label="Select coding agent">
                    ${MCP_CLIENTS.map(
                      (c, i) => `
                      <button
                        type="button"
                        class="folio-seg-btn"
                        role="tab"
                        data-mcp-idx="${i}"
                        aria-pressed="${i === 0}"
                      >${escapeHtml(c.label)}</button>
                    `,
                    ).join("")}
                  </div>
                  <div class="mcp-cmd-box" data-mcp-cmd>${escapeHtml(MCP_CLIENTS[0]!.command)}</div>
                  <div class="mcp-installer-foot">
                    <span style="font-size: 12.5px; color: var(--muted);">Local stdio · Only you can approve or publish</span>
                    <button type="button" class="folio-btn-primary sm" data-copy-mcp>
                      <span aria-live="polite" data-copy-mcp-label>Copy command</span>
                      <span class="folio-kbd">\u21b5</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 07 · Archival Contact Sheet (13 Real 2x Screenshots) + Closing -->
        <section class="folio-section" id="contact-sheet">
          <div class="folio-container">
            <div class="contact-head folio-reveal">
              <div>
                <div class="folio-eyebrow">
                  <span>PLATE 07 · ARCHIVAL CONTACT SHEET</span>
                </div>
                <h2 class="folio-h2">Thirteen live captures at 2x.</h2>
                <p class="folio-sub">
                  Every pixel captured straight from the running Stax app. Click any plate to inspect at native 2x Retina resolution in the loupe.
                </p>
              </div>
              <div class="folio-segmented" role="group" aria-label="Filter contact sheet">
                <button type="button" class="folio-seg-btn" data-filter="all" aria-pressed="true">All (13)</button>
                <button type="button" class="folio-seg-btn" data-filter="paper" aria-pressed="false">Paper</button>
                <button type="button" class="folio-seg-btn" data-filter="night" aria-pressed="false">Night</button>
                <button type="button" class="folio-seg-btn" data-filter="security" aria-pressed="false">Security</button>
                <button type="button" class="folio-seg-btn" data-filter="mobile" aria-pressed="false">Mobile</button>
              </div>
            </div>

            <div class="contact-grid folio-reveal" data-contact-grid>
              ${CONTACT_SHEET.map(
                (fig) => `
                <button
                  type="button"
                  class="contact-card"
                  data-figure-id="${fig.id}"
                  data-category="${fig.category}"
                  data-sealed="${fig.sealed}"
                >
                  <div class="contact-thumb">
                    ${renderPicture(fig.src, fig.title, {
                      width: fig.width,
                      height: fig.height,
                    })}
                  </div>
                  <div class="contact-meta">
                    <div class="contact-meta-top">
                      <span>${fig.code}</span>
                      <span>${fig.resolution}</span>
                    </div>
                    <div class="contact-title">${escapeHtml(fig.title)}</div>
                    <div class="contact-caption">${escapeHtml(fig.caption)}</div>
                  </div>
                </button>
              `,
              ).join("")}
            </div>

            <div class="closing-card folio-reveal">
              <div>
                <div class="folio-eyebrow">
                  <span class="folio-dot"></span>
                  <span>READY IN ONE CLICK</span>
                </div>
                <h2 class="folio-h2" style="margin-top: 8px;">Try Stax right now.</h2>
                <p class="folio-sub" style="margin-top: 8px;">
                  Open the live Stax host on your local testnet, build a custom swap app just in time, save and seal it with SHA-384, and verify every transaction locally.
                </p>
              </div>
              <div class="closing-actions">
                <a class="folio-btn-primary" href="${appUrl}" data-launch-app="closing">
                  <span>Open Stax App</span>
                  <span class="folio-kbd">\u21b5</span>
                </a>
                <a class="folio-btn-secondary" href="${auditUrl}">Audit Report (98/100)</a>
              </div>
            </div>

            <footer class="folio-footer">
              <span>Built by Tevm Inc. · Spiritual successor to Mist</span>
              <div class="folio-footer-links">
                <a href="${appUrl}">Open App</a>
                <a href="${auditUrl}">Audit Report</a>
                <a href="${repoUrl}" target="_blank" rel="noreferrer">GitHub</a>
                <a href="${repoUrl}/blob/main/docs/llms.txt" target="_blank" rel="noreferrer">llms.txt</a>
                <a href="${repoUrl}/blob/main/LICENSE" target="_blank" rel="noreferrer">MIT License</a>
              </div>
            </footer>
          </div>
        </section>
      </main>

      <!-- Full-Bleed Lightbox Loupe -->
      <div class="lightbox-backdrop" data-lightbox role="dialog" aria-modal="true" aria-label="Screenshot loupe" hidden>
        <div class="lightbox-bar">
          <div class="lightbox-title-wrap">
            <span class="lightbox-code" data-lb-code></span>
            <span class="lightbox-title" data-lb-title></span>
            <span class="lightbox-code" data-lb-res></span>
          </div>
          <div class="lightbox-controls">
            <button type="button" class="lightbox-btn" data-lb-prev>Prev \u2190</button>
            <button type="button" class="lightbox-btn" data-lb-next>Next \u2192</button>
            <button type="button" class="lightbox-btn" data-lb-zoom>Zoom 2x</button>
            <button type="button" class="lightbox-btn" data-lb-close>Close esc</button>
          </div>
        </div>
        <div class="lightbox-stage" data-lb-stage data-zoom="1x">
          <picture data-lb-pic>
            <source type="image/avif" srcset="" />
            <source type="image/webp" srcset="" />
            <img data-lb-img src="" alt="" decoding="async" />
          </picture>
        </div>
        <div class="lightbox-caption" data-lb-caption></div>
      </div>
    </div>
  `

  // -------------------------------------------------------------------------
  // 1. Synced Paper / Night Light-Table Switcher + Hover Image Prefetch
  // -------------------------------------------------------------------------
  const pageEl = root.querySelector<HTMLElement>(".folio-page")!
  const heroMainPic = root.querySelector<HTMLElement>("[data-hero-main-pic]")!
  const heroPlateMeta = root.querySelector<HTMLElement>("[data-hero-plate-meta]")!
  const heroZoomBtn = root.querySelector<HTMLElement>("[data-hero-plate] [data-open-lightbox-src]")!

  const applyTheme = (next: "paper-light" | "paper-dark") => {
    theme = next
    document.documentElement.setAttribute("data-theme", theme)
    pageEl.setAttribute("data-theme", theme)
    root.querySelectorAll<HTMLButtonElement>("[data-theme-pick]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.themePick === theme ? "true" : "false")
    })
    const heroSrc = theme === "paper-dark" ? "/media/shot-second0-night.png" : "/media/shot-second0-paper.png"
    swapPicture(heroMainPic, heroSrc)
    heroZoomBtn.setAttribute("data-open-lightbox-src", heroSrc)
    heroPlateMeta.textContent = `LIVE HOST · 2240×1440 @2X · ${theme === "paper-dark" ? "OBSIDIAN NIGHT" : "PAPER"}`
    renderStoryPlate(activeStoryIdx)
  }

  root.querySelectorAll<HTMLButtonElement>("[data-theme-pick]").forEach((btn) => {
    const target = btn.dataset.themePick as "paper-light" | "paper-dark"
    const prefetchTarget = () =>
      prefetchImage(target === "paper-dark" ? "/media/shot-second0-night.png" : "/media/shot-second0-paper.png")
    btn.addEventListener("pointerenter", prefetchTarget, { once: true })
    btn.addEventListener("focus", prefetchTarget, { once: true })
    btn.addEventListener("click", () => applyTheme(target))
  })

  // Intent-based prefetch of the live Host app (when co-hosted) & Reel 01 on CTA hover/focus
  if (appUrl.startsWith("http")) {
    root.querySelectorAll<HTMLAnchorElement>("[data-launch-app]").forEach((link) => {
      const warmApp = () => prefetchDocumentOrAsset(appUrl, "document")
      link.addEventListener("pointerenter", warmApp, { once: true })
      link.addEventListener("focus", warmApp, { once: true })
    })
  }
  root.querySelectorAll<HTMLAnchorElement>('a[href="#theater"]').forEach((link) => {
    const warmReel0 = () => prefetchDocumentOrAsset(SPECIMENS[0]!.webm, "fetch")
    link.addEventListener("pointerenter", warmReel0, { once: true })
    link.addEventListener("focus", warmReel0, { once: true })
  })

  // -------------------------------------------------------------------------
  // 2. Interactive Specimen Theater (5 Hardware-Decoded WebM/MP4 Captures)
  // -------------------------------------------------------------------------
  const theaterPlate = root.querySelector<HTMLElement>("[data-theater-plate]")!
  const theaterDot = root.querySelector<HTMLElement>("[data-theater-dot]")!
  const theaterMeta = root.querySelector<HTMLElement>("[data-theater-meta]")!
  const theaterDuration = root.querySelector<HTMLElement>("[data-theater-duration]")!
  const theaterVideo = root.querySelector<HTMLVideoElement>("[data-theater-video]")!
  const theaterPosterPic = root.querySelector<HTMLElement>("[data-theater-poster-pic]")!
  const theaterBeats = root.querySelector<HTMLElement>("[data-theater-beats]")!

  const pendingVideoTimers = new WeakMap<HTMLVideoElement, number>()
  const hydrateVideoSources = (video: HTMLVideoElement, webmSrc?: string, mp4Src?: string, posterUrl?: string) => {
    const sources = video.querySelectorAll<HTMLSourceElement>("source")
    let dirty = false
    sources.forEach((srcEl) => {
      const next =
        srcEl.type === "video/webm"
          ? (webmSrc ?? srcEl.dataset.src ?? "")
          : (mp4Src ?? srcEl.dataset.src ?? "")
      if (next && srcEl.getAttribute("src") !== next) {
        srcEl.src = next
        dirty = true
      }
    })
    if (posterUrl && video.poster !== posterUrl) {
      video.poster = posterUrl
    }
    if (dirty) {
      video.preload = "auto"
      const prevTimer = pendingVideoTimers.get(video)
      if (prevTimer !== undefined) window.clearTimeout(prevTimer)
      pendingVideoTimers.set(
        video,
        window.setTimeout(() => {
          video.load()
          void video.play().catch(() => {})
        }, 0),
      )
    }
  }

  const selectSpecimen = (idx: number, restartOnly = false) => {
    const spec = SPECIMENS[idx]
    if (!spec) return
    const changed = idx !== activeSpecimenIdx
    activeSpecimenIdx = idx
    root.querySelectorAll<HTMLButtonElement>("[data-specimen-idx]").forEach((b) => {
      b.setAttribute("aria-selected", Number(b.dataset.specimenIdx) === idx ? "true" : "false")
    })
    theaterPlate.setAttribute("data-sealed", String(spec.sealed))
    theaterDot.className = spec.sealed ? "folio-dot gold" : "folio-dot"
    theaterMeta.textContent = spec.meta
    theaterDuration.textContent = spec.durationLabel
    theaterVideo.setAttribute("aria-label", spec.title)
    swapPicture(theaterPosterPic, spec.poster, spec.title)

    if (changed || !theaterLoaded) {
      hydrateVideoSources(theaterVideo, spec.webm, spec.mp4)
      theaterLoaded = true
    } else if (restartOnly) {
      window.setTimeout(() => {
        theaterVideo.currentTime = 0
        void theaterVideo.play().catch(() => {})
      }, 0)
    }

    if (changed) {
      theaterBeats.innerHTML = spec.beats
        .map(
          (beat, bi) => `
        <div class="theater-beat">
          <span class="theater-beat-idx">BEAT 0${bi + 1}</span>
          <p class="theater-beat-text">${escapeHtml(beat)}</p>
        </div>
      `,
        )
        .join("")
    }
  }

  root.querySelectorAll<HTMLButtonElement>("[data-specimen-idx]").forEach((btn) => {
    const idx = Number(btn.dataset.specimenIdx)
    const warmReel = () => {
      const spec = SPECIMENS[idx]
      if (spec) prefetchDocumentOrAsset(spec.webm, "fetch")
    }
    btn.addEventListener("pointerenter", warmReel, { once: true })
    btn.addEventListener("focus", warmReel, { once: true })
    btn.addEventListener("click", () => selectSpecimen(idx, true))
  })
  root.querySelector("[data-restart-gif]")?.addEventListener("click", () => {
    selectSpecimen(activeSpecimenIdx, true)
  })

  // -------------------------------------------------------------------------
  // 3. How Stax Applications Work (Click + Scroll-Synced Sticky Spread)
  // -------------------------------------------------------------------------
  const storyPlate = root.querySelector<HTMLElement>("[data-story-plate]")!
  const storyDot = root.querySelector<HTMLElement>("[data-story-dot]")!
  const storyBarLabel = root.querySelector<HTMLElement>("[data-story-bar-label]")!
  const storyPrimaryPic = root.querySelector<HTMLElement>("[data-story-primary-pic]")!
  const storyZoomBtn = root.querySelector<HTMLElement>("[data-story-zoom-btn]")!
  const storySecondaryPic = root.querySelector<HTMLElement>("[data-story-secondary-pic]")!
  const storyInsetZoom = root.querySelector<HTMLElement>("[data-story-inset-zoom]")!
  const storyInsetLabel = root.querySelector<HTMLElement>("[data-story-inset-label]")!
  const storyCaption = root.querySelector<HTMLElement>("[data-story-caption]")!

  function renderStoryPlate(idx: number) {
    const step = APP_STORY[idx]
    if (!step) return
    activeStoryIdx = idx
    root.querySelectorAll<HTMLElement>("[data-story-idx]").forEach((el) => {
      el.setAttribute("data-active", Number(el.dataset.storyIdx) === idx ? "true" : "false")
    })
    const primary = theme === "paper-dark" && step.primaryNightShot ? step.primaryNightShot : step.primaryShot
    storyPlate.setAttribute("data-sealed", String(step.sealed))
    storyDot.className = step.sealed ? "folio-dot gold" : "folio-dot"
    storyBarLabel.textContent = `CHAPTER ${step.index} · REAL 2X CAPTURE`
    swapPicture(storyPrimaryPic, primary, step.title)
    storyZoomBtn.setAttribute("data-open-lightbox-src", primary)
    swapPicture(storySecondaryPic, step.secondaryShot, step.secondaryLabel)
    storyInsetZoom.setAttribute("data-open-lightbox-src", step.secondaryShot)
    storyInsetLabel.textContent = step.secondaryLabel
    storyCaption.textContent = step.caption
  }

  root.querySelectorAll<HTMLButtonElement>("[data-story-idx]").forEach((btn) => {
    const idx = Number(btn.dataset.storyIdx)
    const warmChapter = () => {
      const step = APP_STORY[idx]
      if (!step) return
      prefetchImage(step.primaryShot)
      prefetchImage(step.secondaryShot)
    }
    btn.addEventListener("pointerenter", warmChapter, { once: true })
    btn.addEventListener("focus", warmChapter, { once: true })
    btn.addEventListener("click", () => renderStoryPlate(idx))
  })

  // -------------------------------------------------------------------------
  // 4. Live 1-Byte SHA-384 Tamper Lab (Real Browser WebCrypto!)
  // -------------------------------------------------------------------------
  const tamperCodeEl = root.querySelector<HTMLElement>("[data-tamper-code]")!
  const expectedHashEl = root.querySelector<HTMLElement>("[data-expected-hash]")!
  const computedHashEl = root.querySelector<HTMLElement>("[data-computed-hash]")!
  const tamperBadgeEl = root.querySelector<HTMLElement>("[data-tamper-badge]")!
  const tamperDotEl = root.querySelector<HTMLElement>("[data-tamper-dot]")!
  const tamperStatusTextEl = root.querySelector<HTMLElement>("[data-tamper-status-text]")!
  const tamperRestoreBtn = root.querySelector<HTMLButtonElement>("[data-tamper-restore]")!
  const tamperPlateEl = root.querySelector<HTMLElement>("[data-tamper-plate]")!
  const tamperPlateLabel = root.querySelector<HTMLElement>("[data-tamper-plate-label]")!
  const tamperPic = root.querySelector<HTMLElement>("[data-tamper-pic]")!
  const tamperZoom = root.querySelector<HTMLElement>("[data-tamper-zoom]")!

  const renderTamperLab = async () => {
    expectedCleanDigest = await expectedDigestPromise
    expectedHashEl.textContent = expectedCleanDigest
    const mutated = tamperState.slippageMutated || tamperState.routerMutated || tamperState.scriptMutated
    const routerVal = tamperState.routerMutated
      ? "0xdead00000000000000000000000000000000e481"
      : TAMPER_LAB_CLEAN.router
    const slippageVal = tamperState.slippageMutated ? "10" : String(TAMPER_LAB_CLEAN.slippageBps)
    const scriptVal = tamperState.scriptMutated ? "/assets/index-TAMPERED.js" : TAMPER_LAB_CLEAN.entryScript

    tamperCodeEl.innerHTML = [
      `{`,
      `  "schemaVersion": 1,`,
      `  "appName": "${TAMPER_LAB_CLEAN.appName}",`,
      `  "appVersion": "${TAMPER_LAB_CLEAN.appVersion}",`,
      `  "entryScript": <button type="button" class="tamper-token" data-mutate="script" data-mutated="${tamperState.scriptMutated}">"${scriptVal}"</button>,`,
      `  "router": <button type="button" class="tamper-token" data-mutate="router" data-mutated="${tamperState.routerMutated}">"${routerVal}"</button>,`,
      `  "maxSlippageBps": <button type="button" class="tamper-token" data-mutate="slippage" data-mutated="${tamperState.slippageMutated}">${slippageVal}</button>`,
      `}`,
    ].join("\n")

    const liveDigest = await sha384Sri(buildTamperPayload(tamperState))
    const mismatch = liveDigest !== expectedCleanDigest
    computedHashEl.textContent = liveDigest
    computedHashEl.className = mismatch ? "tamper-hash-val mismatch" : "tamper-hash-val"
    tamperBadgeEl.className = mismatch ? "tamper-badge blocked" : "tamper-badge clean"
    tamperDotEl.className = mismatch ? "folio-dot danger" : "folio-dot gold"
    tamperStatusTextEl.textContent = mismatch
      ? "MISMATCH DETECTED · EXECUTION BLOCKED"
      : "SEAL VERIFIED · EXACT BYTE MATCH"
    tamperRestoreBtn.hidden = !mutated

    if (tamperPreviewTab === "risk") {
      tamperPlateEl.setAttribute("data-sealed", "false")
      tamperPlateEl.setAttribute("data-blocked", "false")
      tamperPlateLabel.textContent = "PERSON-ONLY GUARD · CANCEL IS DEFAULT"
      swapPicture(tamperPic, "/media/shot-risk-refusal.png", "Risky full-balance approval sheet defaulting to Cancel")
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-risk-refusal.png")
    } else if (mismatch) {
      tamperPlateEl.setAttribute("data-sealed", "false")
      tamperPlateEl.setAttribute("data-blocked", "true")
      tamperPlateLabel.textContent = "HARD-FAIL BLOCK · NOTHING RAN · ZERO BYPASS"
      swapPicture(tamperPic, "/media/shot-tamper-blocked.png", "Stax did not open this release. Nothing ran.")
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-tamper-blocked.png")
    } else {
      tamperPlateEl.setAttribute("data-sealed", "true")
      tamperPlateEl.setAttribute("data-blocked", "false")
      tamperPlateLabel.textContent = "HOST OUTCOME · VERIFIED RELEASE"
      swapPicture(tamperPic, "/media/shot-published-swap.png", "Verified Stax release with 2px gilded Proof Line")
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-published-swap.png")
    }
  }

  // Delegated click handler on tamperCodeEl (zero per-render listener churn)
  tamperCodeEl.addEventListener("pointerenter", () => prefetchImage("/media/shot-tamper-blocked.png"), { once: true })
  tamperCodeEl.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-mutate]")
    if (!btn) return
    const key = btn.dataset.mutate
    tamperPreviewTab = "integrity"
    root.querySelectorAll<HTMLButtonElement>("[data-tamper-tab]").forEach((t) => {
      t.setAttribute("aria-pressed", t.dataset.tamperTab === "integrity" ? "true" : "false")
    })
    if (key === "slippage") tamperState.slippageMutated = !tamperState.slippageMutated
    if (key === "router") tamperState.routerMutated = !tamperState.routerMutated
    if (key === "script") tamperState.scriptMutated = !tamperState.scriptMutated
    void renderTamperLab()
  })

  tamperRestoreBtn.addEventListener("click", () => {
    tamperState.slippageMutated = false
    tamperState.routerMutated = false
    tamperState.scriptMutated = false
    tamperPreviewTab = "integrity"
    void renderTamperLab()
  })

  root.querySelectorAll<HTMLButtonElement>("[data-tamper-tab]").forEach((btn) => {
    btn.addEventListener("pointerenter", () => prefetchImage("/media/shot-risk-refusal.png"), { once: true })
    btn.addEventListener("click", () => {
      tamperPreviewTab = btn.dataset.tamperTab as "integrity" | "risk"
      root.querySelectorAll<HTMLButtonElement>("[data-tamper-tab]").forEach((t) => {
        t.setAttribute("aria-pressed", t.dataset.tamperTab === tamperPreviewTab ? "true" : "false")
      })
      void renderTamperLab()
    })
  })
  void renderTamperLab()

  // -------------------------------------------------------------------------
  // 5. Creator Mode Darkroom & Copyable BYOA MCP Installer
  // -------------------------------------------------------------------------
  const darkroomLabel = root.querySelector<HTMLElement>("[data-darkroom-label]")!
  const darkroomToggle = root.querySelector<HTMLButtonElement>("[data-darkroom-toggle]")!
  const darkroomZoom = root.querySelector<HTMLElement>("[data-darkroom-zoom]")!
  const darkroomVideo = root.querySelector<HTMLVideoElement>("[data-darkroom-video]")!
  const mcpCmdEl = root.querySelector<HTMLElement>("[data-mcp-cmd]")!
  const copyMcpBtn = root.querySelector<HTMLButtonElement>("[data-copy-mcp]")!
  const copyMcpLabel = root.querySelector<HTMLElement>("[data-copy-mcp-label]")!

  darkroomToggle.addEventListener(
    "pointerenter",
    () => prefetchDocumentOrAsset("/media/night-expand-byoa.webm", "fetch"),
    { once: true },
  )
  darkroomToggle.addEventListener("click", () => {
    darkroomMode = darkroomMode === "still" ? "video" : "still"
    if (darkroomMode === "video") {
      darkroomZoom.hidden = true
      darkroomVideo.hidden = false
      hydrateVideoSources(
        darkroomVideo,
        "/media/night-expand-byoa.webm",
        "/media/night-expand-byoa.mp4",
        "/media/shot-creator-mcp-night.webp",
      )
      darkroomVideo.currentTime = 0
      void darkroomVideo.play().catch(() => {})
      darkroomLabel.textContent = "CREATOR MODE · LIVE CAPTURE REEL (6.8S)"
      darkroomToggle.textContent = "View 2x still"
    } else {
      darkroomVideo.pause()
      darkroomVideo.hidden = true
      darkroomZoom.hidden = false
      darkroomLabel.textContent = "CREATOR MODE · OBSIDIAN NIGHT · 2X STILL"
      darkroomToggle.textContent = "Play live reel"
    }
  })

  root.querySelectorAll<HTMLButtonElement>("[data-mcp-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      copyAttempt++
      activeMcpIdx = Number(btn.dataset.mcpIdx)
      root.querySelectorAll<HTMLButtonElement>("[data-mcp-idx]").forEach((b) => {
        b.setAttribute("aria-pressed", Number(b.dataset.mcpIdx) === activeMcpIdx ? "true" : "false")
      })
      const client = MCP_CLIENTS[activeMcpIdx]!
      mcpCmdEl.textContent = client.command
      copyMcpLabel.textContent = client.id === "antigravity" ? "Copy MCP config JSON" : "Copy command"
    })
  })

  copyMcpBtn.addEventListener("click", async () => {
    const attempt = ++copyAttempt
    copyMcpLabel.textContent = "Copying…"
    try {
      await navigator.clipboard.writeText(MCP_CLIENTS[activeMcpIdx]!.command)
      if (attempt === copyAttempt) copyMcpLabel.textContent = "Copied"
    } catch {
      if (attempt === copyAttempt) copyMcpLabel.textContent = "Copy failed. Select the text above."
    }
  })

  // -------------------------------------------------------------------------
  // 6. Archival Contact Sheet (Zero-Teardown O(1) Filter) + Lightbox Loupe
  // -------------------------------------------------------------------------
  const contactGrid = root.querySelector<HTMLElement>("[data-contact-grid]")!
  const contactCards = [...contactGrid.querySelectorAll<HTMLButtonElement>(".contact-card")]
  const lbEl = root.querySelector<HTMLElement>("[data-lightbox]")!
  const lbCode = root.querySelector<HTMLElement>("[data-lb-code]")!
  const lbTitle = root.querySelector<HTMLElement>("[data-lb-title]")!
  const lbRes = root.querySelector<HTMLElement>("[data-lb-res]")!
  const lbPic = root.querySelector<HTMLElement>("[data-lb-pic]")!
  const lbStage = root.querySelector<HTMLElement>("[data-lb-stage]")!
  const lbCaption = root.querySelector<HTMLElement>("[data-lb-caption]")!
  const lbZoomBtn = root.querySelector<HTMLButtonElement>("[data-lb-zoom]")!

  const openLightboxByIndex = (idx: number) => {
    const wrapped = (idx + CONTACT_SHEET.length) % CONTACT_SHEET.length
    const fig = CONTACT_SHEET[wrapped]!
    lightboxIdx = wrapped
    lightboxZoom = "1x"
    lbStage.setAttribute("data-zoom", "1x")
    lbZoomBtn.textContent = "Zoom 2x"
    lbCode.textContent = fig.code
    lbTitle.textContent = fig.title
    lbRes.textContent = fig.resolution
    swapPicture(lbPic, fig.src, fig.title)
    lbCaption.textContent = fig.caption
    lbEl.hidden = false
  }

  const closeLightbox = () => {
    lbEl.hidden = true
    lightboxIdx = -1
  }

  // O(1) delegated click on pre-mounted contact cards (zero DOM teardown on filter!)
  contactGrid.addEventListener("click", (ev) => {
    const card = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-figure-id]")
    if (!card) return
    const idx = CONTACT_SHEET.findIndex((f) => f.id === card.dataset.figureId)
    if (idx >= 0) openLightboxByIndex(idx)
  })

  root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      contactFilter = btn.dataset.filter as "all" | ContactFigure["category"]
      root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((b) => {
        b.setAttribute("aria-pressed", b.dataset.filter === contactFilter ? "true" : "false")
      })
      for (const card of contactCards) {
        card.hidden = contactFilter !== "all" && card.dataset.category !== contactFilter
      }
    })
  })

  // Any inline plate zoom button opens the matching capture in the Lightbox Loupe
  root.addEventListener("click", (ev) => {
    const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-open-lightbox-src]")
    if (!target) return
    const src = target.getAttribute("data-open-lightbox-src")
    if (!src) return
    const idx = CONTACT_SHEET.findIndex((f) => f.src === src)
    openLightboxByIndex(idx >= 0 ? idx : 0)
  })

  root.querySelector("[data-lb-close]")?.addEventListener("click", closeLightbox)
  root.querySelector("[data-lb-prev]")?.addEventListener("click", () => openLightboxByIndex(lightboxIdx - 1))
  root.querySelector("[data-lb-next]")?.addEventListener("click", () => openLightboxByIndex(lightboxIdx + 1))
  lbZoomBtn.addEventListener("click", () => {
    lightboxZoom = lightboxZoom === "1x" ? "2x" : "1x"
    lbStage.setAttribute("data-zoom", lightboxZoom)
    lbZoomBtn.textContent = lightboxZoom === "2x" ? "Fit 1x" : "Zoom 2x"
  })
  lbEl.addEventListener("click", (ev) => {
    if (ev.target === lbEl || ev.target === lbStage) closeLightbox()
  })

  // Keyboard shortcuts: Esc / Arrows in Lightbox, 1..5 & R for Specimen Theater
  window.addEventListener("keydown", (ev) => {
    const active = document.activeElement
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return
    if (!lbEl.hidden) {
      if (ev.key === "Escape") closeLightbox()
      if (ev.key === "ArrowLeft") openLightboxByIndex(lightboxIdx - 1)
      if (ev.key === "ArrowRight") openLightboxByIndex(lightboxIdx + 1)
      return
    }
    if (ev.key >= "1" && ev.key <= String(SPECIMENS.length) && !ev.metaKey && !ev.ctrlKey) {
      selectSpecimen(Number(ev.key) - 1, true)
    } else if (ev.key.toLowerCase() === "r" && !ev.metaKey && !ev.ctrlKey) {
      selectSpecimen(activeSpecimenIdx, true)
    }
  })

  // Scroll reveal + sticky story sync + viewport-gated video playback
  if (typeof IntersectionObserver !== "undefined") {
    const revealObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible")
            revealObs.unobserve(entry.target)
          }
        }
      },
      { threshold: 0.08 },
    )
    root.querySelectorAll(".folio-reveal").forEach((el) => revealObs.observe(el))

    const theaterSection = root.querySelector("#theater")
    if (theaterSection) {
      const theaterObs = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              if (!theaterLoaded) {
                const spec = SPECIMENS[activeSpecimenIdx]!
                hydrateVideoSources(theaterVideo, spec.webm, spec.mp4)
                theaterLoaded = true
              }
              void theaterVideo.play().catch(() => {})
            } else if (theaterLoaded) {
              theaterVideo.pause()
            }
          }
        },
        { rootMargin: "0px 0px -120px 0px", threshold: 0.15 },
      )
      theaterObs.observe(theaterSection)
    }

    const storyObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const idx = Number((entry.target as HTMLElement).dataset.storyIdx)
            if (Number.isFinite(idx)) renderStoryPlate(idx)
          }
        }
      },
      { rootMargin: "-30% 0px -50% 0px", threshold: 0.1 },
    )
    root.querySelectorAll("[data-story-idx]").forEach((el) => storyObs.observe(el))
  } else {
    root.querySelectorAll(".folio-reveal").forEach((el) => el.classList.add("is-visible"))
  }
}

if (typeof document !== "undefined") {
  void mountMarketingSite(document.getElementById("stax-site-root"))
}
