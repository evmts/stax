#!/usr/bin/env node
// Real Chromium Frontend Performance Benchmark Suite for @stax/host and @stax/site.
// Measures Core Web Vitals (FCP, LCP, CLS, TBT/Long Tasks), real Brotli/Gzip transfer bytes,
// code-splitting ratios, synthetic click-to-render latencies, and CSS compositor hygiene.
// Usage: node benchmarks/frontend-perf.mjs [--baseline]
import { installPaintTimer } from "./next-paint.mjs"
import { createServer } from "node:http"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, extname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, "..")
const IS_BASELINE = process.argv.includes("--baseline")
const BASELINE_FILE = join(__dirname, "frontend-baseline.json")
const OUT_FILE = join(__dirname, IS_BASELINE ? "frontend-baseline.json" : "frontend-latest.json")

const BUDGETS = {
  hostInitialJsBrotliMaxBytes: 80 * 1024,
  hostInitialJsGzipMaxBytes: 90 * 1024,
  hostMinLazyChunks: 1,
  hostFcpMaxMs: 250,
  hostLcpMaxMs: 300,
  hostClsMax: 0.01,
  hostTbtMaxMs: 50,
  hostInpMaxMs: 55,
  siteInitialJsGzipMaxBytes: 18 * 1024,
  siteFirstLoadTransferMaxBytes: 160 * 1024,
  siteFcpMaxMs: 250,
  siteLcpMaxMs: 300,
  siteClsMax: 0.01,
  siteTbtMaxMs: 50,
  siteInpMaxMs: 55,
}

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
  throw new Error("Install Playwright with Chromium and set PLAYWRIGHT_MODULE as described in README.md.")
}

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

const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"])

async function serveCompressedDir(distDir) {
  const cache = new Map()
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname
    if (pathname.includes("..")) {
      res.writeHead(400)
      res.end("Bad path")
      return
    }
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
    const full = join(distDir, rel)
    if (!existsSync(full) || statSync(full).isDirectory()) {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    const ext = extname(full).toLowerCase()
    const ae = String(req.headers["accept-encoding"] || "")
    let cached = cache.get(full)
    if (!cached) {
      const raw = readFileSync(full)
      cached = {
        raw,
        br: COMPRESSIBLE.has(ext)
          ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
          : null,
        gz: COMPRESSIBLE.has(ext) ? gzipSync(raw, { level: 6 }) : null,
      }
      cache.set(full, cached)
    }
    const headers = {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": rel.startsWith("assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    }
    if (cached.br && ae.includes("br")) {
      res.writeHead(200, { ...headers, "content-encoding": "br", "content-length": cached.br.byteLength })
      res.end(cached.br)
    } else if (cached.gz && ae.includes("gzip")) {
      res.writeHead(200, { ...headers, "content-encoding": "gzip", "content-length": cached.gz.byteLength })
      res.end(cached.gz)
    } else {
      res.writeHead(200, { ...headers, "content-length": cached.raw.byteLength })
      res.end(cached.raw)
    }
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(r)
      }),
  }
}

function round(n, digits = 2) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function median(values) {
  const s = [...values].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)] ?? 0
}

function inspectEntryChunks(distDir) {
  const html = readFileSync(join(distDir, "index.html"), "utf8")
  const scriptMatches = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
  const preloadMatches = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => m[1])
  const entryMatches = [...new Set([...scriptMatches, ...preloadMatches])]
  const cssMatches = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1])
  const assetsDir = join(distDir, "assets")
  const allAssets = existsSync(assetsDir) ? readdirSync(assetsDir).sort() : []

  const measure = (relPath) => {
    const clean = relPath.replace(/^\/+/, "")
    const raw = readFileSync(join(distDir, clean))
    const gz = gzipSync(raw, { level: 9 })
    const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
    return { path: clean, rawBytes: raw.byteLength, gzipBytes: gz.byteLength, brotliBytes: br.byteLength }
  }

  const entryJs = entryMatches.map(measure)
  const entryCss = cssMatches.map(measure)
  const lazyJs = allAssets
    .filter((f) => f.endsWith(".js") && !entryMatches.some((e) => e.endsWith(f)))
    .map((f) => measure(`assets/${f}`))

  return {
    entryJs,
    entryCss,
    lazyJs,
    initialJsRawBytes: entryJs.reduce((s, f) => s + f.rawBytes, 0),
    initialJsGzipBytes: entryJs.reduce((s, f) => s + f.gzipBytes, 0),
    initialJsBrotliBytes: entryJs.reduce((s, f) => s + f.brotliBytes, 0),
    initialCssGzipBytes: entryCss.reduce((s, f) => s + f.gzipBytes, 0),
    lazyJsGzipBytes: lazyJs.reduce((s, f) => s + f.gzipBytes, 0),
    chunkCount: entryJs.length + lazyJs.length,
  }
}

function auditCssCompositorHygiene(cssRelPaths) {
  const issues = []
  for (const rel of cssRelPaths) {
    const src = readFileSync(join(ROOT, rel), "utf8")
    if (/feTurbulence/i.test(src)) issues.push(`${rel}: fixed SVG feTurbulence filter causes per-frame Retina rasterization`)
    if (/background-attachment\s*:\s*fixed/i.test(src)) issues.push(`${rel}: background-attachment:fixed forces main-thread scroll repaint`)
    if (/@keyframes[^{]+\{[^}]*box-shadow/is.test(src)) issues.push(`${rel}: animating box-shadow triggers continuous paint invalidation`)
    if (/@keyframes[^{]+\{[^}]*filter\s*:\s*blur/is.test(src)) issues.push(`${rel}: animating filter:blur forces per-frame software blur`)
    if (/\[inert\][^{]*\{[^}]*filter\s*:\s*blur/is.test(src)) issues.push(`${rel}: blurring entire [inert] stream creates huge offscreen blur layer`)
  }
  return { passed: issues.length === 0, issues }
}

const VITALS_INIT_SCRIPT = `
(() => {
  window.__perf = { fcp: 0, lcp: 0, cls: 0, longTasks: [], tbt: 0 };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === "first-contentful-paint") window.__perf.fcp = e.startTime;
      }
    }).observe({ type: "paint", buffered: true });
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) window.__perf.lcp = entries[entries.length - 1].startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) window.__perf.cls += e.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        window.__perf.longTasks.push(e.duration);
        if (e.duration > 50) window.__perf.tbt += e.duration - 50;
      }
    }).observe({ type: "longtask", buffered: true });
  } catch {}
})();
`

async function benchAppLoad(browser, url, readySelector, runs = 3) {
  const fcps = []
  const lcps = []
  const clss = []
  const tbts = []
  const readyTimes = []
  let transferBytes = 0
  let requestCount = 0

  for (let i = 0; i < runs; i += 1) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "no-preference" })
    await ctx.addInitScript(VITALS_INIT_SCRIPT)
    const page = await ctx.newPage()
    const client = await ctx.newCDPSession(page)
    await client.send("Network.enable")
    let bytes = 0
    let reqs = 0
    client.on("Network.loadingFinished", (ev) => {
      bytes += ev.encodedDataLength || 0
      reqs += 1
    })

    const tStart = performance.now()
    await page.goto(url, { waitUntil: "networkidle" })
    await page.locator(readySelector).waitFor()
    const readyMs = performance.now() - tStart
    await page.waitForTimeout(120)

    const vitals = await page.evaluate(() => window.__perf)
    fcps.push(vitals.fcp)
    lcps.push(vitals.lcp || vitals.fcp)
    clss.push(vitals.cls)
    tbts.push(vitals.tbt)
    readyTimes.push(readyMs)
    if (i === runs - 1) {
      transferBytes = bytes
      requestCount = reqs
    }
    await ctx.close()
  }

  return {
    runs,
    fcpMs: round(median(fcps), 2),
    lcpMs: round(median(lcps), 2),
    cls: round(median(clss), 4),
    tbtMs: round(median(tbts), 2),
    readyMs: round(median(readyTimes), 2),
    firstLoadTransferBytes: transferBytes,
    firstLoadRequests: requestCount,
  }
}

const { chromium } = await loadPlaywright()
const hostDist = join(ROOT, "apps/host/dist")
const siteDist = join(ROOT, "apps/site/dist")
const hostServer = await serveCompressedDir(hostDist)
const siteServer = await serveCompressedDir(siteDist)
const browser = await chromium.launch({ headless: true })

try {
  const hostChunks = inspectEntryChunks(hostDist)
  const siteChunks = inspectEntryChunks(siteDist)
  const cssHygiene = auditCssCompositorHygiene([
    "apps/host/src/theme.css",
    "apps/site/src/site.css",
  ])

  const hostLoad = await benchAppLoad(browser, hostServer.url, ".stax-shell", 3)
  const siteLoad = await benchAppLoad(browser, siteServer.url, ".folio-page", 3)

  // Synthetic click-to-render measurements on @stax/host (zero Playwright IPC jitter)
  const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" })
  await hostCtx.addInitScript(installPaintTimer)
  const hp = await hostCtx.newPage()
  await hp.goto(hostServer.url, { waitUntil: "networkidle" })
  await hp.locator(".stax-shell").waitFor()
  // Allow speculative post-load idle prefetch to warm runtime before interaction sequence
  await hp.waitForTimeout(1250)

  const hostInp = await hp.evaluate(async () => {
    const nextPaint = window.__staxNextPaint
    const clickPaint = async (sel) => {
      await nextPaint()
      const el = document.querySelector(sel)
      if (!el) throw new Error(`Missing selector: ${sel}`)
      const t0 = performance.now()
      el.click()
      await nextPaint()
      return Math.round((performance.now() - t0) * 100) / 100
    }
    const clickWait = async (sel, readyFn) => {
      await nextPaint()
      const el = document.querySelector(sel)
      if (!el) throw new Error(`Missing selector: ${sel}`)
      const t0 = performance.now()
      el.click()
      while (!readyFn()) await new Promise((r) => setTimeout(r, 1))
      await nextPaint()
      return Math.round((performance.now() - t0) * 100) / 100
    }

    return {
      askToSwapMs: await clickPaint("[data-start-practice]"),
      buildCustomSwapMs: await clickPaint("[data-build-custom-swap]"),
      selectPresetMs: await clickPaint('[data-preset-eth="0.25"]'),
      previewStaxNodeMs: await clickWait("[data-preview-swap]", () => Boolean(document.querySelector(".stax-wallet-drawer"))),
      approveWalletSignMs: await clickWait("[data-approve-tx]", () => document.body.innerText.includes("Same as the preview.")),
      expandZeroRemountMs: await clickPaint('[data-maximize-btn="custom-swap-main"]'),
    }
  })
  await hostCtx.close()

  // Synthetic click-to-render measurements on @stax/site
  const siteCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" })
  await siteCtx.addInitScript(installPaintTimer)
  const sp = await siteCtx.newPage()
  await sp.goto(siteServer.url, { waitUntil: "networkidle" })
  await sp.locator(".folio-page").waitFor()

  const siteInp = await sp.evaluate(async () => {
    const nextPaint = window.__staxNextPaint
    const clickPaint = async (sel) => {
      await nextPaint()
      const el = document.querySelector(sel)
      if (!el) throw new Error(`Missing selector: ${sel}`)
      const t0 = performance.now()
      el.click()
      await nextPaint()
      return Math.round((performance.now() - t0) * 100) / 100
    }
    const clickWait = async (sel, readyFn) => {
      await nextPaint()
      const el = document.querySelector(sel)
      if (!el) throw new Error(`Missing selector: ${sel}`)
      const t0 = performance.now()
      el.click()
      while (!readyFn()) await new Promise((r) => setTimeout(r, 1))
      await nextPaint()
      return Math.round((performance.now() - t0) * 100) / 100
    }

    return {
      themeToggleMs: await clickPaint('[data-theme-pick="paper-dark"]'),
      switchReelMs: await clickPaint('[data-specimen-idx="1"]'),
      tamperSha384Ms: await clickWait('[data-mutate="slippage"]', () =>
        document.querySelector('[data-tamper-plate]')?.getAttribute("data-blocked") === "true",
      ),
      contactFilterMs: await clickPaint('[data-filter="security"]'),
    }
  })
  await siteCtx.close()

  const hostMaxInp = Math.max(...Object.values(hostInp))
  const siteMaxInp = Math.max(...Object.values(siteInp))

  const regressions = []
  if (!IS_BASELINE) {
    if (hostChunks.initialJsBrotliBytes > BUDGETS.hostInitialJsBrotliMaxBytes) {
      regressions.push(`host initial JS brotli ${round(hostChunks.initialJsBrotliBytes / 1024, 1)} KiB > ${BUDGETS.hostInitialJsBrotliMaxBytes / 1024} KiB`)
    }
    if (hostChunks.initialJsGzipBytes > BUDGETS.hostInitialJsGzipMaxBytes) {
      regressions.push(`host initial JS gzip ${round(hostChunks.initialJsGzipBytes / 1024, 1)} KiB > ${BUDGETS.hostInitialJsGzipMaxBytes / 1024} KiB`)
    }
    if (hostChunks.lazyJs.length < BUDGETS.hostMinLazyChunks) {
      regressions.push(`host lazy code-split chunks ${hostChunks.lazyJs.length} < ${BUDGETS.hostMinLazyChunks}`)
    }
    if (hostLoad.fcpMs > BUDGETS.hostFcpMaxMs) regressions.push(`host FCP ${hostLoad.fcpMs}ms > ${BUDGETS.hostFcpMaxMs}ms`)
    if (hostLoad.lcpMs > BUDGETS.hostLcpMaxMs) regressions.push(`host LCP ${hostLoad.lcpMs}ms > ${BUDGETS.hostLcpMaxMs}ms`)
    if (hostLoad.cls > BUDGETS.hostClsMax) regressions.push(`host CLS ${hostLoad.cls} > ${BUDGETS.hostClsMax}`)
    if (hostLoad.tbtMs > BUDGETS.hostTbtMaxMs) regressions.push(`host TBT ${hostLoad.tbtMs}ms > ${BUDGETS.hostTbtMaxMs}ms`)
    if (hostMaxInp > BUDGETS.hostInpMaxMs) regressions.push(`host max click-to-render ${hostMaxInp}ms > ${BUDGETS.hostInpMaxMs}ms`)
    if (siteChunks.initialJsGzipBytes > BUDGETS.siteInitialJsGzipMaxBytes) {
      regressions.push(`site initial JS gzip ${round(siteChunks.initialJsGzipBytes / 1024, 1)} KiB > ${BUDGETS.siteInitialJsGzipMaxBytes / 1024} KiB`)
    }
    if (siteLoad.firstLoadTransferBytes > BUDGETS.siteFirstLoadTransferMaxBytes) {
      regressions.push(`site first-load transfer ${round(siteLoad.firstLoadTransferBytes / 1024, 1)} KiB > ${BUDGETS.siteFirstLoadTransferMaxBytes / 1024} KiB`)
    }
    if (siteLoad.fcpMs > BUDGETS.siteFcpMaxMs) regressions.push(`site FCP ${siteLoad.fcpMs}ms > ${BUDGETS.siteFcpMaxMs}ms`)
    if (siteLoad.lcpMs > BUDGETS.siteLcpMaxMs) regressions.push(`site LCP ${siteLoad.lcpMs}ms > ${BUDGETS.siteLcpMaxMs}ms`)
    if (siteLoad.cls > BUDGETS.siteClsMax) regressions.push(`site CLS ${siteLoad.cls} > ${BUDGETS.siteClsMax}`)
    if (siteLoad.tbtMs > BUDGETS.siteTbtMaxMs) regressions.push(`site TBT ${siteLoad.tbtMs}ms > ${BUDGETS.siteTbtMaxMs}ms`)
    if (siteMaxInp > BUDGETS.siteInpMaxMs) regressions.push(`site max click-to-render ${siteMaxInp}ms > ${BUDGETS.siteInpMaxMs}ms`)
    if (!cssHygiene.passed) regressions.push(`CSS compositor hygiene failed: ${cssHygiene.issues.join("; ")}`)
  }

  const report = {
    schemaVersion: 1,
    mode: IS_BASELINE ? "baseline" : "verified",
    generatedAt: new Date().toISOString(),
    budgets: BUDGETS,
    passed: regressions.length === 0,
    regressions,
    cssHygiene,
    host: { chunks: hostChunks, load: hostLoad, inp: hostInp, maxInpMs: round(hostMaxInp, 2) },
    site: { chunks: siteChunks, load: siteLoad, inp: siteInp, maxInpMs: round(siteMaxInp, 2) },
  }

  mkdirSync(__dirname, { recursive: true })
  writeFileSync(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`, "utf8")

  console.log(`Stax Frontend Performance Benchmark (${report.mode})`)
  console.log("------------------------------------------------------------------------")
  console.log(
    `HOST  initial JS : ${round(hostChunks.initialJsRawBytes / 1024, 1)} KiB raw | ${round(hostChunks.initialJsGzipBytes / 1024, 1)} KiB gz | ${round(hostChunks.initialJsBrotliBytes / 1024, 1)} KiB br | lazy=${round(hostChunks.lazyJsGzipBytes / 1024, 1)} KiB gz (${hostChunks.chunkCount} chunks)`,
  )
  console.log(
    `HOST  vitals     : FCP=${hostLoad.fcpMs}ms | LCP=${hostLoad.lcpMs}ms | CLS=${hostLoad.cls} | TBT=${hostLoad.tbtMs}ms | transfer=${round(hostLoad.firstLoadTransferBytes / 1024, 1)} KiB (${hostLoad.firstLoadRequests} reqs)`,
  )
  console.log(
    `HOST  click (ms) : ask=${hostInp.askToSwapMs} | build=${hostInp.buildCustomSwapMs} | preset=${hostInp.selectPresetMs} | sim=${hostInp.previewStaxNodeMs} | sign=${hostInp.approveWalletSignMs} | expand=${hostInp.expandZeroRemountMs}`,
  )
  console.log(
    `SITE  initial JS : ${round(siteChunks.initialJsRawBytes / 1024, 1)} KiB raw | ${round(siteChunks.initialJsGzipBytes / 1024, 1)} KiB gz | ${round(siteChunks.initialJsBrotliBytes / 1024, 1)} KiB br`,
  )
  console.log(
    `SITE  vitals     : FCP=${siteLoad.fcpMs}ms | LCP=${siteLoad.lcpMs}ms | CLS=${siteLoad.cls} | TBT=${siteLoad.tbtMs}ms | transfer=${round(siteLoad.firstLoadTransferBytes / 1024, 1)} KiB (${siteLoad.firstLoadRequests} reqs)`,
  )
  console.log(
    `SITE  click (ms) : theme=${siteInp.themeToggleMs} | reel=${siteInp.switchReelMs} | tamper=${siteInp.tamperSha384Ms} | filter=${siteInp.contactFilterMs}`,
  )
  console.log(`CSS   compositor : ${cssHygiene.passed ? "PASS (0 paint/blur hazards)" : `FAIL (${cssHygiene.issues.length} hazards)`}`)
  for (const iss of cssHygiene.issues) console.log(`  - ${iss}`)

  if (!IS_BASELINE && existsSync(BASELINE_FILE)) {
    const base = JSON.parse(readFileSync(BASELINE_FILE, "utf8"))
    const hostJsDelta = round((1 - hostChunks.initialJsBrotliBytes / base.host.chunks.initialJsBrotliBytes) * 100, 1)
    const siteXferRatio = round(base.site.load.firstLoadTransferBytes / Math.max(siteLoad.firstLoadTransferBytes, 1), 1)
    console.log("------------------------------------------------------------------------")
    console.log(
      `DELTA vs baseline: HOST initial JS -${hostJsDelta}% (${round(base.host.chunks.initialJsBrotliBytes / 1024, 1)} -> ${round(hostChunks.initialJsBrotliBytes / 1024, 1)} KiB br) | SITE transfer ${siteXferRatio}x smaller (${round(base.site.load.firstLoadTransferBytes / 1024, 1)} -> ${round(siteLoad.firstLoadTransferBytes / 1024, 1)} KiB)`,
    )
  }
  console.log("------------------------------------------------------------------------")
  console.log(`Wrote ${relative(ROOT, OUT_FILE)} (${report.passed ? "PASS" : `${regressions.length} REGRESSION(S)`})`)
  if (!report.passed) {
    for (const r of regressions) console.error(`REGRESSION: ${r}`)
    process.exit(1)
  }
} finally {
  await browser.close()
  await hostServer.close()
  await siteServer.close()
}
