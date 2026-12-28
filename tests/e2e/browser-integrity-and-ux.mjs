// Real Chromium SRI tamper + JIT app builder + keyboard-first @effect/ui E2E suite against apps/host/dist/.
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
const viewsPath = /"(\/assets\/interactive-view-[^"]+\.js)":"sha384-/.exec(builtHtml)?.[1]
assert.ok(viewsPath, "the deferred controls must be pinned by the integrity import map")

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
      reducedMotion: options.reducedMotion ?? "reduce",
    })
  try {
    const page = await context.newPage()
    await checkFn({ page, context, url: server.url })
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

      const unpinned = await page.evaluate(() =>
        [...document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]')]
          .filter((el) => !el.integrity || !el.integrity.startsWith("sha384-"))
          .map((el) => el.outerHTML),
      )
      assert.deepEqual(unpinned, [], "every script and stylesheet must carry a sha384 SRI integrity pin")

      await page.waitForFunction(
        () => document.querySelector(".stax-shell")?.getAttribute("data-integrity") === "verified",
        null,
        { timeout: 5000 },
      )

      const check = await page.evaluate((banned) => {
        const text = document.body.innerText
        const foundBanned = banned.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(text))
        const focusables = document.querySelectorAll("button, input, a").length
        return {
          foundBanned,
          focusables,
          primaryBtns: document.querySelectorAll(".stax-primary-btn").length,
          goldFrames: document.querySelectorAll('[data-verified-chain="true"]').length,
          mains: document.querySelectorAll("main").length,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          activeTag: document.activeElement?.getAttribute("name"),
        }
      }, BANNED_SECOND_ZERO)

      assert.deepEqual(check.foundBanned, [], `banned jargon on Second 0: ${check.foundBanned.join(", ")}`)
      assert.equal(check.focusables, 3, "Second 0 must have exactly 3 controls (wordmark, Ask to swap, composer)")
      assert.equal(check.primaryBtns, 1, "Second 0 must have exactly 1 solid-ink primary button")
      assert.equal(check.goldFrames, 0, "no gold Proof Line before any verified app is opened")
      assert.equal(check.mains, 1, "exactly one <main> landmark")
      assert.equal(check.overflow, false, "zero horizontal overflow at 1280px")
      assert.equal(check.activeTag, "composer", "composer holds initial focus at Second 0")
      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join("; ")}`)
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`)

      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-second0-paper.png") })

      await page.locator('input[name="composer"]').fill("/theme")
      await page.keyboard.press("Enter")
      await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-second0-night.png") })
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

  await runScenario(
    "Cold commands stay cancellable and Network retains focus while deferred controls load",
    async () => {},
    async ({ page, url }) => {
      const chunk = Promise.withResolvers()
      await page.route(url + viewsPath, async (route) => {
        await chunk.promise
        await route.continue()
      })
      try {
        await page.goto(url, { waitUntil: "domcontentloaded" })
        const composer = page.locator('input[name="composer"]')
        await composer.fill("/refuse")
        await page.keyboard.press("Enter")
        await page.locator('[role="dialog"] [role="status"]').waitFor({ timeout: 5000 })
        assert.equal(await page.locator(".stax-wallet-drawer, [data-approve-tx]").count(), 0)
        await page.keyboard.press("Escape")
        await page.getByText("Refused. Nothing changed.").waitFor()

        await composer.fill("/testnet")
        await page.keyboard.press("Enter")
        const cancel = page.locator(".stax-network-sheet button")
        await cancel.waitFor({ timeout: 5000 })
        for (const key of ["Tab", "Shift+Tab"]) {
          await page.keyboard.press(key)
          assert.ok(await cancel.evaluate(node => node === document.activeElement))
        }
        await page.keyboard.press("Escape")
        const chip = page.locator("[data-wallet-chip]")
        assert.ok(await chip.evaluate(node => node === document.activeElement))
        await page.keyboard.press("Enter")
        await cancel.waitFor({ timeout: 5000 })
      } finally {
        chunk.resolve()
      }
      const testnet = page.locator('[data-select-network="local-testnet"]')
      await testnet.waitFor({ timeout: 5000 })
      assert.ok(await testnet.evaluate(node => node === document.activeElement))
      await page.keyboard.press("Escape")
      assert.equal(await page.locator('[role="dialog"]').count(), 0, "loading must not replay a dismissed preview")
    },
  )

  await runScenario(
    "A modified deferred chunk cannot render or authorize an approval",
    async (file) => {
      await appendFile(file(viewsPath), "\n;globalThis.__staxControlsTampered = true;\n")
    },
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "domcontentloaded" })
      await page.locator('input[name="composer"]').fill("/refuse")
      await page.keyboard.press("Enter")
      const failure = page.locator('[role="dialog"] [role="alert"]')
      await failure.waitFor({ timeout: 5000 })
      await page.keyboard.press("Control+Enter")
      assert.equal(await page.evaluate(() => globalThis.__staxControlsTampered === true), false)
      assert.equal(await page.locator(".stax-wallet-drawer, [data-approve-tx]").count(), 0)
      assert.match(await failure.innerText(), /Reload the page/)
      await page.getByRole("button", { name: "Cancel" }).click()
      await page.getByText("Refused. Nothing changed.").waitFor()
    },
  )

  // 5. Full JIT Custom Swap Flow: Ask to Swap -> Install vs Build Custom -> Swap -> Save & Name -> Make Shareable -> Deep-Link Verify & Tamper Fail-Closed
  await runScenario(
    "Full JIT swap builder, real StaxNode swap, local save/name, SHA-384 share link verification, zero-remount Expand, risky refuse, and Creator BYOA",
    async () => {},
    async ({ page, context, url }) => {
      const pageErrors = []
      page.on("pageerror", (e) => pageErrors.push(e.message))

      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-shell").waitFor()

      // Beat 1: Press Enter on empty focused composer -> asks to swap, Stax offers Install Swap OR Build a custom swap
      await page.keyboard.press("Enter")
      await page.locator("[data-swap-choice]").waitFor()
      assert.equal(await page.locator(".stax-primary-btn").count(), 1, "exactly 1 primary button on swap choice")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-jit-choice.png") })

      // Beat 2: Build custom swap JIT
      await page.locator("[data-build-custom-swap]").click()
      await page.locator('[data-frame-id="custom-swap-main"]').waitFor()
      assert.equal(
        await page.locator('[data-frame-id="custom-swap-main"]').getAttribute("data-verified-chain"),
        "false",
        "unsaved custom JIT app must NOT show gold Proof Line yet",
      )

      // Use custom JIT controls: 0.25 ETH quick preset + 1.0% slippage + toggle generated source
      await page.locator('[data-preset-eth="0.25"]').click()
      const quote025 = await page.locator("[data-swap-quote]").innerText()
      assert.ok(Number(quote025) > 700, `expected > 700 USDC quote for 0.25 ETH, got ${quote025}`)
      const minBefore = await page.locator("[data-min-received]").innerText()
      await page.locator('[data-slippage-bps="100"]').click()
      const minAfter = await page.locator("[data-min-received]").innerText()
      assert.notEqual(minBefore, minAfter, "changing slippage must update Min received USDC")

      await page.locator('[data-toggle-source="custom-swap-main"]').click()
      await page.locator("[data-custom-source]").waitFor()
      assert.match(await page.locator("[data-custom-source]").innerText(), /maxSlippageBps: 100/)
      assert.equal(await page.locator(".stax-primary-btn").count(), 1, "exactly 1 primary button on custom JIT swap")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-jit-custom-swap.png") })
      await page.locator('[data-toggle-source="custom-swap-main"]').click()

      // Beat 3: Preview -> real StaxNode.simulateBeforeSign opens composer-slot Approval Sheet
      await page.locator("[data-preview-swap]").click()
      await page.locator(".stax-wallet-drawer").waitFor()
      assert.equal(await page.locator(".stax-wallet-drawer .stax-sheet-footer").count(), 1, "Approval sheet must include unified .stax-sheet-footer")
      assert.equal(await page.locator("[data-preview-pay]").innerText(), "0.25 ETH")
      assert.equal(await page.locator("[data-preview-receive]").innerText(), `${quote025} USDC`)
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-approval-slot.png") })

      // Press Enter -> real WalletService.signTransaction settles and prints "Same as the preview."
      await page.keyboard.press("Enter")
      await page.locator(".stax-wallet-drawer").waitFor({ state: "detached" })
      await page.locator("text=Same as the preview.").waitFor()
      assert.equal(await page.locator("[data-wallet-chip]").innerText(), "Local testnet")
      // 1 ETH - 0.25 ETH swapped - the gas the real EVM execution charged.
      assert.equal(await page.locator("[data-eth-balance]").innerText(), "0.7499 available")

      const chip = page.locator("[data-wallet-chip]")
      await chip.focus()
      await page.keyboard.press("Enter")
      const network = page.locator(".stax-network-sheet")
      await network.waitFor()
      const buttons = network.locator("button:enabled")
      const count = await buttons.count()
      const focusedIndex = () => buttons.evaluateAll(nodes => nodes.indexOf(document.activeElement))
      assert.equal(await focusedIndex(), 0)
      assert.equal(await page.locator(".stax-topbar[inert], .stax-stream[inert]").count(), 2)
      for (const direction of [1, -1]) {
        for (let step = 1; step <= count; step++) {
          await page.keyboard.press(direction === 1 ? "Tab" : "Shift+Tab")
          assert.equal(await focusedIndex(), (count + direction * step) % count)
        }
      }
      await page.keyboard.press("Escape")
      await network.waitFor({ state: "detached" })
      assert.ok(await chip.evaluate(node => node === document.activeElement))

      // Local testnet controls: open network sheet from top bar -> mint +1 test ETH -> switch to Base & back -> reset!
      await page.locator("[data-network-chip]").click()
      await page.locator('[data-composer-sheet="network"]').waitFor()
      assert.equal(await page.locator(".stax-network-sheet .stax-sheet-footer").count(), 1, "Network sheet must include unified .stax-sheet-footer")
      assert.equal(await page.locator(".stax-primary-btn").count(), 1, "exactly 1 primary button on network sheet")
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-local-testnet-sheet.png") })

      await page.locator("[data-testnet-faucet]").click()
      await page.waitForFunction(
        () => document.querySelector("[data-testnet-balance]")?.textContent?.trim() === "1.7499 ETH",
        null,
        { timeout: 5000 },
      )
      assert.equal(await page.locator("[data-eth-balance]").innerText(), "1.7499 available")

      // Switch to Base -> verify real-funds protection, then switch back to Local testnet
      await page.locator('[data-select-network="base"]').click()
      assert.equal(await page.locator("[data-wallet-chip]").innerText(), "Base")
      await page.locator("[data-switch-to-testnet]").click()
      assert.equal(await page.locator("[data-wallet-chip]").innerText(), "Local testnet")

      // Reset local testnet -> restores the genesis 1 ETH and 250 USDC via real StaxNode.resetFork()
      await page.locator("[data-testnet-reset]").click()
      await page.waitForFunction(
        () => document.querySelector("[data-testnet-balance]")?.textContent?.trim() === "1 ETH",
        null,
        { timeout: 5000 },
      )
      assert.equal(await page.locator("[data-eth-balance]").innerText(), "1 available")
      assert.equal(await page.locator("[data-usdc-balance]").innerText(), "250.00 available")
      await page.locator("[data-close-network-sheet]").click()
      await page.locator('[data-composer-sheet="network"]').waitFor({ state: "detached" })

      assert.ok(await chip.evaluate(node => node === document.activeElement))

      // Beat 4: Save & name custom JIT app via composer-slot Save sheet
      await page.locator('[data-rec-action="save"]').click()
      await page.locator('[data-composer-sheet="save-app"]').waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-jit-save-sheet.png") })
      await page.locator("[data-save-app-name]").fill("wills-swap")
      await page.keyboard.press("Enter")
      await page.locator('[data-composer-sheet="save-app"]').waitFor({ state: "detached" })
      await page.locator('text=Saved "wills-swap" to this computer.').waitFor()
      assert.equal(
        await page.locator('[data-frame-id="custom-swap-main"] .stax-frame-name').innerText(),
        "wills-swap",
      )
      assert.equal(
        await page.locator('[data-frame-id="custom-swap-main"]').getAttribute("data-verified-chain"),
        "false",
        "local-only saved app keeps plain hairline until made shareable",
      )

      // Beat 5: Make shareable -> real WebCrypto SHA-384 seal upgrades frame to 1px gold Proof Line + share URL
      await page.locator('[data-rec-action="share"]').click()
      await page.locator('[data-composer-sheet="share-app"]').waitFor()
      await page.keyboard.press("Enter")
      await page.locator('[data-composer-sheet="share-app"]').waitFor({ state: "detached" })
      await page.locator("[data-share-url]").waitFor()
      assert.equal(
        await page.locator('[data-frame-id="custom-swap-main"]').getAttribute("data-verified-chain"),
        "true",
        "sealed shareable custom app MUST show the bare 1px gold Proof Line",
      )
      assert.equal(await page.locator(".stax-primary-btn").count(), 1, "exactly 1 primary button after sharing")
      const shareUrl = await page.locator("[data-share-url]").innerText()
      assert.match(shareUrl, /#app=wills-swap&slippage=100&amount=0\.25&integrity=sha384-/)
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-jit-shareable.png") })

      // The host acknowledges the click only after Chromium accepts the clipboard write.
      await context.grantPermissions(["clipboard-write"], { origin: url })
      const copyLink = page.locator("[data-copy-share-link]")
      await copyLink.click()
      await copyLink.filter({ hasText: "Copied" }).waitFor({ timeout: 5000 })
      assert.equal(await copyLink.innerText(), "Copied")

      // True Zero-Remount Expand (verify EXACT DOM node identity elBefore === elAfter!)
      await page.evaluate(() => {
        window.__swapNodeBefore = document.querySelector('[data-mount-key="mount:custom-swap-main"]')
        window.__swapInputBefore = document.querySelector("[data-swap-input]")
      })
      await page.locator('[data-maximize-btn="custom-swap-main"]').click()
      assert.equal(await page.locator('[data-frame-id="custom-swap-main"]').getAttribute("data-maximized"), "true")
      const sameNodeExpanded = await page.evaluate(
        () =>
          window.__swapNodeBefore === document.querySelector('[data-mount-key="mount:custom-swap-main"]') &&
          window.__swapInputBefore === document.querySelector("[data-swap-input]"),
      )
      assert.equal(sameNodeExpanded, true, "Maximize MUST promote the exact same DOM node without remounting")
      await page.keyboard.press("Escape")
      assert.equal(await page.locator('[data-frame-id="custom-swap-main"]').getAttribute("data-maximized"), "false")

      // Risky approval protection beat -> Enter cancels cleanly
      await page.locator('[data-rec-action="risk"]').click()
      await page.locator("[data-risk-warning]").waitFor()
      await page.keyboard.press("Enter")
      await page.locator("text=Refused. Nothing changed.").waitFor()

      // Slash menu includes dynamic `/open wills-swap`
      await page.locator('input[name="composer"]').fill("/")
      await page.locator('[data-slash-cmd="/open wills-swap"]').waitFor()
      await page.keyboard.press("Escape")

      // Creator Mode BYOA MCP + Night mode
      await page.locator('[data-rec-action="build"]').click()
      await page.locator("[data-mcp-command]").waitFor()
      await page.locator('input[name="composer"]').fill("/theme")
      await page.keyboard.press("Enter")
      assert.equal(await page.locator(".stax-shell").getAttribute("data-theme"), "paper-dark")

      // Verify genuine share link opens verified custom app in a fresh tab AND tampered link fails closed!
      const sharedPage = await context.newPage()
      await sharedPage.goto(shareUrl, { waitUntil: "networkidle" })
      await sharedPage.locator('[data-frame-id="custom-swap-main"][data-verified-chain="true"]').waitFor()
      assert.equal(
        await sharedPage.locator('[data-frame-id="custom-swap-main"] .stax-frame-name').innerText(),
        "wills-swap",
      )
      await sharedPage.locator("text=Files match the link seal.").waitFor()
      await sharedPage.close()

      const tamperedUrl = shareUrl.replace("slippage=100", "slippage=10")
      const tamperedPage = await context.newPage()
      await tamperedPage.goto(tamperedUrl, { waitUntil: "networkidle" })
      await tamperedPage.locator(".stax-integrity-block").waitFor({ timeout: 5000 })
      assert.match(await tamperedPage.locator(".stax-integrity-block").innerText(), /Nothing ran/)
      await tamperedPage.close()

      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`)
    },
  )

  // 6. Published Swap Install Path (verifies real WebCrypto SHA-384 seal + gold Proof Line)
  await runScenario(
    "Published Swap install path verifies SHA-384 seal and renders gold Proof Line",
    async () => {},
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator("[data-start-practice]").click()
      await page.locator("[data-install-published-swap]").click()
      await page.locator('[data-frame-id="swap-main"][data-verified-chain="true"]').waitFor()
      await page.locator("text=Installed Swap 1.4.0").waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-published-swap.png") })
    },
  )

  // Resimulating a tip keeps it a tip: the approval sheet never offers USDC in return.
  await runScenario(
    "Resimulated tip stays a tip and shows no receive row",
    async () => {},
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator('input[name="composer"]').fill("/new tip-jar")
      await page.keyboard.press("Enter")
      await page.locator("[data-preview-tip]").click()
      await page.locator(".stax-wallet-drawer").waitFor()
      const pay = await page.locator("[data-preview-pay]").innerText()
      assert.equal(await page.locator("[data-preview-receive]").count(), 0, "a tip preview has no receive row")

      await page.locator("[data-resimulate-quick]").click()
      await page.locator(".stax-sheet-prov", { hasText: "Resimulated (Run #2)" }).waitFor()
      assert.equal(await page.locator("[data-preview-pay]").innerText(), pay)
      assert.equal(await page.locator("[data-preview-receive]").count(), 0, "a resimulated tip has no receive row")
    },
  )

  // 7. Mobile 390x844 responsive check (Second 0 -> Ask to Swap -> Custom JIT swap, zero overflow)
  await runScenario(
    "Mobile 390x844 responsive Second-0, swap choice, and Custom JIT swap with zero horizontal overflow",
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
      await page.locator("[data-build-custom-swap]").click()
      await page.locator('[data-frame-id="custom-swap-main"]').waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false,
        "zero horizontal overflow on Custom JIT Swap at 390px",
      )
      const presetHeight = await page.evaluate(
        () => document.querySelector(".stax-swap-pay-row .stax-segmented")?.getBoundingClientRect().height ?? 999,
      )
      assert.ok(presetHeight <= 32, `390px preset segmented row must stay single-row (<=32px), got ${presetHeight}px`)
      if (shotDir) await page.screenshot({ path: join(shotDir, "v4-mobile-390.png") })
    },
    { viewport: { width: 390, height: 844 }, colorScheme: "light" },
  )

  // 8. Choreographed CSS Motion Check (normal reducedMotion: "no-preference" verifies live animations & transitions)
  await runScenario(
    "Choreographed CSS animations fire on opening, JIT card materialization, rising sheets, and Night mode",
    async () => {},
    async ({ page, url }) => {
      await page.goto(url, { waitUntil: "networkidle" })
      await page.locator(".stax-shell").waitFor()
      const titleAnim = await page.evaluate(() => getComputedStyle(document.querySelector(".stax-title")).animationName)
      assert.equal(titleAnim, "stax-opening-in", "Second-0 headline must animate in with stax-opening-in")

      await page.locator("[data-start-practice]").click()
      await page.locator("[data-build-custom-swap]").click()
      await page.locator('[data-frame-id="custom-swap-main"]').waitFor()
      const cardAnim = await page.evaluate(
        () => getComputedStyle(document.querySelector('[data-frame-id="custom-swap-main"]')).animationName,
      )
      assert.equal(cardAnim, "stax-card-materialize", "JIT swap card must materialize with stax-card-materialize")

      await page.locator("[data-preview-swap]").click()
      await page.locator(".stax-wallet-drawer").waitFor()
      const sheetAnim = await page.evaluate(
        () => getComputedStyle(document.querySelector(".stax-wallet-drawer")).animationName,
      )
      assert.equal(sheetAnim, "stax-sheet-rise", "Approval sheet must rise with stax-sheet-rise")

      await page.keyboard.press("Escape")
      await page.locator("[data-network-chip]").click()
      await page.locator(".stax-network-sheet").waitFor()
      const netSheetAnim = await page.evaluate(
        () => getComputedStyle(document.querySelector(".stax-network-sheet")).animationName,
      )
      assert.equal(netSheetAnim, "stax-sheet-rise", "Network sheet must rise with stax-sheet-rise")
      await page.keyboard.press("Escape")
      await page.locator('input[name="composer"]').fill("/theme")
      await page.keyboard.press("Enter")
      await page.locator('.stax-shell[data-theme="paper-dark"]').waitFor()
      if (shotDir) await page.screenshot({ path: join(shotDir, "v5-custom-swap-night.png") })
    },
    { viewport: { width: 1280, height: 860 }, colorScheme: "light", reducedMotion: "no-preference" },
  )

  console.log(`PASS Stax Chromium SRI + E2E (${passed.length} scenarios): ${passed.join(" | ")}`)
} finally {
  await browser.close()
}
