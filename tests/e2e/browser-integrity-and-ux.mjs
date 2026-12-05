// Real Chromium SRI tamper + keyboard-first @effect/ui E2E suite against Vite-built apps/host/dist/.
// Run after `bun run build:host`:
//   node tests/e2e/browser-integrity-and-ux.mjs
// Optional screenshot capture:
//   node tests/e2e/browser-integrity-and-ux.mjs --screenshots /tmp/stax-host-shots
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "@playwright/test",
    "/Users/williamcory/smithers/node_modules/playwright/index.mjs",
    "/Users/williamcory/tevm-games/node_modules/playwright/index.mjs",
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
  throw new Error("Playwright Chromium module not found. Set PLAYWRIGHT_MODULE or install playwright.")
}

const { chromium } = await loadPlaywright()
const dist = fileURLToPath(new URL("../../apps/host/dist/", import.meta.url))
assert.ok(existsSync(join(dist, "index.html")), "apps/host/dist/index.html missing; run `bun run build:host` first")

const shotFlagIdx = process.argv.indexOf("--screenshots")
const shotDir = shotFlagIdx >= 0 ? process.argv[shotFlagIdx + 1] : null
if (shotDir) await mkdir(shotDir, { recursive: true })

const builtHtml = await readFile(join(dist, "index.html"), "utf8")
const entryMatch = /<script type="module"[^>]* src="([^"]+)"/.exec(builtHtml)
const cssMatch = /<link rel="stylesheet"[^>]* href="([^"]+)"/.exec(builtHtml)
assert.ok(entryMatch?.[1], "sealed index.html must contain module entry script")
assert.ok(cssMatch?.[1], "sealed index.html must contain stylesheet link")
const entryPath = entryMatch[1]
const cssPath = cssMatch[1]

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
}

async function serveDir(directory) {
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

const browser = await chromium.launch({ headless: true })
const passed = []

async function runScenario(
  name,
  tamperFn,
  checkFn,
  options = { viewport: { width: 1280, height: 860 }, colorScheme: "light" },
) {
  const dir = await mkdtemp(join(tmpdir(), "stax-e2e-"))
  await cp(dist, dir, { recursive: true })
  await tamperFn((relPath) => join(dir, relPath.replace(/^\/+/, "")))
  const server = await serveDir(dir)
  const context = await browser.newContext({
    viewport: options.viewport,
    colorScheme: options.colorScheme,
    reducedMotion: "reduce",
  })
  try {
    const page = await context.newPage()
    await checkFn({ page, url: server.url })
    passed.push(name)
  } catch (err) {
    err.message = `[${name}] ${err.message}`
    throw err
  } finally {
    await context.close()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

const BANNED_SECOND_ZERO = [
  "SRI",
  "SHA",
  "hash",
  "digest",
  "fork",
  "ZEVM",
  "EVM",
  "RPC",
  "MCP",
  "EIP",
  "on-chain",
  "trustless",
  "dApp",
  "gas",
  "simulate",
  "verified",
  "Base",
]

try {
  // 1. Clean sealed build + Second-0 calm invariant + real WebCrypto SHA-384 host seal verification
  await runScenario(
    "Second-0 calm (Paper + Night), zero banned jargon, and real WebCrypto SRI seal check",
    async () => {},
    async ({ page, url }) => {
      const consoleErrors = []
      const pageErrors = []
      page.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text())
      })
      page.on("pageerror", (e) => pageErrors.push(e.message))

      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-shell").waitFor()

      // Every script[src] and link[rel="stylesheet"] carries sha384 SRI pin
      const unpinned = await page.evaluate(() =>
        [...document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]')]
          .filter((el) => !el.integrity || !el.integrity.startsWith("sha384-"))
          .map((el) => el.outerHTML),
      )
      assert.deepEqual(unpinned, [], "every script and stylesheet must carry a sha384 SRI integrity pin")

      // Real WebCrypto verification transitions data-integrity from idle -> verified
      await page.waitForFunction(
        () => document.querySelector(".stax-shell")?.getAttribute("data-integrity") === "verified",
        null,
        { timeout: 5000 },
      )

      // Zero banned words on Second 0, zero false gold Proof Line, exactly 1 main, zero overflow
      const check = await page.evaluate((banned) => {
        const text = document.body.innerText
        const foundBanned = banned.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(text))
        const focusables = document.querySelectorAll("button, input, a").length
        return {
          foundBanned,
          focusables,
          goldFrames: document.querySelectorAll('[data-verified-chain="true"]').length,
          mains: document.querySelectorAll("main").length,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          activeTag: document.activeElement?.getAttribute("name"),
        }
      }, BANNED_SECOND_ZERO)

      assert.deepEqual(check.foundBanned, [], `banned jargon on Second 0: ${check.foundBanned.join(", ")}`)
      assert.equal(check.focusables, 3, "Second 0 must have exactly 3 controls (wordmark, Start, composer)")
      assert.equal(check.goldFrames, 0, "no gold Proof Line without a real Base app read")
      assert.equal(check.mains, 1, "exactly one <main> landmark")
      assert.equal(check.overflow, false, "zero horizontal overflow at 1280px")
      assert.equal(check.activeTag, "composer", "composer holds initial focus at Second 0")
      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join("; ")}`)
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`)

      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-second0-paper.png") })

      // Switch to Night via unified /theme command on Second 0
      await page.locator('input[name="composer"]').fill("/theme")
      await page.keyboard.press("Enter")
      await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-second0-night.png") })
    },
  )

  // 2. Real Chromium SRI refusal on 1-byte mutated JS entry bundle
  await runScenario(
    "Chromium SRI blocks 1-byte mutated JS bundle",
    async (file) => {
      await appendFile(file(entryPath), "\n;globalThis.__staxTampered = true;\n")
    },
    async ({ page, url }) => {
      const sriConsole = page.waitForEvent("console", (m) => /integrity/i.test(m.text()), { timeout: 5000 })
      await page.goto(url, { waitUntil: "load" })
      await sriConsole
      const ran = await page.evaluate(() => globalThis.__staxTampered === true)
      assert.equal(ran, false, "tampered JS bundle MUST NOT execute")
      assert.equal(await page.locator(".stax-shell").count(), 0, "host UI MUST NOT mount from tampered JS")
      assert.equal(await page.locator("[data-sri-boot-guard]").count(), 1, "boot guard remains visible")
    },
  )

  // 3. Real Chromium SRI refusal on 1-byte mutated CSS stylesheet
  await runScenario(
    "Chromium SRI blocks 1-byte mutated CSS stylesheet",
    async (file) => {
      await appendFile(file(cssPath), "\nbody { background: rgb(255, 0, 255) !important; }\n")
    },
    async ({ page, url }) => {
      const sriConsole = page.waitForEvent("console", (m) => /integrity/i.test(m.text()), { timeout: 5000 })
      await page.goto(url, { waitUntil: "load" })
      await sriConsole
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
      assert.notEqual(bg, "rgb(255, 0, 255)", "tampered CSS stylesheet MUST NOT apply")
    },
  )

  // 4. Runtime WebCrypto manifest mismatch triggers hard-fail block with zero bypass
  await runScenario(
    "Runtime manifest digest mismatch triggers hard-fail block with zero bypass",
    async (file) => {
      const manifest = JSON.parse(await readFile(file("/stax.json"), "utf8"))
      manifest.resources["/index.html"] = "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
      await writeFile(file("/stax.json"), JSON.stringify(manifest))
    },
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-integrity-block").waitFor({ timeout: 5000 })
      const text = await page.locator(".stax-integrity-block").innerText()
      assert.match(text, /Stax did not open this release/)
      assert.match(text, /Nothing ran/)
      assert.equal(await page.locator("text=/continue anyway/i").count(), 0, "zero click-through bypass allowed")
    },
  )

  // 5. Full keyboard-first 60-second Aha flow (Real StaxNode -> Same as preview -> True Zero-Remount Expand -> Refuse risky approval -> Creator BYOA MCP)
  await runScenario(
    "Full keyboard-first 60s Aha flow, real StaxNode swap, true zero-remount Expand, risky refuse, and Creator BYOA",
    async () => {},
    async ({ page, url }) => {
      const pageErrors = []
      page.on("pageerror", (e) => pageErrors.push(e.message))

      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-shell").waitFor()

      // Beat 1: Press Enter on empty focused composer -> opens practice Swap
      await page.keyboard.press("Enter")
      await page.locator('[data-frame-id="swap-main"]').waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-swap-embedded.png") })

      // Change amount to 0.25 -> live real constant-product pool quote updates
      await page.locator("[data-swap-input]").fill("0.25")
      const quote025 = await page.locator("[data-swap-quote]").innerText()
      assert.ok(Number(quote025) > 700, `expected > 700 USDC quote for 0.25 ETH, got ${quote025}`)

      // Beat 2: Preview -> real StaxNode.simulateBeforeSign opens composer-slot Approval Sheet
      await page.locator("[data-preview-swap]").click()
      await page.locator(".stax-approval-sheet").waitFor()
      assert.equal(await page.locator("[data-preview-pay]").innerText(), "0.25 ETH")
      assert.equal(await page.locator("[data-preview-receive]").innerText(), `${quote025} USDC`)
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-approval-slot.png") })

      // Beat 3: Press Enter -> real WalletService.signTransaction settles and prints "Same as the preview."
      await page.keyboard.press("Enter")
      await page.locator(".stax-approval-sheet").waitFor({ state: "detached" })
      await page.locator("text=Same as the preview.").waitFor()
      assert.equal(await page.locator("[data-wallet-chip]").innerText(), "Practice")
      assert.equal(await page.locator("[data-eth-balance]").innerText(), "0.75 available")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-receipt-and-next.png") })

      // True Zero-Remount Expand (verify EXACT DOM node identity elBefore === elAfter!)
      await page.evaluate(() => {
        window.__swapNodeBefore = document.querySelector('[data-mount-key="mount:swap-main"]')
        window.__swapInputBefore = document.querySelector("[data-swap-input]")
      })
      await page.locator('[data-maximize-btn="swap-main"]').click()
      assert.equal(await page.locator('[data-frame-id="swap-main"]').getAttribute("data-maximized"), "true")
      const sameNodeExpanded = await page.evaluate(
        () =>
          window.__swapNodeBefore === document.querySelector('[data-mount-key="mount:swap-main"]') &&
          window.__swapInputBefore === document.querySelector("[data-swap-input]"),
      )
      assert.equal(sameNodeExpanded, true, "Maximize MUST promote the exact same DOM node without remounting")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-expanded-stage.png") })

      // Escape minimizes back to chat with identical DOM node preserved
      await page.keyboard.press("Escape")
      assert.equal(await page.locator('[data-frame-id="swap-main"]').getAttribute("data-maximized"), "false")
      const sameNodeMinimized = await page.evaluate(
        () => window.__swapNodeBefore === document.querySelector('[data-mount-key="mount:swap-main"]'),
      )
      assert.equal(sameNodeMinimized, true, "Minimize MUST preserve the exact same DOM node")

      // Beat 4: Risky approval protection beat -> Enter cancels cleanly!
      await page.locator('[data-rec-action="risk"]').click()
      await page.locator("[data-risk-warning]").waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-risky-approval.png") })
      await page.keyboard.press("Enter")
      await page.locator("text=Refused. Nothing changed.").waitFor()

      // Honest freeform response when no agent is connected
      await page.locator('input[name="composer"]').fill("what is ethereum")
      await page.keyboard.press("Enter")
      await page.locator("text=No agent is connected").waitFor()

      // Beat 5: Creator Mode BYOA MCP + local tip-jar starter
      await page.locator('[data-rec-action="build"]').click()
      await page.locator("[data-mcp-command]").waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-creator-mcp.png") })
      await page.locator("[data-copy-mcp]").click()
      assert.match(await page.locator("[data-mcp-status]").innerText(), /Waiting for your agent/)
      await page.locator("[data-create-tip-jar]").click()
      await page.locator('[data-frame-id="tip-jar-main"]').waitFor()

      // Unified `/` command menu -> /theme switches to Night
      await page.locator('input[name="composer"]').fill("/theme")
      await page.keyboard.press("Enter")
      assert.equal(await page.locator(".stax-shell").getAttribute("data-theme"), "paper-dark")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-night-creator.png") })

      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`)
    },
  )

  // 6. Mobile 390x844 responsive check (Second 0 + active swap, zero horizontal overflow)
  await runScenario(
    "Mobile 390x844 responsive Second-0 and active Swap with zero horizontal overflow",
    async () => {},
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-shell").waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false,
        "zero horizontal overflow on Second 0 at 390px",
      )
      await page.locator("[data-start-practice]").click()
      await page.locator('[data-frame-id="swap-main"]').waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false,
        "zero horizontal overflow on Swap at 390px",
      )
      if (shotDir) await page.screenshot({ path: join(shotDir, "v3-mobile-390.png") })
    },
    { viewport: { width: 390, height: 844 }, colorScheme: "light" },
  )

  console.log(`PASS Stax Chromium SRI + E2E (${passed.length} scenarios): ${passed.join(" | ")}`)
} finally {
  await browser.close()
}
