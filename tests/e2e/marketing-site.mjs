// Real Chromium SRI, interactive workbench, and visual audit E2E suite for @stax/site (apps/site/dist/).
// Usage: node tests/e2e/marketing-site.mjs [--screenshots /path/to/dir]
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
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
      // try next
    }
  }
  throw new Error("Playwright Chromium module not found.")
}

const { chromium } = await loadPlaywright()
const dist = fileURLToPath(new URL("../../apps/site/dist/", import.meta.url))
assert.ok(existsSync(join(dist, "index.html")), "Run `bun run build:site` first")

const shotIdx = process.argv.indexOf("--screenshots")
const shotDir = shotIdx >= 0 ? process.argv[shotIdx + 1] : null
if (shotDir) await mkdir(shotDir, { recursive: true })

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
  try {
    if (pathname.includes("..")) throw new Error("Forbidden")
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
    const body = await readFile(join(dist, rel))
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
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const url = `http://127.0.0.1:${server.address().port}`

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
})
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" })
  const page = await ctx.newPage()
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text())
  })

  await page.goto(url, { waitUntil: "networkidle" })
  await page.locator(".folio-page").waitFor()

  // 1. Every script/style carries sha384 SRI pin
  const unpinned = await page.evaluate(() =>
    [...document.querySelectorAll('script[src], link[rel="stylesheet"]')].filter(
      (el) => !el.integrity || !el.integrity.startsWith("sha384-"),
    ).length,
  )
  assert.equal(unpinned, 0, "all site scripts/styles must carry sha384 SRI integrity pins")

  // 2. Zero horizontal overflow at 1440px and zero broken visible images
  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(overflowDesktop, false, "zero horizontal overflow at 1440px")
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-01-hero-paper.png") })

  // 3. Paper -> Night light-table toggle swaps page theme AND hero screenshot in lockstep
  await page.locator('[data-theme-pick="paper-dark"]').click()
  assert.equal(await page.locator(".folio-page").getAttribute("data-theme"), "paper-dark")
  assert.match(await page.locator("[data-hero-main-img]").getAttribute("src"), /shot-second0-night\.png/)
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-01-hero-night.png") })
  await page.locator('[data-theme-pick="paper-light"]').click()

  // 4. Specimen Theater (6 real WebM/MP4 video reels via keyboard 2 & 6)
  await page.locator("#theater").scrollIntoViewIfNeeded()
  await page.keyboard.press("2")
  assert.match(await page.locator("[data-theater-webm]").getAttribute("src"), /save-and-share-seal\.webm/)
  assert.equal(await page.locator("[data-theater-plate]").getAttribute("data-sealed"), "true")
  await page.waitForFunction(() => {
    const v = document.querySelector("[data-theater-video]")
    return Boolean(v && v.readyState >= 2)
  })
  await page.keyboard.press("6")
  assert.match(await page.locator("[data-theater-webm]").getAttribute("src"), /simulator-studio-trace\.webm/)
  await page.keyboard.press("2")
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-02-theater.png") })

  // 5. How Apps Work sticky spread
  await page.locator("#how-apps-work").scrollIntoViewIfNeeded()
  await page.locator('[data-story-idx="1"]').click()
  assert.match(await page.locator("[data-story-primary-img]").getAttribute("src"), /shot-approval-preview\.png/)
  await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll("#how-apps-work img")]
    await Promise.all(imgs.map((img) => (img.complete ? img.decode().catch(() => {}) : new Promise((r) => { img.addEventListener("load", () => r(), { once: true }); img.addEventListener("error", () => r(), { once: true }) }))))
  })
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-03-story.png") })

  // 6. Live 1-Byte SHA-384 Tamper Lab (real WebCrypto!)
  await page.locator("#tamper-lab").scrollIntoViewIfNeeded()
  const cleanHash = await page.locator("[data-expected-hash]").innerText()
  assert.ok(cleanHash.startsWith("sha384-"), "expected clean hash must be real SHA-384")
  assert.equal(await page.locator("[data-computed-hash]").innerText(), cleanHash)
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-04-tamper-clean.png") })

  await page.locator('[data-mutate="slippage"]').click()
  await page.waitForFunction(
    (expected) => document.querySelector("[data-computed-hash]")?.textContent !== expected,
    cleanHash,
  )
  assert.match(await page.locator("[data-tamper-status-text]").innerText(), /MISMATCH DETECTED/)
  assert.equal(await page.locator("[data-tamper-plate]").getAttribute("data-blocked"), "true")
  assert.match(await page.locator("[data-tamper-img]").getAttribute("src"), /shot-tamper-blocked\.png/)
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-04-tamper-blocked.png") })

  await page.locator("[data-tamper-restore]").click()
  await page.waitForFunction(
    (expected) => document.querySelector("[data-computed-hash]")?.textContent === expected,
    cleanHash,
  )
  assert.equal(await page.locator("[data-tamper-plate]").getAttribute("data-sealed"), "true")

  // 7. Local Testnet + Verification Ledger
  await page.locator("#testnet-specs").scrollIntoViewIfNeeded()
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-05-specs.png") })

  // 8. Full-Bleed Obsidian Darkroom BYOA MCP
  await page.locator("#creator-mcp").scrollIntoViewIfNeeded()
  await page.locator('[data-mcp-idx="1"]').click()
  const command = page.locator("[data-mcp-cmd]")
  const copy = page.locator("[data-copy-mcp]")
  const label = page.locator("[data-copy-mcp-label]")
  assert.match(await command.innerText(), /codex mcp add stax -- bun --cwd/)
  // Exercise denial, a delayed write and success without touching the system clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new DOMException("Denied", "NotAllowedError") } },
    })
  })
  await copy.click()
  assert.match(await label.innerText(), /Copy failed/)
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise((resolve) => {
      document.addEventListener("finish-copy", () => resolve(), { once: true })
    })
  })
  await copy.click()
  assert.match(await label.innerText(), /Copying/)
  await page.locator('[data-mcp-idx="2"]').click()
  await page.evaluate(() => document.dispatchEvent(new Event("finish-copy")))
  assert.equal(await label.innerText(), "Copy MCP config JSON")
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (value) => { document.body.dataset.copied = value }
  })
  await copy.click()
  assert.equal(await label.innerText(), "Copied")
  const copied = await page.locator("body").getAttribute("data-copied")
  assert.equal(copied, await command.textContent())
  assert.deepEqual(JSON.parse(copied).mcpServers.stax.args, ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"])
  await page.locator('[data-mcp-idx="1"]').click()
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-06-darkroom.png") })

  // 9. Contact Sheet (15 plates) + O(1) Filter + Lightbox Loupe
  await page.locator("#contact-sheet").scrollIntoViewIfNeeded()
  assert.equal(await page.locator(".contact-card:visible").count(), 15)
  await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll("#contact-sheet img")]
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? img.decode().catch(() => {})
          : new Promise((r) => {
              img.addEventListener("load", () => r(), { once: true })
              img.addEventListener("error", () => r(), { once: true })
            }),
      ),
    )
  })
  if (shotDir) await page.screenshot({ path: join(shotDir, "site-07-contact-sheet.png") })

  await page.locator('[data-filter="security"]').click()
  assert.equal(await page.locator(".contact-card:visible").count(), 4)
  await page.locator('[data-filter="all"]').click()

  await page.locator('[data-figure-id="fig-07"]').click()
  await page.locator("[data-lightbox]").waitFor({ state: "visible" })
  await page.locator("[data-lb-zoom]").click()
  assert.equal(await page.locator("[data-lb-stage]").getAttribute("data-zoom"), "2x")
  await page.keyboard.press("Escape")
  await page.locator("[data-lightbox]").waitFor({ state: "hidden" })

  // Verify ALL loaded images have non-zero naturalWidth
  const brokenImages = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((img) => img.offsetParent !== null && (!img.complete || img.naturalWidth === 0))
      .map((img) => img.src),
  )
  assert.deepEqual(brokenImages, [], `broken images found: ${brokenImages.join(", ")}`)
  assert.deepEqual(errors, [], `console/page errors: ${errors.join("; ")}`)
  await ctx.close()

  // 10. Mobile 390x844 responsive check
  const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" })
  const mobPage = await mobCtx.newPage()
  await mobPage.goto(url, { waitUntil: "networkidle" })
  await mobPage.locator(".folio-page").waitFor()
  const overflowMobile = await mobPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(overflowMobile, false, "zero horizontal overflow at 390px mobile")
  if (shotDir) await mobPage.screenshot({ path: join(shotDir, "site-08-mobile-390.png") })
  await mobCtx.close()

  console.log("PASS Stax Marketing Site Chromium SRI + Interactive + Visual E2E (10 checks)")
} finally {
  await browser.close()
  server.close()
}
