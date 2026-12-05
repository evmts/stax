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
  let darkroomMode: "still" | "gif" = "still"
  let tamperPreviewTab: "integrity" | "risk" = "integrity"
  let contactFilter: "all" | ContactFigure["category"] = "all"
  let lightboxIdx = -1
  let lightboxZoom: "1x" | "2x" = "1x"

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
  const expectedCleanDigest = await sha384Sri(cleanPayload)

  document.documentElement.setAttribute("data-theme", theme)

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
                    <span>Watch 5 live captures</span>
                  </a>
                </div>
                <div class="hero-sublinks">
                  <a href="${repoUrl}" target="_blank" rel="noreferrer">GitHub (MIT)</a>
                  <a href="${auditUrl}">98/100 Audit Report</a>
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
                    <span class="hero-spec-val">107 Lean 4 theorems</span>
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
                  <button type="button" class="folio-plate-img-btn" data-open-lightbox-src="${theme === "paper-dark" ? "/media/shot-second0-night.png" : "/media/shot-second0-paper.png"}" aria-label="Inspect full-resolution Stax opening screen">
                    <img
                      class="folio-plate-img"
                      data-hero-main-img
                      src="${theme === "paper-dark" ? "/media/shot-second0-night.png" : "/media/shot-second0-paper.png"}"
                      alt="Stax local-first Ethereum wallet browser opening screen"
                    />
                  </button>
                </div>

                <div class="hero-mobile-inset">
                  <span class="hero-mobile-tag">390PX @2X</span>
                  <button type="button" class="folio-plate-img-btn" data-open-lightbox-src="/media/shot-mobile-390.png" aria-label="Inspect mobile Stax swap capture">
                    <img src="/media/shot-mobile-390.png" alt="Stax custom JIT swap running cleanly at 390px mobile width" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- PLATE 02 · Interactive Specimen Theater (5 Real Animated GIFs) -->
        <section class="folio-section" id="theater">
          <div class="folio-container">
            <div class="theater-head folio-reveal">
              <div>
                <div class="folio-eyebrow">
                  <span>PLATE 02 · INTERACTIVE SPECIMEN THEATER</span>
                </div>
                <h2 class="folio-h2">Watch the real app run.</h2>
                <p class="folio-sub">
                  Five unedited animated GIF captures recorded straight from the live Stax build in Chromium. Press keys 1 through 5 or pick a reel to inspect each workflow.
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
                    <img
                      data-theater-gif
                      src="${SPECIMENS[0]!.gif}"
                      alt="${escapeHtml(SPECIMENS[0]!.title)}"
                    />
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
                      <img class="folio-plate-img" data-story-primary-img src="${APP_STORY[0]!.primaryShot}" alt="${escapeHtml(APP_STORY[0]!.title)}" />
                    </button>
                  </div>

                  <div class="story-inset-plate">
                    <div class="folio-plate-bar">
                      <span data-story-inset-label>${escapeHtml(APP_STORY[0]!.secondaryLabel)}</span>
                    </div>
                    <button type="button" class="folio-plate-img-btn" data-story-inset-zoom data-open-lightbox-src="${APP_STORY[0]!.secondaryShot}" aria-label="Zoom chapter detail capture">
                      <img class="folio-plate-img" data-story-secondary-img src="${APP_STORY[0]!.secondaryShot}" alt="${escapeHtml(APP_STORY[0]!.secondaryLabel)}" />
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
                  <img
                    class="folio-plate-img"
                    data-tamper-img
                    src="/media/shot-published-swap.png"
                    alt="Verified Stax app with 2px gilded Proof Line"
                  />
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
                    <img class="folio-plate-img" src="/media/shot-local-testnet.png" alt="Stax built-in local testnet sheet with balance, block height, +1 test ETH faucet, reset, and Base toggle" />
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
                      Play live GIF
                    </button>
                  </div>
                  <button type="button" class="folio-plate-img-btn" data-darkroom-zoom data-open-lightbox-src="/media/shot-creator-mcp-night.png" aria-label="Inspect Creator Mode MCP screen">
                    <img
                      class="folio-plate-img"
                      data-darkroom-img
                      src="/media/shot-creator-mcp-night.png"
                      alt="Stax Creator Mode Connect your agent screen in Obsidian Night"
                    />
                  </button>
                </div>
              </div>

              <div>
                <div class="folio-eyebrow">
                  <span>PLATE 06 · CREATOR MODE AND CODE-MODE MCP</span>
                </div>
                <h2 class="folio-h2">Bring your own coding agent.</h2>
                <p class="folio-sub">
                  Connect Claude Code, Codex, or Antigravity to one Code-Mode MCP endpoint. Your agent reads the project wiki, edits Mythical History commits, runs local sandboxes, and ships Base apps. Only you can approve transactions or publish.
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
                    <span style="font-size: 12.5px; color: var(--muted);">Isolated worker sandbox · personOnly enforced</span>
                    <button type="button" class="folio-btn-primary sm" data-copy-mcp>
                      <span data-copy-mcp-label>Copy command</span>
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

            <div class="contact-grid folio-reveal" data-contact-grid></div>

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
          <img data-lb-img src="" alt="" />
        </div>
        <div class="lightbox-caption" data-lb-caption></div>
      </div>
    </div>
  `

  // -------------------------------------------------------------------------
  // 1. Synced Paper / Night Light-Table Switcher
  // -------------------------------------------------------------------------
  const pageEl = root.querySelector<HTMLElement>(".folio-page")!
  const heroMainImg = root.querySelector<HTMLImageElement>("[data-hero-main-img]")!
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
    heroMainImg.src = heroSrc
    heroZoomBtn.setAttribute("data-open-lightbox-src", heroSrc)
    heroPlateMeta.textContent = `LIVE HOST · 2240×1440 @2X · ${theme === "paper-dark" ? "OBSIDIAN NIGHT" : "PAPER"}`
    renderStoryPlate(activeStoryIdx)
  }

  root.querySelectorAll<HTMLButtonElement>("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.themePick as "paper-light" | "paper-dark"
      applyTheme(target)
    })
  })

  // -------------------------------------------------------------------------
  // 2. Interactive Specimen Theater (5 Real Animated GIFs)
  // -------------------------------------------------------------------------
  const theaterPlate = root.querySelector<HTMLElement>("[data-theater-plate]")!
  const theaterDot = root.querySelector<HTMLElement>("[data-theater-dot]")!
  const theaterMeta = root.querySelector<HTMLElement>("[data-theater-meta]")!
  const theaterDuration = root.querySelector<HTMLElement>("[data-theater-duration]")!
  const theaterGif = root.querySelector<HTMLImageElement>("[data-theater-gif]")!
  const theaterBeats = root.querySelector<HTMLElement>("[data-theater-beats]")!

  const selectSpecimen = (idx: number, bustCache = false) => {
    const spec = SPECIMENS[idx]
    if (!spec) return
    activeSpecimenIdx = idx
    root.querySelectorAll<HTMLButtonElement>("[data-specimen-idx]").forEach((b) => {
      b.setAttribute("aria-selected", Number(b.dataset.specimenIdx) === idx ? "true" : "false")
    })
    theaterPlate.setAttribute("data-sealed", String(spec.sealed))
    theaterDot.className = spec.sealed ? "folio-dot gold" : "folio-dot"
    theaterMeta.textContent = spec.meta
    theaterDuration.textContent = spec.durationLabel
    theaterGif.src = bustCache ? `${spec.gif}?t=${Date.now()}` : spec.gif
    theaterGif.alt = spec.title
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

  root.querySelectorAll<HTMLButtonElement>("[data-specimen-idx]").forEach((btn) => {
    btn.addEventListener("click", () => selectSpecimen(Number(btn.dataset.specimenIdx), true))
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
  const storyPrimaryImg = root.querySelector<HTMLImageElement>("[data-story-primary-img]")!
  const storyZoomBtn = root.querySelector<HTMLElement>("[data-story-zoom-btn]")!
  const storySecondaryImg = root.querySelector<HTMLImageElement>("[data-story-secondary-img]")!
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
    storyPrimaryImg.src = primary
    storyPrimaryImg.alt = step.title
    storyZoomBtn.setAttribute("data-open-lightbox-src", primary)
    storySecondaryImg.src = step.secondaryShot
    storySecondaryImg.alt = step.secondaryLabel
    storyInsetZoom.setAttribute("data-open-lightbox-src", step.secondaryShot)
    storyInsetLabel.textContent = step.secondaryLabel
    storyCaption.textContent = step.caption
  }

  root.querySelectorAll<HTMLButtonElement>("[data-story-idx]").forEach((btn) => {
    btn.addEventListener("click", () => renderStoryPlate(Number(btn.dataset.storyIdx)))
  })

  // -------------------------------------------------------------------------
  // 4. Live 1-Byte SHA-384 Tamper Lab (Real Browser WebCrypto!)
  // -------------------------------------------------------------------------
  const tamperCodeEl = root.querySelector<HTMLElement>("[data-tamper-code]")!
  const computedHashEl = root.querySelector<HTMLElement>("[data-computed-hash]")!
  const tamperBadgeEl = root.querySelector<HTMLElement>("[data-tamper-badge]")!
  const tamperDotEl = root.querySelector<HTMLElement>("[data-tamper-dot]")!
  const tamperStatusTextEl = root.querySelector<HTMLElement>("[data-tamper-status-text]")!
  const tamperRestoreBtn = root.querySelector<HTMLButtonElement>("[data-tamper-restore]")!
  const tamperPlateEl = root.querySelector<HTMLElement>("[data-tamper-plate]")!
  const tamperPlateLabel = root.querySelector<HTMLElement>("[data-tamper-plate-label]")!
  const tamperImg = root.querySelector<HTMLImageElement>("[data-tamper-img]")!
  const tamperZoom = root.querySelector<HTMLElement>("[data-tamper-zoom]")!

  const renderTamperLab = async () => {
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
      tamperImg.src = "/media/shot-risk-refusal.png"
      tamperImg.alt = "Risky unlimited approval sheet defaulting to Cancel"
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-risk-refusal.png")
    } else if (mismatch) {
      tamperPlateEl.setAttribute("data-sealed", "false")
      tamperPlateEl.setAttribute("data-blocked", "true")
      tamperPlateLabel.textContent = "HARD-FAIL BLOCK · NOTHING RAN · ZERO BYPASS"
      tamperImg.src = "/media/shot-tamper-blocked.png"
      tamperImg.alt = "Stax did not open this release. Nothing ran."
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-tamper-blocked.png")
    } else {
      tamperPlateEl.setAttribute("data-sealed", "true")
      tamperPlateEl.setAttribute("data-blocked", "false")
      tamperPlateLabel.textContent = "HOST OUTCOME · VERIFIED RELEASE"
      tamperImg.src = "/media/shot-published-swap.png"
      tamperImg.alt = "Verified Stax release with 2px gilded Proof Line"
      tamperZoom.setAttribute("data-open-lightbox-src", "/media/shot-published-swap.png")
    }

    tamperCodeEl.querySelectorAll<HTMLButtonElement>("[data-mutate]").forEach((btn) => {
      btn.addEventListener("click", () => {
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
    })
  }

  tamperRestoreBtn.addEventListener("click", () => {
    tamperState.slippageMutated = false
    tamperState.routerMutated = false
    tamperState.scriptMutated = false
    tamperPreviewTab = "integrity"
    void renderTamperLab()
  })

  root.querySelectorAll<HTMLButtonElement>("[data-tamper-tab]").forEach((btn) => {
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
  const darkroomImg = root.querySelector<HTMLImageElement>("[data-darkroom-img]")!
  const darkroomLabel = root.querySelector<HTMLElement>("[data-darkroom-label]")!
  const darkroomToggle = root.querySelector<HTMLButtonElement>("[data-darkroom-toggle]")!
  const darkroomZoom = root.querySelector<HTMLElement>("[data-darkroom-zoom]")!
  const mcpCmdEl = root.querySelector<HTMLElement>("[data-mcp-cmd]")!
  const copyMcpBtn = root.querySelector<HTMLButtonElement>("[data-copy-mcp]")!
  const copyMcpLabel = root.querySelector<HTMLElement>("[data-copy-mcp-label]")!

  darkroomToggle.addEventListener("click", () => {
    darkroomMode = darkroomMode === "still" ? "gif" : "still"
    if (darkroomMode === "gif") {
      darkroomImg.src = `/media/night-expand-byoa.gif?t=${Date.now()}`
      darkroomLabel.textContent = "CREATOR MODE · LIVE CAPTURE GIF (6.8S)"
      darkroomToggle.textContent = "View 2x still"
      darkroomZoom.setAttribute("data-open-lightbox-src", "/media/shot-creator-mcp-night.png")
    } else {
      darkroomImg.src = "/media/shot-creator-mcp-night.png"
      darkroomLabel.textContent = "CREATOR MODE · OBSIDIAN NIGHT · 2X STILL"
      darkroomToggle.textContent = "Play live GIF"
    }
  })

  root.querySelectorAll<HTMLButtonElement>("[data-mcp-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeMcpIdx = Number(btn.dataset.mcpIdx)
      root.querySelectorAll<HTMLButtonElement>("[data-mcp-idx]").forEach((b) => {
        b.setAttribute("aria-pressed", Number(b.dataset.mcpIdx) === activeMcpIdx ? "true" : "false")
      })
      mcpCmdEl.textContent = MCP_CLIENTS[activeMcpIdx]!.command
      copyMcpLabel.textContent = "Copy command"
    })
  })

  copyMcpBtn.addEventListener("click", () => {
    const cmd = MCP_CLIENTS[activeMcpIdx]!.command
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(cmd).catch(() => {})
    }
    copyMcpLabel.textContent = "Copied"
  })

  // -------------------------------------------------------------------------
  // 6. Archival Contact Sheet (13 Real 2x Plates) + Lightbox Loupe
  // -------------------------------------------------------------------------
  const contactGrid = root.querySelector<HTMLElement>("[data-contact-grid]")!
  const lbEl = root.querySelector<HTMLElement>("[data-lightbox]")!
  const lbCode = root.querySelector<HTMLElement>("[data-lb-code]")!
  const lbTitle = root.querySelector<HTMLElement>("[data-lb-title]")!
  const lbRes = root.querySelector<HTMLElement>("[data-lb-res]")!
  const lbImg = root.querySelector<HTMLImageElement>("[data-lb-img]")!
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
    lbImg.src = fig.src
    lbImg.alt = fig.title
    lbCaption.textContent = fig.caption
    lbEl.hidden = false
  }

  const closeLightbox = () => {
    lbEl.hidden = true
    lightboxIdx = -1
  }

  const renderContactSheet = () => {
    const visible =
      contactFilter === "all" ? CONTACT_SHEET : CONTACT_SHEET.filter((f) => f.category === contactFilter)
    contactGrid.innerHTML = visible
      .map(
        (fig) => `
      <button type="button" class="contact-card" data-figure-id="${fig.id}" data-sealed="${fig.sealed}">
        <div class="contact-thumb">
          <img src="${fig.src}" alt="${escapeHtml(fig.title)}" loading="lazy" />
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
      )
      .join("")

    contactGrid.querySelectorAll<HTMLButtonElement>("[data-figure-id]").forEach((card) => {
      card.addEventListener("click", () => {
        const idx = CONTACT_SHEET.findIndex((f) => f.id === card.dataset.figureId)
        if (idx >= 0) openLightboxByIndex(idx)
      })
    })
  }

  root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      contactFilter = btn.dataset.filter as "all" | ContactFigure["category"]
      root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((b) => {
        b.setAttribute("aria-pressed", b.dataset.filter === contactFilter ? "true" : "false")
      })
      renderContactSheet()
    })
  })
  renderContactSheet()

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
    if (ev.key >= "1" && ev.key <= "5" && !ev.metaKey && !ev.ctrlKey) {
      selectSpecimen(Number(ev.key) - 1, true)
    } else if (ev.key.toLowerCase() === "r" && !ev.metaKey && !ev.ctrlKey) {
      selectSpecimen(activeSpecimenIdx, true)
    }
  })

  // Scroll reveal + sticky story synchronization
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
