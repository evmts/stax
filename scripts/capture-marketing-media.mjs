// Captures real high-DPI (2x Retina) screenshots AND palette-optimized animated GIFs
// directly from the live Vite-built Stax Host app (`apps/host/dist/`) using Chromium + ffmpeg.
// Usage: node scripts/capture-marketing-media.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

async function loadPlaywright() {
  const home = homedir()
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "@playwright/test",
    join(home, "smithers/node_modules/playwright/index.mjs"),
    join(home, "tevm-games/node_modules/playwright/index.mjs"),
  ].filter(Boolean)
  for (const mod of candidates) {
    try {
      const target = mod.startsWith("/") ? pathToFileURL(mod).href : mod
      const loaded = await import(target)
      if (loaded.chromium) return loaded
    } catch {
      // try next candidate
    }
  }
  throw new Error("Playwright Chromium module not found.")
}

const { chromium } = await loadPlaywright()
const root = fileURLToPath(new URL("..", import.meta.url))
const distDir = join(root, "apps/host/dist")
const outDir = join(root, "apps/site/public/media")
assert.ok(existsSync(join(distDir, "index.html")), "Run `bun run build:host` first")
await mkdir(outDir, { recursive: true })

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
}

async function startStaticServer(directory) {
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
    try {
      if (pathname.includes("..")) throw new Error("Forbidden")
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
      const body = await readFile(join(directory, rel))
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
        "cache-control": "no-store",
      })
      res.end(body)
    } catch {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("Not found")
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      }),
  }
}

// Injects a studio-quality synthetic pointer cursor + click ripple ring into Chromium
// so viewers watching our real product GIFs can follow every interaction effortlessly.
const CURSOR_INIT_SCRIPT = `
(() => {
  const mount = () => {
    if (document.getElementById("__stax_demo_cursor")) return;
    const style = document.createElement("style");
    style.textContent = \`
      #__stax_demo_cursor {
        position: fixed;
        top: 0;
        left: 0;
        width: 22px;
        height: 22px;
        z-index: 99999;
        pointer-events: none;
        transform: translate3d(-60px, -60px, 0);
        transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
        filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.28));
      }
      #__stax_demo_ripple {
        position: fixed;
        top: 0;
        left: 0;
        width: 28px;
        height: 28px;
        margin: -14px 0 0 -14px;
        border-radius: 999px;
        border: 2px solid #0d7a70;
        background: rgba(13, 122, 112, 0.14);
        z-index: 99998;
        pointer-events: none;
        opacity: 0;
        transform: translate3d(-60px, -60px, 0) scale(0.4);
      }
      #__stax_demo_ripple.pulse {
        animation: __stax_ripple 360ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      }
      @keyframes __stax_ripple {
        0% { opacity: 0.95; transform: translate3d(var(--rx), var(--ry), 0) scale(0.45); }
        100% { opacity: 0; transform: translate3d(var(--rx), var(--ry), 0) scale(1.65); }
      }
    \`;
    document.head.appendChild(style);
    const cur = document.createElement("div");
    cur.id = "__stax_demo_cursor";
    cur.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M5 3L19 12.2L12.1 13.7L8.9 20.5L5 3Z" fill="#191612" stroke="#fffefb" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const rip = document.createElement("div");
    rip.id = "__stax_demo_ripple";
    document.body.appendChild(rip);
    document.body.appendChild(cur);
    window.__staxMoveCursor = (x, y) => {
      cur.style.transform = \`translate3d(\${Math.round(x)}px, \${Math.round(y)}px, 0)\`;
    };
    window.__staxPulseClick = (x, y) => {
      rip.style.setProperty("--rx", Math.round(x) + "px");
      rip.style.setProperty("--ry", Math.round(y) + "px");
      rip.classList.remove("pulse");
      void rip.offsetWidth;
      rip.classList.add("pulse");
    };
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
`

class GifRecorder {
  constructor(page, dir) {
    this.page = page
    this.dir = dir
    this.frame = 0
  }

  async snap(repeat = 1) {
    const file = join(this.dir, `f-${String(this.frame).padStart(4, "0")}.png`)
    const buf = await this.page.screenshot()
    await writeFile(file, buf)
    this.frame += 1
    for (let i = 1; i < repeat; i += 1) {
      const dup = join(this.dir, `f-${String(this.frame).padStart(4, "0")}.png`)
      await writeFile(dup, buf)
      this.frame += 1
    }
  }

  async waitAndCapture(ms, intervalMs = 95) {
    const steps = Math.max(1, Math.round(ms / intervalMs))
    for (let i = 0; i < steps; i += 1) {
      await this.page.waitForTimeout(intervalMs)
      await this.snap(1)
    }
  }

  async glideAndClick(selector, holdAfterMs = 520) {
    const box = await this.page.locator(selector).first().boundingBox()
    assert.ok(box, `Missing target for GIF glide: ${selector}`)
    const tx = box.x + box.width * 0.52
    const ty = box.y + box.height * 0.54
    await this.page.evaluate(({ x, y }) => window.__staxMoveCursor?.(x, y), { x: tx, y: ty })
    await this.waitAndCapture(280, 90)
    await this.page.evaluate(({ x, y }) => window.__staxPulseClick?.(x, y), { x: tx, y: ty })
    await this.page.locator(selector).first().click()
    await this.snap(1)
    await this.waitAndCapture(holdAfterMs, 95)
  }

  encode(outGifPath, fps = 10, width = 940) {
    const palette = join(this.dir, "palette.png")
    const inputPattern = join(this.dir, "f-%04d.png")
    execFileSync("ffmpeg", [
      "-y",
      "-framerate",
      String(fps),
      "-i",
      inputPattern,
      "-vf",
      `scale=${width}:-1:flags=lanczos,palettegen=max_colors=192:stats_mode=diff`,
      palette,
    ], { stdio: "pipe" })
    execFileSync("ffmpeg", [
      "-y",
      "-framerate",
      String(fps),
      "-i",
      inputPattern,
      "-i",
      palette,
      "-lavfi",
      `scale=${width}:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
      "-loop",
      "0",
      outGifPath,
    ], { stdio: "pipe" })
  }
}

const server = await startStaticServer(distDir)
const browser = await chromium.launch({ headless: true })

try {
  // =========================================================================
  // PART 1: Capture 15 Crisp 2x Retina Product Screenshots (Paper + Night + Mobile)
  // =========================================================================
  const parkAndShot = async (p, filename) => {
    await p.mouse.move(2, 2)
    await p.waitForTimeout(220)
    await p.screenshot({ path: join(outDir, filename) })
  }

  const shotCtx = await browser.newContext({
    viewport: { width: 1120, height: 720 },
    deviceScaleFactor: 2,
    colorScheme: "light",
    reducedMotion: "reduce",
  })
  const page = await shotCtx.newPage()
  await page.goto(server.url, { waitUntil: "networkidle" })
  await page.locator(".stax-shell").waitFor()
  await page.waitForFunction(() => document.querySelector(".stax-shell")?.getAttribute("data-integrity") === "verified")

  await parkAndShot(page, "shot-second0-paper.png")

  // Second 0 Night
  await page.locator('input[name="composer"]').fill("/theme")
  await page.keyboard.press("Enter")
  await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
  await parkAndShot(page, "shot-second0-night.png")

  // Switch back to Paper for JIT journey
  await page.locator('input[name="composer"]').fill("/theme")
  await page.keyboard.press("Enter")
  await page.locator('.stax-shell[data-theme="paper-light"]').waitFor()

  // Shot: JIT Choice
  await page.locator("[data-start-practice]").click()
  await page.locator("[data-swap-choice]").waitFor()
  await parkAndShot(page, "shot-jit-choice.png")

  // Shot: Custom JIT Swap with Source code open
  await page.locator("[data-build-custom-swap]").click()
  await page.locator('[data-frame-id="custom-swap-main"]').waitFor()
  await page.locator('[data-preset-eth="0.25"]').click()
  await page.locator('[data-slippage-bps="100"]').click()
  await page.locator('[data-toggle-source="custom-swap-main"]').click()
  await page.locator("[data-custom-source]").waitFor()
  await parkAndShot(page, "shot-jit-source.png")

  // Hide source -> Obsidian Night Custom Swap
  await page.locator('[data-toggle-source="custom-swap-main"]').click()
  await page.locator('input[name="composer"]').fill("/theme")
  await page.keyboard.press("Enter")
  await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
  await parkAndShot(page, "shot-night-custom.png")

  // Back to Paper -> Approval Preview Sheet (with inline trace expanded)
  await page.locator('input[name="composer"]').fill("/theme")
  await page.keyboard.press("Enter")
  await page.locator('.stax-shell[data-theme="paper-light"]').waitFor()
  await page.locator("[data-preview-swap]").click()
  await page.locator(".stax-wallet-drawer").waitFor()
  await parkAndShot(page, "shot-approval-preview.png")

  // Approve -> Local Testnet Sheet
  await page.keyboard.press("Enter")
  await page.locator("text=Same as the preview.").waitFor()
  await page.locator("[data-network-chip]").click()
  await page.locator('[data-composer-sheet="network"]').waitFor()
  await parkAndShot(page, "shot-local-testnet.png")
  await page.locator("[data-close-network-sheet]").click()

  // Save + Make Shareable -> Sealed Gold Proof Line + Share URL
  await page.locator('[data-rec-action="save"]').click()
  await page.locator("[data-save-app-name]").fill("wills-swap")
  await page.keyboard.press("Enter")
  await page.locator('text=Saved "wills-swap" to this computer.').waitFor()
  await page.locator('[data-rec-action="share"]').click()
  await page.keyboard.press("Enter")
  await page.locator("[data-share-url]").waitFor()
  const validShareUrl = await page.locator("[data-share-url]").innerText()
  await page.evaluate(() => window.scrollTo(0, 120))
  await parkAndShot(page, "shot-sealed-shareable.png")

  // Risky Unlimited Approval Refusal Sheet
  await page.locator('[data-rec-action="risk"]').click()
  await page.locator("[data-risk-warning]").waitFor()
  await parkAndShot(page, "shot-risk-refusal.png")
  await page.keyboard.press("Enter")

  // Creator BYOA MCP in Obsidian Night
  await page.locator('[data-rec-action="build"]').click()
  await page.locator("[data-mcp-command]").waitFor()
  await page.locator('input[name="composer"]').fill("/theme")
  await page.keyboard.press("Enter")
  await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
  await parkAndShot(page, "shot-creator-mcp-night.png")

  // Transaction Simulator Studio v2 (Paper + Obsidian Night, fresh page)
  const simPage = await shotCtx.newPage()
  await simPage.goto(server.url, { waitUntil: "networkidle" })
  await simPage.locator('input[name="composer"]').fill("/simulate")
  await simPage.keyboard.press("Enter")
  await simPage.locator('.stax-frame-shell[data-kind="simulator"] button:has-text("Expand")').click()
  await simPage.locator('[data-frame="call-0"]').waitFor()
  await simPage.locator('[data-frame="call-0"]').click()
  await parkAndShot(simPage, "shot-simulator-trace.png")
  await simPage.locator("[data-theme-toggle]").click()
  await simPage.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
  await parkAndShot(simPage, "shot-simulator-night.png")
  await simPage.close()

  // Published Verified Swap 1.4.0 (fresh page)
  const pubPage = await shotCtx.newPage()
  await pubPage.goto(server.url, { waitUntil: "networkidle" })
  await pubPage.locator("[data-start-practice]").click()
  await pubPage.locator("[data-install-published-swap]").click()
  await pubPage.locator('[data-frame-id="swap-main"][data-verified-chain="true"]').waitFor()
  await parkAndShot(pubPage, "shot-published-swap.png")
  await pubPage.close()

  // Hard-Fail Tampered Share Link Block (fresh page)
  const tamperPage = await shotCtx.newPage()
  await tamperPage.goto(validShareUrl.replace("slippage=100", "slippage=10"), { waitUntil: "networkidle" })
  await tamperPage.locator(".stax-integrity-block").waitFor()
  await parkAndShot(tamperPage, "shot-tamper-blocked.png")
  await tamperPage.close()

  await shotCtx.close()

  // Mobile 390px Screenshot (2x Retina)
  const mobCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    colorScheme: "light",
    reducedMotion: "reduce",
  })
  const mobPage = await mobCtx.newPage()
  await mobPage.goto(server.url, { waitUntil: "networkidle" })
  await mobPage.locator("[data-start-practice]").click()
  await mobPage.locator("[data-build-custom-swap]").click()
  await mobPage.locator('[data-frame-id="custom-swap-main"]').waitFor()
  await parkAndShot(mobPage, "shot-mobile-390.png")
  await mobCtx.close()

  console.log("Captured 15 crisp 2x Retina screenshots into apps/site/public/media/")

  // =========================================================================
  // PART 2: Record 5 Studio-Grade Real Animated GIFs (Live Animations + Cursor)
  // =========================================================================
  async function recordGif(filename, fn) {
    const tmpFrames = await mkdtemp(join(tmpdir(), "stax-gif-"))
    const ctx = await browser.newContext({
      viewport: { width: 1000, height: 640 },
      deviceScaleFactor: 1.5,
      colorScheme: "light",
      reducedMotion: "no-preference",
    })
    await ctx.addInitScript(CURSOR_INIT_SCRIPT)
    const p = await ctx.newPage()
    const rec = new GifRecorder(p, tmpFrames)
    try {
      await fn(p, rec)
      const dest = join(outDir, filename)
      rec.encode(dest, 10, 920)
      console.log(`Encoded ${filename} (${rec.frame} frames)`)
    } finally {
      await ctx.close()
      await rm(tmpFrames, { recursive: true, force: true })
    }
  }

  // GIF 1: Ask to Swap -> Build Custom JIT -> Presets & Slippage -> Preview -> "Same as the preview."
  await recordGif("jit-swap-flow.gif", async (p, rec) => {
    await p.goto(server.url, { waitUntil: "networkidle" })
    await p.locator(".stax-shell").waitFor()
    await rec.waitAndCapture(550, 95)
    await rec.glideAndClick("[data-start-practice]", 700)
    await rec.glideAndClick("[data-build-custom-swap]", 700)
    await rec.glideAndClick('[data-preset-eth="0.25"]', 420)
    await rec.glideAndClick('[data-slippage-bps="100"]', 450)
    await rec.glideAndClick("[data-preview-swap]", 850)
    await rec.glideAndClick("[data-approve-tx]", 1100)
  })

  // GIF 2: Save & Name Custom JIT App -> Make Shareable -> Animated Gold Proof Line + Copy Link
  await recordGif("save-and-share-seal.gif", async (p, rec) => {
    await p.goto(server.url, { waitUntil: "networkidle" })
    await p.locator("[data-start-practice]").click()
    await p.locator("[data-build-custom-swap]").click()
    await p.locator('[data-preset-eth="0.25"]').click()
    await p.locator("[data-preview-swap]").click()
    await p.locator("[data-approve-tx]").click()
    await p.locator("text=Same as the preview.").waitFor()
    await rec.snap(5)

    await rec.glideAndClick('[data-rec-action="save"]', 520)
    const nameInput = p.locator("[data-save-app-name]")
    await nameInput.fill("")
    for (const ch of "wills-swap") {
      await nameInput.type(ch)
      await p.waitForTimeout(55)
      await rec.snap(1)
    }
    await rec.waitAndCapture(250, 95)
    await rec.glideAndClick("[data-confirm-save-app]", 700)
    await rec.glideAndClick('[data-rec-action="share"]', 520)
    await rec.glideAndClick("[data-confirm-share-app]", 900)
    await rec.glideAndClick("[data-copy-share-link]", 900)
  })

  // GIF 3: Built-In Local Testnet -> +1 Test ETH Faucet -> Base Real Funds Switch -> Reset Fork
  await recordGif("local-testnet-sandbox.gif", async (p, rec) => {
    await p.goto(server.url, { waitUntil: "networkidle" })
    await p.locator("[data-start-practice]").click()
    await p.locator("[data-build-custom-swap]").click()
    await p.locator('[data-preset-eth="0.25"]').click()
    await p.locator("[data-preview-swap]").click()
    await p.locator("[data-approve-tx]").click()
    await p.locator("text=Same as the preview.").waitFor()
    await rec.snap(5)

    await rec.glideAndClick("[data-network-chip]", 650)
    await rec.glideAndClick("[data-testnet-faucet]", 700)
    await rec.glideAndClick('[data-select-network="base"]', 750)
    await rec.glideAndClick("[data-switch-to-testnet]", 650)
    await rec.glideAndClick("[data-testnet-reset]", 850)
    await rec.glideAndClick("[data-close-network-sheet]", 600)
  })

  // GIF 4: Refuse Risky Unlimited Approval + 1-Byte Tamper Hard-Fail Block
  await recordGif("tamper-and-refuse.gif", async (p, rec) => {
    await p.goto(server.url, { waitUntil: "networkidle" })
    await p.locator("[data-start-practice]").click()
    await p.locator("[data-install-published-swap]").click()
    await p.locator('[data-frame-id="swap-main"]').waitFor()
    await p.locator('input[name="composer"]').fill("/refuse")
    await p.keyboard.press("Enter")
    await p.locator("[data-risk-warning]").waitFor()
    await rec.waitAndCapture(900, 95)
    await rec.glideAndClick("[data-cancel-tx]", 950)

    // Jump to tampered share link -> instant fail-closed protection
    await p.goto(validShareUrl.replace("slippage=100", "slippage=10"), { waitUntil: "networkidle" })
    await p.locator(".stax-integrity-block").waitFor()
    await rec.waitAndCapture(1300, 95)
  })

  // GIF 5: Obsidian Night + Zero-Remount Expand ⌘E + Creator Mode BYOA MCP
  await recordGif("night-expand-byoa.gif", async (p, rec) => {
    await p.goto(`${server.url}/#theme=dark`, { waitUntil: "networkidle" })
    await p.locator(".stax-shell").waitFor()
    await p.locator("[data-start-practice]").click()
    await p.locator("[data-build-custom-swap]").click()
    await p.locator('[data-frame-id="custom-swap-main"]').waitFor()
    await rec.waitAndCapture(600, 95)
    await rec.glideAndClick('[data-maximize-btn="custom-swap-main"]', 850)
    await rec.glideAndClick('[data-maximize-btn="custom-swap-main"]', 650)
    await p.locator('input[name="composer"]').fill("/build")
    await p.keyboard.press("Enter")
    await p.locator("[data-mcp-command]").waitFor()
    await rec.waitAndCapture(650, 95)
    await rec.glideAndClick('.stax-client-tab:has-text("Codex")', 450)
    await rec.glideAndClick('.stax-client-tab:has-text("Antigravity")', 450)
    await rec.glideAndClick("[data-copy-mcp]", 900)
  })

  // GIF 6: Transaction Simulator Studio v2 (6-frame V3 trace -> Storage Raw keccak256 -> Low gas OOG autopsy -> 1-click fix)
  await recordGif("simulator-studio-trace.gif", async (p, rec) => {
    await p.goto(server.url, { waitUntil: "networkidle" })
    await p.locator('input[name="composer"]').fill("/simulate")
    await p.keyboard.press("Enter")
    await p.locator('.stax-frame-shell[data-kind="simulator"] button:has-text("Expand")').click()
    await p.locator('[data-frame="call-0"]').waitFor()
    await rec.waitAndCapture(600, 95)
    await rec.glideAndClick('[data-frame="call-0"]', 550)
    await rec.glideAndClick('[data-trace-tab="storage"]', 550)
    await rec.glideAndClick('[data-raw-toggle="raw"]', 650)
    await rec.glideAndClick('[data-raw-toggle="decoded"]', 350)
    await rec.glideAndClick('[data-trace-tab="calldata"]', 600)
    await rec.glideAndClick('[data-whatif="oog"]', 750)
    await rec.glideAndClick("[data-apply-revert-fix]", 900)
  })
} finally {
  await browser.close()
  await server.close()
}
