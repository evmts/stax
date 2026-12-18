import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import {
  HostMsg,
  type DecodedCalldataModel,
  type FullSimulationTraceModel,
  type HostMessage,
  type HostModel,
  type TraceCallFrameModel,
  type TraceStorageDiffModel,
  type TraceTab,
  type TraceTokenChangeModel,
  type WhatsAbiReportModel,
} from "./model.ts"

type H = Html.H<HostMessage>

const SIM_PRESETS: ReadonlyArray<readonly [string, string]> = [
  ["swap", "Uniswap V3 Swap"],
  ["risky-approve", "Risky Approve"],
  ["usdc-transfer", "USDC Transfer"],
  ["unverified-token", "Unverified + WhatsABI"],
  ["weth-deposit", "WETH Deposit"],
]

const DEFAULT_GAS_LIMITS = new Set(["185000", "65000", "85000", "55000"])

const OP_ABBR: Record<string, string> = {
  DELEGATECALL: "DELEG",
  STATICCALL: "STATIC",
  CALLCODE: "CCODE",
  CREATE2: "CREAT2",
}

const ABI_SOURCE_LABEL: Record<string, string> = {
  "known-abi": "known ABI",
  "user-signature": "from your ABI",
  "whatsabi-bytecode": "WhatsABI",
  "raw-words": "raw words",
}

/** Largest-remainder rounding so flamebar percentages ALWAYS sum to exact 100%. */
function pcts(gas: ReadonlyArray<number>, total: number): Array<number> {
  if (gas.length === 0) return []
  const denom = Math.max(1, total)
  const raw = gas.map((g) => (Math.max(0, g) / denom) * 100)
  const out = raw.map((r) => Math.floor(r))
  const rem = Math.max(0, 100 - out.reduce((a, b) => a + b, 0))
  raw
    .map((r, i) => [r - out[i]!, i] as const)
    .sort((a, b) => b[0] - a[0])
    .slice(0, rem)
    .forEach(([, i]) => {
      out[i] = (out[i] ?? 0) + 1
    })
  return out
}

function castRepro(trace: FullSimulationTraceModel, sim: HostModel["simulator"] | null): string {
  const valEth = sim?.valueEth?.trim() || (trace.valueEth !== "0" ? trace.valueEth : "")
  const gasLim = sim?.gasLimit?.trim() || String(trace.gasLimitNum || 250000)
  const blk = sim?.blockNumber?.trim() || trace.blockNumber || "latest"
  return [
    `cast call ${trace.to} ${trace.decodedCall.rawCalldata}`,
    `--from ${trace.from}`,
    valEth && valEth !== "0" ? `--value ${valEth}ether` : "",
    `--gas-limit ${gasLim} --block ${blk}`,
    `--trace --rpc-url $RPC_URL`,
  ]
    .filter(Boolean)
    .join(" \\\n  ")
}

function shortHex(hex: string, head = 6, tail = 4): string {
  if (!hex || hex.length <= head + tail + 3) return hex
  const tailStr = tail > 0 ? hex.slice(-tail) : ""
  return `${hex.slice(0, head)}\u2026${tailStr}`
}

function formatAmount(raw: string, decimals: number): string {
  try {
    const val = BigInt(raw)
    if (val === 0n) return "0"
    const neg = val < 0n
    const abs = neg ? -val : val
    const base = 10n ** BigInt(decimals)
    const whole = abs / base
    const frac = abs % base
    const wholeFmt = whole.toLocaleString("en-US")
    if (frac === 0n) return `${neg ? "\u2212" : ""}${wholeFmt}`
    const maxFrac = decimals <= 6 ? decimals : 4
    const fracStr = frac.toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "")
    return `${neg ? "\u2212" : ""}${wholeFmt}${fracStr ? `.${fracStr}` : ""}`
  } catch {
    return raw
  }
}

function formatSignedDelta(tc: TraceTokenChangeModel, includeSymbol = true): string {
  const amt = formatAmount(tc.deltaRaw.replace(/^-/, ""), tc.decimals)
  const sign = tc.direction === "in" ? "+" : "\u2212"
  return includeSymbol ? `${sign}${amt} ${tc.symbol}` : `${sign}${amt}`
}

function rleHex(s: string): string {
  return s.length >= 12 && /^(.)\1+$/.test(s) ? `${s[0]}{${s.length}}` : s
}

function formatAlignedWords(beforeHex: string, afterHex: string): {
  readonly leadZeros: number
  readonly samePrefix: string
  readonly beforeChanged: string
  readonly afterChanged: string
} {
  const b = beforeHex.toLowerCase().replace(/^0x/, "").padStart(64, "0")
  const a = afterHex.toLowerCase().replace(/^0x/, "").padStart(64, "0")
  let leadZeros = 0
  while (leadZeros < 64 && b[leadZeros] === "0" && a[leadZeros] === "0") {
    leadZeros += 1
  }
  const collapsedZeros = leadZeros >= 12 ? Math.floor(leadZeros / 2) * 2 : 0
  const bRest = b.slice(collapsedZeros)
  const aRest = a.slice(collapsedZeros)
  let sameLen = 0
  while (sameLen < bRest.length && bRest[sameLen] === aRest[sameLen]) {
    sameLen += 1
  }
  sameLen -= sameLen % 2
  return {
    leadZeros: collapsedZeros,
    samePrefix: bRest.slice(0, sameLen),
    beforeChanged: bRest.slice(sameLen),
    afterChanged: aRest.slice(sameLen),
  }
}

function dedupeDecoded(before: string, after: string): readonly [prefix: string, before: string, after: string] {
  const b = before.split(" ")
  const a = after.split(" ")
  let p = 0
  while (p < b.length - 1 && p < a.length - 1 && b[p] === a[p] && !/\d/.test(b[p]!)) {
    p += 1
  }
  let s = 0
  while (s < b.length - p - 1 && s < a.length - p - 1 && b[b.length - 1 - s] === a[a.length - 1 - s]) {
    s += 1
  }
  return [b.slice(0, p).join(" "), b.slice(p, b.length - s).join(" "), a.slice(p).join(" ")]
}

function sliceCalldataWords(rawCalldata: string): { selector: string; words: ReadonlyArray<string> } {
  const clean = (rawCalldata || "").trim()
  if (!clean.startsWith("0x") || clean.length < 10) return { selector: clean || "0x", words: [] }
  const selector = clean.slice(0, 10)
  const rest = clean.slice(10)
  const words: Array<string> = []
  for (let i = 0; i < rest.length; i += 64) {
    words.push(rest.slice(i, i + 64))
  }
  return { selector, words }
}

function countActiveOverrides(sim: HostModel["simulator"]): number {
  let n = 0
  if (sim.fromBalanceEth.trim()) n += 1
  if (sim.blockNumber.trim()) n += 1
  if (sim.bytecodeInput.trim()) n += 1
  const g = sim.gasLimit.trim()
  if (g && !DEFAULT_GAS_LIMITS.has(g)) n += 1
  return n
}

function dualValue(h: H, decodedText: string, rawText: string) {
  return h.span.class("stax-dual").children(
    h.span.class("v-dec").children(decodedText),
    h.span.class("v-raw").children(rawText),
  )
}

function copyEntity(
  h: H,
  labelNode: View.Input<HostMessage, never>,
  copyValue: string,
  tag: string,
  copiedTag: string,
  allowCopy: boolean,
  className = "stax-copy",
) {
  if (!allowCopy) {
    const cls = className.replace(/\bstax-copy\b/g, "").trim()
    const node = cls ? h.span.class(cls) : h.span
    return node.children(labelNode)
  }
  return h.button
    .class(className)
    .attr("type", "button")
    .attr("title", `Copy ${copyValue}`)
    .attr("data-copied", copiedTag === tag ? "true" : "false")
    .on("click", HostMsg.RequestCopySimText({ value: copyValue, tag }))
    .children(labelNode)
}

function computeVerdictTone(trace: FullSimulationTraceModel): "pass" | "danger" | "revert" {
  if (!trace.succeeded) return "revert"
  if (trace.warnings.length > 0) return "danger"
  return "pass"
}

function summarizeTraceSentence(
  h: H,
  trace: FullSimulationTraceModel,
  prev: FullSimulationTraceModel | null,
  copiedTag: string,
  allowCopy: boolean,
) {
  const sel = trace.decodedCall.selector.toLowerCase()
  const tokLabel = trace.toSymbol ?? trace.toLabel.replace(/\s*\(.*\)$/, "")
  const ent = (dec: string, raw: string, tag: string) =>
    copyEntity(h, dualValue(h, dec, raw), raw, tag, copiedTag, allowCopy, "stax-ent")

  if (!trace.succeeded) {
    if (trace.gasUsedNum >= trace.gasLimitNum && trace.gasLimitNum > 0) {
      const prevNeed = prev && prev.succeeded ? ` Run #${prev.runNumber} needed ${prev.gasUsed}.` : ""
      return h.p.class("stax-verdict-sentence").children(
        `Out of gas at ${trace.gasLimit}.${prevNeed}`,
      )
    }
    if (trace.revertReason && /insufficient eth/i.test(trace.revertReason)) {
      return h.p.class("stax-verdict-sentence").children(trace.revertReason)
    }
    return h.p.class("stax-verdict-sentence").children(
      "Reverted in ",
      ent(`${trace.toLabel}.${trace.decodedCall.functionName}()`, `${trace.to} ${trace.decodedCall.selector}`, "sent:target"),
      ".",
    )
  }

  if (sel === "0x095ea7b3") {
    const spenderRaw = trace.decodedCall.params[0]?.value ?? "0x0000000000000000000000000000000000000000"
    const spenderDisp = trace.decodedCall.params[0]?.display ?? shortHex(spenderRaw)
    const amtRaw = trace.decodedCall.params[1]?.value ?? "0"
    const isUnlimited = trace.warnings.some((w) => /unlimited/i.test(w))
    const isUnverifiedSpender = trace.warnings.some((w) => /unverified contract/i.test(w))
    return h.p.class("stax-verdict-sentence").children(
      "You let ",
      ent(isUnverifiedSpender || spenderDisp === spenderRaw ? shortHex(spenderRaw) : spenderDisp, spenderRaw, "sent:spender"),
      ...(isUnverifiedSpender ? [h.span.class("stax-ent-danger").children(" (unverified)")] : []),
      " spend ",
      isUnlimited
        ? h.span.class("stax-ent-danger").children(dualValue(h, "unlimited", amtRaw))
        : ent(trace.decodedCall.params[1]?.display ?? amtRaw, amtRaw, "sent:amt"),
      " ",
      ent(tokLabel, trace.to, "sent:token"),
      ".",
    )
  }

  if (sel === "0x04e45aaf") {
    const fromLower = trace.from.toLowerCase()
    const userOut = trace.tokenChanges.find((t) => t.account.toLowerCase() === fromLower && t.direction === "out")
    const userIn =
      trace.tokenChanges.find((t) => t.account.toLowerCase() === fromLower && t.direction === "in") ??
      trace.tokenChanges.find((t) => t.direction === "in" && t.symbol !== "WETH")
    const outDec = userOut ? `${formatAmount(userOut.deltaRaw.replace(/^-/, ""), userOut.decimals)} ${userOut.symbol}` : `${trace.valueEth} ETH`
    const inDec = userIn ? `${formatAmount(userIn.deltaRaw, userIn.decimals)} ${userIn.symbol}` : "tokens"
    return h.p.class("stax-verdict-sentence").children(
      "You swap ",
      ent(outDec, userOut?.deltaRaw.replace(/^-/, "") ?? trace.valueWei, "sent:in"),
      " for ",
      ent(inDec, userIn?.deltaRaw ?? "0", "sent:out"),
      " on ",
      ent(trace.toLabel, trace.to, "sent:to"),
      ".",
    )
  }

  if (sel === "0xa9059cbb") {
    const outTok = trace.tokenChanges.find((t) => t.direction === "out")
    const recipient = trace.decodedCall.params[0]?.value ?? ""
    const recipientLabel = trace.decodedCall.params[0]?.display ?? shortHex(recipient)
    const amtDec = outTok ? `${formatAmount(outTok.deltaRaw.replace(/^-/, ""), outTok.decimals)} ${outTok.symbol}` : "tokens"
    const unverified = outTok && !outTok.verified
    return h.p.class("stax-verdict-sentence").children(
      "You transfer ",
      ent(amtDec, outTok?.deltaRaw.replace(/^-/, "") ?? "0", "sent:amt"),
      ...(unverified ? [h.span.class("stax-ent-danger").children(" (unverified)")] : []),
      " to ",
      ent(recipientLabel, recipient, "sent:rec"),
      ".",
    )
  }

  if (sel === "0xd0e30db0") {
    return h.p.class("stax-verdict-sentence").children(
      "You wrap ",
      ent(`${trace.valueEth} ETH`, trace.valueWei, "sent:wrap"),
      " into WETH on ",
      ent(trace.toLabel, trace.to, "sent:to"),
      ".",
    )
  }

  return h.p.class("stax-verdict-sentence").children(
    "Calls ",
    ent(`${trace.decodedCall.functionName || "call"}()`, trace.decodedCall.selector, "sent:fn"),
    " on ",
    ent(trace.toLabel, trace.to, "sent:to"),
    ".",
  )
}

function renderGasFlamebar(
  h: H,
  trace: FullSimulationTraceModel,
  selectedFrameId: string,
  allowInteractive: boolean,
  expanded: boolean,
) {
  const frames = trace.callTrace ?? []
  if (frames.length === 0) return null
  const selfGases = frames.map((f) => Math.max(0, f.gasSelf ?? f.gasUsed))
  const selfTotal = selfGases.reduce((a, b) => a + b, 0) || Math.max(1, trace.gasUsedNum || 1)
  const selfPcts = pcts(selfGases, selfTotal)
  const hasWarnings = trace.warnings.length > 0

  return h.div
    .class("stax-flame")
    .attr("role", "listbox")
    .attr("aria-label", "Gas attribution by call frame")
    .attr("data-gas-flamebar", "")
    .children(
      ...frames.map((frame, idx) => {
        const selfGas = selfGases[idx] ?? 0
        const selfPct = selfPcts[idx] ?? 0
        const selected = selectedFrameId === frame.id
        const shortName = frame.contractShort ?? frame.contractName.replace(/^Uniswap V3\s*/i, "").split(" ")[0] ?? frame.contractName
        const status = !frame.succeeded ? "revert" : idx === 0 && hasWarnings ? "risk" : "ok"
        const segPx = (expanded ? 940 : 560) * (selfPct / 100)
        const fullLabel = `${shortName}.${frame.functionName}`
        const fnLabel = frame.functionName
        const pctStr = `${selfPct}%`
        const charW = 6.2
        const padW = 14
        let lblText = ""
        let showPct = false
        if (expanded && (fullLabel.length + pctStr.length + 1) * charW + padW <= segPx) {
          lblText = fullLabel
          showPct = true
        } else if ((fnLabel.length + pctStr.length + 1) * charW + padW <= segPx) {
          lblText = fnLabel
          showPct = true
        } else if (fnLabel.length * charW + padW <= segPx) {
          lblText = fnLabel
          showPct = false
        } else if (selfPct >= 5) {
          showPct = true
        }
        const tip = `${frame.contractName}.${frame.functionName}() · ${selfGas.toLocaleString("en-US")} self gas (${selfPct}%) · ${frame.gasUsed.toLocaleString("en-US")} total`
        return h.button
          .class("stax-flame-seg")
          .attr("type", "button")
          .attr("role", "option")
          .attr("title", tip)
          .attr("aria-label", tip)
          .attr("data-flame-frame", frame.id)
          .attr("data-i", String(idx))
          .attr("data-d", String(Math.min(3, frame.depth)))
          .attr("data-status", status)
          .attr("aria-selected", selected ? "true" : "false")
          .attr("style", `--g:${Math.max(selfGas, 1)};--d:${Math.min(3, frame.depth)}`)
          .on(
            "click",
            allowInteractive
              ? HostMsg.SimUi({ op: "select", arg: frame.id })
              : HostMsg.SelectApprovalTraceTab({ tab: "trace" }),
          )
          .children(
            ...(lblText || showPct
              ? [
                  h.span.class("stax-flame-lbl").children(
                    ...(lblText ? [h.span.class("stax-flame-name").children(lblText)] : []),
                    ...(showPct ? [h.span.class("stax-flame-pct").children(pctStr)] : []),
                  ),
                ]
              : []),
          )
      }),
    )
}

function renderRunDiffGhost(
  h: H,
  prev: FullSimulationTraceModel | null,
  curr: FullSimulationTraceModel,
  showDiffGhosts: boolean,
) {
  if (!prev || prev.runNumber === curr.runNumber || !showDiffGhosts) return null
  const parts: Array<{ text: string; tone: "neutral" | "good" | "bad" }> = []

  if (prev.succeeded !== curr.succeeded) {
    parts.push({
      text: `${prev.succeeded ? "Passed" : "Reverted"} \u2192 ${curr.succeeded ? "Passed" : "Reverted"}`,
      tone: curr.succeeded ? "good" : "bad",
    })
  }
  if (prev.gasLimitNum !== curr.gasLimitNum) {
    parts.push({
      text: `gas limit ${prev.gasLimit} \u2192 ${curr.gasLimit}`,
      tone: "neutral",
    })
  }
  if (prev.succeeded && curr.succeeded && prev.gasUsedNum !== curr.gasUsedNum) {
    const delta = curr.gasUsedNum - prev.gasUsedNum
    const sign = delta > 0 ? "+" : "\u2212"
    parts.push({
      text: `${sign}${Math.abs(delta).toLocaleString("en-US")} gas`,
      tone: delta < 0 ? "good" : "neutral",
    })
  }
  if (prev.valueEth !== curr.valueEth) {
    parts.push({ text: `${prev.valueEth} \u2192 ${curr.valueEth} ETH`, tone: "neutral" })
  }
  if (prev.blockNumber !== curr.blockNumber) {
    parts.push({ text: `block #${Number(curr.blockNumber).toLocaleString("en-US")}`, tone: "neutral" })
  }
  if (parts.length === 0) {
    parts.push({ text: "identical state", tone: "neutral" })
  }

  return h.span.class("stax-run-ghost").attr("data-run-diff", "").children(
    h.span.class("stax-run-ghost-tag").children(`Run #${prev.runNumber}\u2192#${curr.runNumber}`),
    ...parts.map((p) => h.span.class("stax-run-ghost-item").attr("data-tone", p.tone).children(p.text)),
  )
}

function renderNetWalletStrip(
  h: H,
  trace: FullSimulationTraceModel,
  prev: FullSimulationTraceModel | null,
  showDiffGhosts: boolean,
) {
  const fromLower = trace.from.toLowerCase()
  const userChanges = trace.tokenChanges.filter((t) => t.account.toLowerCase() === fromLower)
  const isApprove = trace.decodedCall.selector.toLowerCase() === "0x095ea7b3"
  const isUnlimitedApprove = trace.warnings.some((w) => /unlimited/i.test(w))
  const tokSym = trace.toSymbol ?? trace.toLabel.replace(/\s*\(.*\)$/, "")
  const diffGhost = renderRunDiffGhost(h, prev, trace, showDiffGhosts)

  return h.div.class("stax-net").attr("data-flow-schematic", "").children(
    h.span.class("stax-net-label").children("Net"),
    ...(userChanges.length > 0
      ? userChanges.map((tc) =>
          h.span
            .class("stax-net-amt")
            .attr("data-dir", !tc.verified ? "danger" : tc.direction)
            .children(
              dualValue(
                h,
                formatSignedDelta(tc, true),
                `${tc.direction === "in" && !tc.deltaRaw.startsWith("+") ? "+" : ""}${tc.deltaRaw} ${tc.symbol === "ETH" ? "wei" : `raw ${tc.symbol}`}`,
              ),
            ),
        )
      : isApprove
        ? [
            h.span
              .class("stax-net-amt")
              .attr("data-dir", isUnlimitedApprove ? "danger" : "out")
              .children(
                isUnlimitedApprove
                  ? `Unlimited ${tokSym} allowance`
                  : `Bounded ${tokSym} allowance`,
              ),
          ]
        : [
            h.span.class("stax-net-amt").attr("data-dir", "neutral").children(
              trace.succeeded ? "No token balance change" : "No state mutated (reverted)",
            ),
          ]),
    ...(trace.gasCostEth && trace.gasCostEth !== "0"
      ? [h.span.class("stax-net-gas").children(`\u2212${trace.gasCostEth} ETH gas`)]
      : []),
    ...(diffGhost ? [diffGhost] : []),
  )
}

function renderCallWaterfallTab(
  h: H,
  trace: FullSimulationTraceModel,
  selectedFrameId: string,
  expandedFrameId: string,
  copiedTag: string,
  allowInteractive: boolean,
  compactFx: boolean,
) {
  const frames = trace.callTrace ?? []
  if (frames.length === 0) {
    return h.p.class("stax-sim-empty").children("No execution frames recorded.")
  }

  const totalGas = Math.max(1, trace.gasUsedNum || frames[0]!.gasUsed || 1)
  const hasRevert = frames.some((f) => !f.succeeded)
  const isOog = !trace.succeeded && trace.gasUsedNum >= trace.gasLimitNum && trace.gasLimitNum > 0
  let failIdx = -1
  const errorPathIds = new Set<string>()
  if (hasRevert) {
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      if (!frames[i]!.succeeded) {
        failIdx = i
        break
      }
    }
    if (failIdx >= 0) {
      let targetDepth = frames[failIdx]!.depth
      errorPathIds.add(frames[failIdx]!.id)
      for (let i = failIdx - 1; i >= 0; i -= 1) {
        if (frames[i]!.depth < targetDepth) {
          errorPathIds.add(frames[i]!.id)
          targetDepth = frames[i]!.depth
        }
      }
    }
  }

  const renderInlineDetail = (frame: TraceCallFrameModel) => {
    const frameWrites = trace.storageDiffs.filter((s) => s.frameId === frame.id)
    const frameLogs = trace.logs.filter((l) => l.frameId === frame.id)
    const selfGas = frame.gasSelf ?? frame.gasUsed
    const selfPct = Math.round((selfGas / totalGas) * 100)
    const startOffset = frame.gasStart ?? 0

    return h.li
      .class("stax-wf-detail")
      .attr("data-frame-detail", frame.id)
      .attr("data-status", frame.succeeded ? "ok" : "revert")
      .attr("style", `--d:${frame.depth}`)
      .children(
        h.dl.class("stax-kv").children(
          h.dt.children("target"),
          h.dd.children(
            copyEntity(
              h,
              dualValue(h, `${frame.contractName} (${shortHex(frame.contractAddress)})`, frame.contractAddress),
              frame.contractAddress,
              `frame:to:${frame.id}`,
              copiedTag,
              allowInteractive,
            ),
          ),
          h.dt.children("call"),
          h.dd.children(
            copyEntity(
              h,
              dualValue(
                h,
                [
                  frame.callType,
                  frame.selector,
                  frame.valueEth ? `value ${frame.valueEth} ETH` : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
                `${frame.callType} ${frame.selector ?? "0x"} value=${frame.valueEth ?? "0"} ETH`,
              ),
              frame.selector ?? frame.functionName,
              `frame:sel:${frame.id}`,
              copiedTag,
              allowInteractive,
            ),
          ),
          ...(frame.argsPreview
            ? [h.dt.children("args"), h.dd.children(frame.argsPreview)]
            : []),
          h.dt.children(frame.succeeded ? "returns" : "revert"),
          h.dd.class(frame.succeeded ? "" : "stax-kv-danger").children(
            frame.succeeded ? (frame.returnData ?? "0x") : (frame.revertReason ?? "Execution reverted"),
          ),
          h.dt.children("gas"),
          h.dd.children(
            `${frame.gasUsed.toLocaleString("en-US")} inclusive · ${selfGas.toLocaleString("en-US")} self (${selfPct}%) · entry +${startOffset.toLocaleString("en-US")}`,
          ),
          ...(frameWrites.length > 0
            ? [
                h.dt.children(
                  allowInteractive
                    ? h.button
                        .class("stax-kv-jump")
                        .attr("type", "button")
                        .on("click", HostMsg.SelectSimulatorTab({ tab: "storage" }))
                        .children("sstore \u2197")
                    : "sstore",
                ),
                h.dd.children(
                  ...frameWrites.map((w) => {
                    const [pref, bef, aft] = dedupeDecoded(w.decodedBefore, w.decodedAfter)
                    return h.div.class("stax-kv-sub").children(
                      `${w.slotLabel}: ${pref ? `${pref} ` : ""}${bef} \u2192 ${aft}`,
                    )
                  }),
                ),
              ]
            : []),
          ...(frameLogs.length > 0
            ? [
                h.dt.children(
                  allowInteractive
                    ? h.button
                        .class("stax-kv-jump")
                        .attr("type", "button")
                        .on("click", HostMsg.SelectSimulatorTab({ tab: "logs" }))
                        .children("logs \u2197")
                    : "logs",
                ),
                h.dd.children(
                  ...frameLogs.map((l) =>
                    h.div.class("stax-kv-sub").children(
                      `${l.eventName}(${l.args.map((a) => `${a.name}=${a.display ?? shortHex(a.value)}`).join(", ")})`,
                    ),
                  ),
                ),
              ]
            : []),
        ),
      )
  }

  return h.div.class("stax-wf-wrap").children(
    h.div.class("stax-wf-axis").attr("aria-hidden", "true").children(
      h.span.children("Op"),
      h.span.children("Call"),
      h.span.children("Effects"),
      h.span.attr("data-num", "").children("Gas"),
      h.span.class("stax-wf-axis-scale").children(
        h.span.children("0"),
        h.span.children(trace.gasUsed),
      ),
    ),
    h.ol
      .class("stax-wf")
      .attr("role", "tree")
      .attr("data-call-waterfall", "")
      .attr("data-has-revert", hasRevert ? "true" : "false")
      .attr("data-oog", isOog ? "true" : "false")
      .children(
        ...frames.flatMap((frame, idx) => {
          const g0 = Math.max(0, Math.min(0.98, (frame.gasStart ?? 0) / totalGas))
          const gw = Math.max(0.015, Math.min(1 - g0, frame.gasUsed / totalGas))
          const isSelected = selectedFrameId === frame.id
          const isExpanded = expandedFrameId === frame.id
          const onErrorPath = !hasRevert || errorPathIds.has(frame.id)
          const isOriginRevert = idx === failIdx
          const opDisplay = frame.succeeded ? (OP_ABBR[frame.callType] ?? frame.callType) : "REVERT"
          const fxParts: Array<string> = []
          if (frame.sstoreCount > 0) fxParts.push(compactFx ? `${frame.sstoreCount}S` : `${frame.sstoreCount} sstore`)
          if (frame.logCount > 0) fxParts.push(compactFx ? `${frame.logCount}L` : `${frame.logCount} log`)

          const rowNode = h.li
            .class("stax-wf-row")
            .attr("role", "treeitem")
            .attr("tabindex", isSelected ? "0" : "-1")
            .attr("data-frame", frame.id)
            .attr("data-i", String(idx))
            .attr("data-depth", String(frame.depth))
            .attr("data-status", frame.succeeded ? "ok" : "revert")
            .attr("data-error-path", onErrorPath ? "true" : undefined)
            .attr("data-revert-origin", isOriginRevert ? "" : undefined)
            .attr("data-no-fx", fxParts.length === 0 ? "" : undefined)
            .attr("aria-selected", isSelected ? "true" : "false")
            .attr("aria-expanded", isExpanded ? "true" : "false")
            .attr("style", `--d:${frame.depth};--g0:${g0.toFixed(4)};--gw:${gw.toFixed(4)}`)
            .on(
              "click",
              allowInteractive
                ? HostMsg.SimUi({ op: "select", arg: frame.id })
                : HostMsg.SelectApprovalTraceTab({ tab: "trace" }),
            )
            .children(
              h.span
                .class("stax-wf-op")
                .attr("title", frame.succeeded ? frame.callType : "REVERT")
                .attr("data-kind", frame.succeeded ? frame.callType : "REVERT")
                .children(opDisplay),
              h.span.class("stax-wf-call").children(
                h.span.class("stax-wf-fn-head").children(
                  h.span.class("stax-dual").children(
                    h.span.class("v-dec").children(
                      h.span.class("stax-wf-contract").children(`${frame.contractName}.`),
                      h.span.class("stax-wf-fn").children(frame.functionName),
                    ),
                    h.span.class("v-raw").children(
                      `${shortHex(frame.contractAddress)}.${frame.selector ?? frame.functionName}`,
                    ),
                  ),
                ),
                ...(frame.valueEth
                  ? [h.span.class("stax-wf-val-inline").children(`{${frame.valueEth} ETH}`)]
                  : []),
                h.span.class("stax-wf-args-inline").children(
                  frame.argsPreview ? `(${frame.argsPreview})` : "()",
                ),
              ),
              h.span.class("stax-wf-fx").children(fxParts.join(" · ")),
              h.span.class("stax-wf-gasnum").children(frame.gasUsed.toLocaleString("en-US")),
              h.span.class("stax-wf-gasbar").attr("aria-hidden", "true").children(h.span.class("stax-wf-gasbar-i")),
            )

          return isExpanded && allowInteractive ? [rowNode, renderInlineDetail(frame)] : [rowNode]
        }),
      ),
  )
}

function renderBalancesTab(
  h: H,
  trace: FullSimulationTraceModel,
  copiedTag: string,
  allowCopy: boolean,
  compact: boolean,
) {
  const fromLower = trace.from.toLowerCase()
  const groups = new Map<string, { label: string; isSender: boolean; items: Array<TraceTokenChangeModel> }>()
  for (const tc of trace.tokenChanges) {
    const key = tc.account.toLowerCase()
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(tc)
    } else {
      groups.set(key, {
        label: key === fromLower ? "Your wallet" : tc.accountLabel,
        isSender: key === fromLower,
        items: [tc],
      })
    }
  }
  const ordered = [...groups.entries()].sort((a, b) => Number(b[1].isSender) - Number(a[1].isSender))
  const hasSenderMeta = trace.succeeded && (trace.gasCostEth || trace.senderNonce !== undefined)

  if (trace.tokenChanges.length === 0) {
    return h.div.class("stax-ledger", compact ? "stax-ledger-compact" : "").children(
      h.p.class("stax-sim-empty").children("No ERC-20 or native ETH balance changes in this execution."),
      ...(hasSenderMeta
        ? [
            h.div.class("stax-ledger-acct-meta").children(
              ...(trace.gasCostEth ? [h.span.children(`Gas fee \u2212${trace.gasCostEth} ETH`)] : []),
              ...(trace.senderNonce !== undefined
                ? [h.span.children(`Nonce ${trace.senderNonce} \u2192 ${trace.senderNonce + 1}`)]
                : []),
            ),
          ]
        : []),
    )
  }

  return h.div.class("stax-ledger", compact ? "stax-ledger-compact" : "").children(
    h.div.class("stax-ledger-colhead").children(
      h.span.children("Token"),
      h.span.attr("data-num", "").children("Before"),
      h.span.attr("data-num", "").children("After"),
      h.span.attr("data-num", "").children("\u0394"),
    ),
    ...ordered.flatMap(([addr, grp]) => [
      h.div.class("stax-ledger-group-head").attr("data-wallet-owner", grp.isSender ? "self" : "counterparty").children(
        h.span.class("stax-ledger-acct").children(grp.label),
        copyEntity(
          h,
          dualValue(h, shortHex(addr), addr),
          addr,
          `acct:${addr}`,
          copiedTag,
          allowCopy,
          "stax-copy stax-ledger-addr",
        ),
      ),
      ...grp.items.map((tc) => {
        const beforeFmt = tc.balanceKnown === false ? "unknown" : formatAmount(tc.beforeRaw, tc.decimals)
        const afterFmt = tc.balanceKnown === false ? "unknown" : formatAmount(tc.afterRaw, tc.decimals)
        const deltaFmt = formatSignedDelta(tc, false)
        const listTooltip = tc.verified
          ? `Verified on: ${tc.tokenLists.join(", ")}`
          : "Unverified token: not found on popular token lists"
        const deltaDir = !tc.verified ? "danger" : tc.direction
        return h.div
          .class("stax-ledger-row")
          .attr("data-owner", grp.isSender ? "self" : "counterparty")
          .attr("data-token-change", tc.symbol)
          .attr("data-token-verified", tc.verified ? "true" : "false")
          .children(
            h.div.class("stax-ledger-tok").children(
              copyEntity(
                h,
                dualValue(h, tc.symbol, shortHex(tc.tokenAddress)),
                tc.tokenAddress,
                `tok:${addr}:${tc.tokenAddress}`,
                copiedTag,
                allowCopy,
                "stax-copy stax-ledger-sym",
              ),
              h.span.class("stax-ledger-name").children(tc.name),
              tc.verified
                ? h.span.class("stax-ledger-prov").attr("title", listTooltip).children(`\u2713${tc.tokenLists.length}`)
                : h.span.class("stax-ledger-unver").attr("title", listTooltip).children("unverified"),
            ),
            h.span.class("stax-ledger-num").attr("data-num", "").children(dualValue(h, beforeFmt, tc.beforeRaw)),
            h.span.class("stax-ledger-num").attr("data-num", "").children(dualValue(h, afterFmt, tc.afterRaw)),
            h.span
              .class("stax-ledger-delta")
              .attr("data-num", "")
              .attr("data-dir", deltaDir)
              .children(dualValue(h, deltaFmt, tc.deltaRaw)),
          )
      }),
      ...(grp.isSender && hasSenderMeta
        ? [
            h.div.class("stax-ledger-acct-meta").children(
              ...(trace.gasCostEth ? [h.span.children(`Gas fee \u2212${trace.gasCostEth} ETH`)] : []),
              ...(trace.senderNonce !== undefined
                ? [h.span.children(`Nonce ${trace.senderNonce} \u2192 ${trace.senderNonce + 1}`)]
                : []),
            ),
          ]
        : []),
    ]),
  )
}

function renderStorageTab(
  h: H,
  trace: FullSimulationTraceModel,
  copiedTag: string,
  allowCopy: boolean,
) {
  if (trace.storageDiffs.length === 0) {
    return h.p.class("stax-sim-empty").children("No contract storage slots mutated.")
  }

  const byContract = new Map<string, { name: string; items: Array<TraceStorageDiffModel> }>()
  for (const s of trace.storageDiffs) {
    const k = s.contractAddress.toLowerCase()
    const hit = byContract.get(k)
    if (hit) hit.items.push(s)
    else byContract.set(k, { name: s.contractName, items: [s] })
  }

  return h.div.class("stax-slot-groups").children(
    ...[...byContract.entries()].flatMap(([addr, grp]) => [
      h.div.class("stax-ledger-group-head").children(
        h.span.class("stax-ledger-acct").children(grp.name),
        copyEntity(
          h,
          dualValue(h, shortHex(addr), addr),
          addr,
          `stacct:${addr}`,
          copiedTag,
          allowCopy,
          "stax-copy stax-ledger-addr",
        ),
      ),
      ...grp.items.map((diff, idx) => {
        const copyId = `slot:${addr}:${idx}`
        const aligned = formatAlignedWords(diff.before, diff.after)
        const isDangerVal = /MAX_UINT256|unlimited/i.test(diff.decodedAfter)
        const [decPref, decBef, decAft] = dedupeDecoded(diff.decodedBefore, diff.decodedAfter)
        const oldDiff = rleHex(aligned.beforeChanged || "0")
        const newDiff = rleHex(aligned.afterChanged || "0")
        return h.div.class("stax-slot-row").attr("data-storage-diff", String(idx)).children(
          h.div.class("stax-slot-head").children(
            h.span.class("stax-slot-id").children(
              h.span.class("stax-slot-var").attr("title", diff.slotLabel).children(diff.slotLabel),
              copyEntity(
                h,
                dualValue(h, shortHex(diff.slot), diff.slot),
                diff.slot,
                copyId,
                copiedTag,
                allowCopy,
                "stax-copy stax-slot-hash",
              ),
            ),
            h.span.class("stax-slot-dec").children(
              ...(decPref ? [h.span.class("stax-slot-before").children(`${decPref} `)] : []),
              h.span.class("stax-slot-before").children(decBef),
              h.span.class("stax-slot-arrow").children("\u2192"),
              h.span
                .class("stax-slot-after")
                .attr("data-danger", isDangerVal ? "true" : "false")
                .children(decAft),
            ),
          ),
          ...(diff.slotDerivation
            ? [h.div.class("stax-slot-deriv").children(diff.slotDerivation)]
            : []),
          h.div.class("stax-slot-stack").children(
            h.div.class("stax-slot-wordline", "stax-slot-word-old").children(
              h.span.class("stax-slot-sign").children("\u2212"),
              h.span.class("stax-slot-prefix").children("0x"),
              ...(aligned.leadZeros > 0
                ? [h.span.class("stax-slot-zeros").children(`0{${aligned.leadZeros}}`)]
                : []),
              ...(aligned.samePrefix ? [h.span.class("stax-slot-same").children(aligned.samePrefix)] : []),
              h.span.class("stax-slot-diff-old").children(oldDiff),
            ),
            h.div.class("stax-slot-wordline", "stax-slot-word-new").children(
              h.span.class("stax-slot-sign").children("+"),
              h.span.class("stax-slot-prefix").children("0x"),
              ...(aligned.leadZeros > 0
                ? [h.span.class("stax-slot-zeros").children(`0{${aligned.leadZeros}}`)]
                : []),
              ...(aligned.samePrefix ? [h.span.class("stax-slot-same").children(aligned.samePrefix)] : []),
              h.span
                .class("stax-slot-diff-new")
                .attr("data-danger", isDangerVal ? "true" : "false")
                .children(newDiff),
            ),
          ),
        )
      }),
    ]),
  )
}

function renderCalldataAbiTab(
  h: H,
  trace: FullSimulationTraceModel | null,
  decoded: DecodedCalldataModel | null,
  rawCalldata: string,
  sim: HostModel["simulator"] | null,
  copiedTag: string,
  allowEncoder: boolean,
) {
  const { selector, words } = sliceCalldataWords(decoded?.rawCalldata ?? rawCalldata)
  const canBrushWords = Boolean(decoded && words.length === decoded.params.length)
  const wordOffset = (idx: number) => `0x${(4 + idx * 32).toString(16).padStart(2, "0")}`
  const sourceLabel = decoded ? (ABI_SOURCE_LABEL[decoded.abiSource] ?? decoded.abiSource) : ""

  return h.div.class("stax-abi-pane").children(
    ...(decoded
      ? [
          h.div.class("stax-abi-head").children(
            h.div.class("stax-abi-sig-top").children(
              h.span.class("stax-abi-sel-badge").children(decoded.selector),
              h.span.class("stax-abi-fn-name").children(decoded.functionName),
              h.span.class("stax-abi-src-pill").children(sourceLabel),
              h.span.class("stax-spacer"),
              ...(trace
                ? [
                    copyEntity(
                      h,
                      "Copy cast call",
                      castRepro(trace, sim),
                      "cast",
                      copiedTag,
                      allowEncoder,
                      "stax-copy stax-slot-hash",
                    ),
                  ]
                : []),
              copyEntity(
                h,
                `Copy calldata (${Math.max(0, (decoded.rawCalldata.length - 2) / 2)} B)`,
                decoded.rawCalldata,
                "calldata",
                copiedTag,
                allowEncoder,
                "stax-copy stax-slot-hash",
              ),
            ),
            h.div.class("stax-abi-sig-text").children(decoded.signature),
          ),
          ...(decoded.params.length > 0
            ? [
                h.div.class("stax-param-table").children(
                  h.div.class("stax-param-head").children(
                    h.span.children("Parameter"),
                    h.span.children("Type"),
                    h.span.children("Value"),
                  ),
                  ...decoded.params.map((p, idx) => {
                    const dotIdx = p.name.lastIndexOf(".")
                    const nameNode =
                      dotIdx > 0
                        ? h.span.class("stax-param-name").children(
                            h.span.class("stax-param-prefix").children(p.name.slice(0, dotIdx + 1)),
                            p.name.slice(dotIdx + 1),
                          )
                        : h.span.class("stax-param-name").children(p.name)
                    return h.div
                      .class("stax-param-tr")
                      .attr("data-i", canBrushWords ? String(idx) : undefined)
                      .children(
                        nameNode,
                        h.span.class("stax-param-type").children(p.type),
                        h.div.class("stax-param-val-col").children(
                          copyEntity(
                            h,
                            dualValue(h, p.display ?? p.value, p.value),
                            p.value,
                            `param:${idx}`,
                            copiedTag,
                            allowEncoder,
                            "stax-copy stax-param-val",
                          ),
                        ),
                      )
                  }),
                ),
              ]
            : [h.p.class("stax-sim-empty").children("Zero calldata parameters (no-arg call or ETH transfer).")]),
          ...(words.length > 0
            ? [
                h.div.class("stax-word-map").children(
                  h.div.class("stax-word-map-head").children(
                    h.span.children(`32-byte ABI words (${words.length})`),
                    h.span.class("stax-word-sel-chip").children(`selector ${selector}`),
                  ),
                  h.div.class("stax-word-grid").children(
                    ...words.slice(0, 10).map((word, idx) => {
                      const pad = /^0+(?=.)/.exec(word)?.[0] ?? ""
                      return h.div
                        .class("stax-word-row")
                        .attr("data-i", canBrushWords ? String(idx) : undefined)
                        .children(
                          h.span.class("stax-word-idx").children(wordOffset(idx)),
                          h.code.class("stax-word-hex").children(
                            ...(pad ? [h.span.class("stax-word-pad").children(pad)] : []),
                            word.slice(pad.length),
                          ),
                        )
                    }),
                    ...(words.length > 10
                      ? [h.div.class("stax-word-more").children(`+ ${words.length - 10} more words`)]
                      : []),
                  ),
                ),
              ]
            : []),
        ]
      : [h.p.class("stax-sim-empty").children("Paste calldata or run a simulation to auto-decode ABI parameters.")]),

    ...(allowEncoder && sim
      ? [
          h.div.class("stax-encoder-section").children(
            h.div.class("stax-encoder-head").children(
              h.span.class("stax-encoder-title").children("ABI encoder & decoder"),
              h.button
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-toggle-abi-studio", "")
                .on("click", HostMsg.SimUi({ op: "abiStudio" }))
                .children(sim.abiStudioOpen ? "Hide encoder" : "Encode / edit params"),
            ),
            ...(sim.abiStudioOpen
              ? [
                  h.div.class("stax-encoder-body").children(
                    h.label.class("stax-sim-field").children(
                      h.span.class("stax-sim-field-label").children("Solidity signature"),
                      h.input
                        .class("stax-name-input", "stax-mono")
                        .attr("type", "text")
                        .attr("data-sim-signature", "")
                        .attr("placeholder", "function approve(address spender, uint256 amount)")
                        .value(sim.signature)
                        .on("input", ({ value }) =>
                          HostMsg.UpdateSimulatorField({ field: "signature", value }),
                        ),
                    ),
                    h.label.class("stax-sim-field").children(
                      h.span.class("stax-sim-field-label").children("Parameters (JSON array)"),
                      h.input
                        .class("stax-name-input", "stax-mono")
                        .attr("type", "text")
                        .attr("data-sim-args", "")
                        .attr("placeholder", '["0x...", "1000000"]')
                        .value(sim.argsJson)
                        .on("input", ({ value }) =>
                          HostMsg.UpdateSimulatorField({ field: "argsJson", value }),
                        ),
                    ),
                    h.div.class("stax-encoder-actions").children(
                      h.button
                        .class("stax-secondary-btn")
                        .attr("type", "button")
                        .attr("data-sim-encode-btn", "")
                        .on("click", HostMsg.RequestEncodeAbi())
                        .children("Encode ABI"),
                      h.button
                        .class("stax-text-btn")
                        .attr("type", "button")
                        .attr("data-sim-decode-btn", "")
                        .on("click", HostMsg.RequestDecodeAbi())
                        .children("Decode calldata"),
                      h.button
                        .class("stax-primary-btn")
                        .attr("type", "button")
                        .on("click", HostMsg.RequestRunSimulator())
                        .children("Simulate", h.span.class("stax-keyhint").children("\u2318\u21b5")),
                    ),
                  ),
                ]
              : []),
          ),
        ]
      : []),
  )
}

function renderLogsTab(
  h: H,
  trace: FullSimulationTraceModel,
  copiedTag: string,
  allowCopy: boolean,
) {
  if (trace.logs.length === 0) {
    return h.p.class("stax-sim-empty").children("No EVM event logs emitted.")
  }
  return h.div.class("stax-log-list").children(
    ...trace.logs.map((log, idx) =>
      h.div.class("stax-log-row").attr("data-trace-log", String(idx)).children(
        h.div.class("stax-log-head").children(
          h.span.class("stax-log-idx").children(`#${idx}`),
          h.span.class("stax-log-event").children(`${log.contractName}.${log.eventName}`),
          h.span.class("stax-log-sig").children(log.signature.replace(/^[^(]+/, "")),
          h.span.class("stax-spacer"),
          copyEntity(
            h,
            dualValue(h, `topic0 ${shortHex(log.topic0)}`, log.topic0),
            log.topic0,
            `topic:${idx}`,
            copiedTag,
            allowCopy,
            "stax-copy stax-slot-hash",
          ),
        ),
        h.dl.class("stax-kv", "stax-log-kv").children(
          ...log.args.flatMap((arg, aIdx) => [
            h.dt.children(arg.name),
            h.dd.children(
              copyEntity(
                h,
                dualValue(h, arg.display ?? arg.value, arg.value),
                arg.value,
                `logarg:${idx}:${aIdx}`,
                copiedTag,
                allowCopy,
              ),
            ),
          ]),
        ),
      ),
    ),
  )
}

function renderWhatsAbiTab(
  h: H,
  whatsAbi: WhatsAbiReportModel | null,
  copiedTag: string,
  allowLoadInEncoder: boolean,
) {
  if (!whatsAbi || whatsAbi.bytecodeBytes === 0) {
    return h.div.class("stax-wabi-empty").children(
      h.p.class("stax-sim-empty").children("No contract bytecode inspected yet."),
      ...(allowLoadInEncoder
        ? [
            h.button
              .class("stax-secondary-btn")
              .attr("type", "button")
              .attr("data-sim-whatsabi-btn", "")
              .on("click", HostMsg.RequestWhatsAbiExtract())
              .children("Extract WhatsABI from target bytecode"),
          ]
        : []),
    )
  }

  return h.div.class("stax-wabi-pane").children(
    h.div.class("stax-wabi-summary").children(
      h.span.class("stax-wabi-title").children("Voltaire WhatsABI"),
      h.span.class("stax-wabi-meta").children(
        `${whatsAbi.bytecodeBytes} B · ${whatsAbi.selectorCount} selectors · ${whatsAbi.eventCount} events · SSTORE ${whatsAbi.hasSstore ? "yes" : "no"} · SLOAD ${whatsAbi.hasSload ? "yes" : "no"}`,
      ),
    ),
    ...(whatsAbi.selectors.length > 0
      ? [
          h.div.class("stax-wabi-list").children(
            ...whatsAbi.selectors.map((s) =>
              h.div.class("stax-wabi-row").attr("data-whatsabi-selector", s.selector).children(
                copyEntity(
                  h,
                  h.span.class("stax-abi-sel-badge").children(s.selector),
                  s.selector,
                  `wabi:${s.selector}`,
                  copiedTag,
                  allowLoadInEncoder,
                ),
                h.span.class("stax-wabi-mut").children(s.stateMutability),
                h.span.class("stax-wabi-sig").children(s.signature ?? "Unknown 4-byte selector"),
                ...(allowLoadInEncoder && s.signature
                  ? [
                      h.button
                        .class("stax-wabi-use")
                        .attr("type", "button")
                        .attr("data-use-whatsabi-selector", s.selector)
                        .on(
                          "click",
                          HostMsg.UseWhatsAbiSelectorInEncoder({
                            signature: s.signature,
                            selector: s.selector,
                          }),
                        )
                        .children("Load in encoder"),
                    ]
                  : []),
              ),
            ),
          ),
        ]
      : []),
    ...(whatsAbi.events.length > 0
      ? [
          h.div.class("stax-wabi-list").children(
            ...whatsAbi.events.map((e, idx) =>
              h.div.class("stax-wabi-row").children(
                h.span.class("stax-wabi-ev-tag").children("EVENT"),
                h.span.class("stax-wabi-mut").children(""),
                h.span.class("stax-wabi-sig").children(e.signature ?? shortHex(e.topic0)),
                copyEntity(
                  h,
                  shortHex(e.topic0),
                  e.topic0,
                  `wabiev:${idx}`,
                  copiedTag,
                  allowLoadInEncoder,
                  "stax-copy stax-slot-hash",
                ),
              ),
            ),
          ),
        ]
      : []),
  )
}

export function renderTraceInspectorPro(
  h: H,
  trace: FullSimulationTraceModel | null,
  activeTab: TraceTab,
  onSelectTab: (tab: TraceTab) => HostMessage,
  options?: {
    readonly compact?: boolean
    readonly expanded?: boolean
    readonly sim?: HostModel["simulator"] | null
    readonly copiedTag?: string
    readonly decodedFallback?: DecodedCalldataModel | null
    readonly whatsAbiFallback?: WhatsAbiReportModel | null
  },
) {
  const compact = options?.compact === true
  const expanded = options?.expanded ?? !compact
  const copiedTag = options?.copiedTag ?? ""
  const sim = options?.sim ?? null
  const allowInteractive = sim !== null
  const decoded = trace?.decodedCall ?? options?.decodedFallback ?? null
  const whatsAbi = trace?.whatsAbi ?? options?.whatsAbiFallback ?? null
  const rawMode = sim?.rawMode === true
  const selectedFrameId = sim?.selectedFrameId || trace?.callTrace?.[0]?.id || "call-0"
  const expandedFrameId = sim?.expandedFrameId || ""

  const tabs: ReadonlyArray<readonly [TraceTab, string, number | null]> = [
    ["trace", "Trace", trace?.callTrace?.length ?? 0],
    ["tokens", "Balances", trace?.tokenChanges.length ?? 0],
    ["storage", "Storage", trace?.storageDiffs.length ?? 0],
    ["calldata", "Calldata", null],
    ["logs", "Logs", trace?.logs.length ?? 0],
    ["whatsabi", "WhatsABI", (whatsAbi?.selectorCount ?? 0) + (whatsAbi?.eventCount ?? 0)],
  ]

  return h.div
    .class("stax-trace-studio")
    .attr("data-trace-panel", "")
    .attr("data-compact", compact ? "true" : "false")
    .attr("data-raw", rawMode ? "true" : "false")
    .children(
      ...(compact && trace && trace.warnings.length > 0
        ? [
            h.ul.class("stax-verdict-alerts", "stax-compact-alerts").children(
              ...trace.warnings.map((w) => h.li.children(w)),
            ),
          ]
        : []),
      h.nav.class("stax-trace-tabbar").attr("role", "tablist").children(
        ...tabs.map(([id, label, count], idx) =>
          h.button
            .class("stax-trace-tab-btn")
            .attr("type", "button")
            .attr("role", "tab")
            .attr("data-trace-tab", id)
            .attr("title", allowInteractive ? `${label} (press ${idx + 1})` : label)
            .attr("aria-selected", activeTab === id ? "true" : "false")
            .attr("data-active", activeTab === id ? "true" : "false")
            .on("click", onSelectTab(id))
            .children(
              label,
              ...(count !== null
                ? [h.span.class("stax-tab-n").attr("data-zero", count === 0 ? "" : undefined).children(String(count))]
                : []),
            ),
        ),
        h.span.class("stax-spacer"),
        ...(allowInteractive
          ? [
              h.div
                .class("stax-rawtoggle")
                .attr("role", "group")
                .attr("aria-label", "Display format (press R)")
                .children(
                  h.button
                    .class("stax-rawtoggle-btn")
                    .attr("type", "button")
                    .attr("data-raw-toggle", "decoded")
                    .attr("aria-pressed", !rawMode ? "true" : "false")
                    .on("click", rawMode ? HostMsg.SimUi({ op: "raw" }) : HostMsg.SelectSimulatorTab({ tab: activeTab }))
                    .children("Decoded"),
                  h.button
                    .class("stax-rawtoggle-btn")
                    .attr("type", "button")
                    .attr("data-raw-toggle", "raw")
                    .attr("aria-pressed", rawMode ? "true" : "false")
                    .on("click", !rawMode ? HostMsg.SimUi({ op: "raw" }) : HostMsg.SelectSimulatorTab({ tab: activeTab }))
                    .children("Raw"),
                ),
            ]
          : []),
      ),
      h.div.class("stax-trace-stage").children(
        activeTab === "trace"
          ? trace
            ? renderCallWaterfallTab(h, trace, selectedFrameId, expandedFrameId, copiedTag, allowInteractive, compact || !expanded)
            : h.p.class("stax-sim-empty").children("Run a simulation to inspect the EVM call tree.")
          : activeTab === "tokens"
            ? trace
              ? renderBalancesTab(h, trace, copiedTag, allowInteractive, compact)
              : h.p.class("stax-sim-empty").children("Run a simulation to inspect token balance changes.")
            : activeTab === "storage"
              ? trace
                ? renderStorageTab(h, trace, copiedTag, allowInteractive)
                : h.p.class("stax-sim-empty").children("Run a simulation to inspect storage slot diffs.")
              : activeTab === "calldata"
                ? renderCalldataAbiTab(
                    h,
                    trace,
                    decoded,
                    decoded?.rawCalldata ?? sim?.calldata ?? "0x",
                    sim,
                    copiedTag,
                    allowInteractive,
                  )
                : activeTab === "logs"
                  ? trace
                    ? renderLogsTab(h, trace, copiedTag, allowInteractive)
                    : h.p.class("stax-sim-empty").children("Run a simulation to inspect emitted EVM logs.")
                  : renderWhatsAbiTab(h, whatsAbi, copiedTag, allowInteractive),
      ),
    )
}

function renderControlPanel(h: H, model: HostModel, expanded: boolean) {
  const sim = model.simulator
  const trace = sim.trace
  const gasDirty = Boolean(sim.gasLimit.trim() && !DEFAULT_GAS_LIMITS.has(sim.gasLimit.trim()))
  const valDirty = sim.activeWhatIf === "whale-5x"
  const balDirty = Boolean(sim.fromBalanceEth.trim())
  const blkDirty = Boolean(sim.blockNumber.trim())
  const codeDirty = Boolean(sim.bytecodeInput.trim())
  const toResolvedName =
    trace && trace.to.toLowerCase() === sim.to.trim().toLowerCase() && trace.toLabel && !trace.toLabel.startsWith("0x")
      ? trace.toLabel
      : ""

  const renderOverridesBody = () =>
    h.section.class("stax-sim-panel-block").attr("data-sim-overrides-panel", "").children(
      h.div.class("stax-sim-panel-head").children(
        h.span.class("stax-sim-panel-title").children("What-if state overrides"),
        h.button
          .class("stax-rail-link")
          .attr("type", "button")
          .attr("data-whatif", "reset")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "reset" }))
          .children("Reset"),
      ),
      h.div.class("stax-whatif-row").children(
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "whale-5x")
          .attr("title", "Re-quotes 5x swap size (0.5% slippage) with 10 ETH wallet balance override")
          .attr("aria-pressed", sim.activeWhatIf === "whale-5x" ? "true" : "false")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "whale-5x" }))
          .children(sim.activeWhatIf === "whale-5x" ? `5\u00d7 size · ${sim.valueEth} ETH` : "5\u00d7 size"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "oog")
          .attr("aria-pressed", sim.activeWhatIf === "oog" ? "true" : "false")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "oog" }))
          .children("Low gas (30k)"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "fund-10eth")
          .attr("aria-pressed", sim.activeWhatIf === "fund-10eth" || sim.fromBalanceEth.trim() === "10" ? "true" : "false")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "fund-10eth" }))
          .children("+10 ETH"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "next-block")
          .attr("aria-pressed", sim.activeWhatIf === "next-block" ? "true" : "false")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "next-block" }))
          .children("Block +1"),
      ),
      h.div.class("stax-sim-override-grid").children(
        h.label.class("stax-sim-field").attr("data-dirty", valDirty ? "true" : "false").children(
          h.span.class("stax-sim-field-label").children("Value (ETH)"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("data-sim-value", "")
            .attr("placeholder", "0.1")
            .value(sim.valueEth)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "valueEth", value })),
        ),
        h.label.class("stax-sim-field").attr("data-dirty", gasDirty ? "true" : "false").children(
          h.span.class("stax-sim-field-label").children("Gas limit"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("data-sim-gas", "")
            .attr("placeholder", "185000")
            .value(sim.gasLimit)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "gasLimit", value })),
        ),
        h.label.class("stax-sim-field").attr("data-dirty", balDirty ? "true" : "false").children(
          h.span.class("stax-sim-field-label").children("Wallet ETH"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("placeholder", "fork default")
            .value(sim.fromBalanceEth)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "fromBalanceEth", value })),
        ),
        h.label.class("stax-sim-field").attr("data-dirty", blkDirty ? "true" : "false").children(
          h.span.class("stax-sim-field-label").children("Block #"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("placeholder", model.explorerHeadBlock)
            .value(sim.blockNumber)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "blockNumber", value })),
        ),
      ),
    )

  const renderEnvelopeBody = () =>
    h.section.class("stax-sim-panel-block").attr("data-sim-composer-panel", "").children(
      h.div.class("stax-sim-panel-head").children(
        h.span.class("stax-sim-panel-title").children("Transaction"),
        h.div.class("stax-sim-mini-btns").children(
          h.button
            .class("stax-rail-link")
            .attr("type", "button")
            .attr("data-sim-decode-btn", "")
            .on("click", HostMsg.RequestDecodeAbi())
            .children("Decode"),
          h.button
            .class("stax-rail-link")
            .attr("type", "button")
            .attr("data-sim-whatsabi-btn", "")
            .on("click", HostMsg.RequestWhatsAbiExtract())
            .children("WhatsABI"),
        ),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-sim-field-label").children(
          toResolvedName
            ? `To · ${toResolvedName} · ${shortHex(sim.to.trim(), 6, 4)}`
            : sim.to.trim().length > 14
              ? `To · ${shortHex(sim.to.trim(), 8, 6)}`
              : "To",
        ),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-to", "")
          .attr("title", sim.to)
          .attr("placeholder", "0x...")
          .value(sim.to)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "to", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-sim-field-label").children("Calldata"),
        h.textarea
          .class("stax-name-input", "stax-mono", "stax-sim-calldata-area")
          .attr("rows", "4")
          .attr("data-sim-calldata", "")
          .attr("placeholder", "0x...")
          .value(sim.calldata)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "calldata", value })),
      ),
      h.label.class("stax-sim-field").attr("data-dirty", codeDirty ? "true" : "false").children(
        h.span.class("stax-sim-field-label").children("Bytecode override"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-bytecode", "")
          .attr("placeholder", "Optional EVM hex (e.g. 0x60006000fd)")
          .value(sim.bytecodeInput)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "bytecodeInput", value })),
      ),
    )

  if (expanded) {
    const showRevertKeys = Boolean(trace && !trace.succeeded)
    return h.aside.class("stax-sim-rail").children(
      h.div.class("stax-sim-rail-scroll").children(
        h.section.class("stax-sim-panel-block").children(
          h.div.class("stax-sim-panel-head").children(
            h.span.class("stax-sim-panel-title").children("Examples"),
          ),
          h.div.class("stax-sim-preset-list").children(
            ...SIM_PRESETS.map(([id, label]) =>
              h.button
                .class("stax-sim-preset-item")
                .attr("type", "button")
                .attr("data-sim-preset", id)
                .attr("data-active", sim.preset === id ? "true" : "false")
                .on("click", HostMsg.SelectSimulatorPreset({ preset: id }))
                .children(label),
            ),
          ),
        ),
        renderOverridesBody(),
        renderEnvelopeBody(),
      ),
      h.div.class("stax-sim-rail-foot").children(
        h.button
          .class("stax-primary-btn", "stax-sim-rail-run")
          .attr("type", "button")
          .attr("data-sim-run-btn", "")
          .on("click", HostMsg.RequestRunSimulator())
          .children("Resimulate", h.span.class("stax-keyhint").children("\u2318\u21b5")),
        h.div.class("stax-kbd-legend").children(
          h.span.children(h.span.class("stax-keyhint").children("J"), h.span.class("stax-keyhint").children("K"), "step"),
          h.span.children(h.span.class("stax-keyhint").children("\u21b5"), "inspect"),
          h.span.children(h.span.class("stax-keyhint").children("R"), "raw"),
          ...(showRevertKeys
            ? [
                h.span.children(h.span.class("stax-keyhint").children("E"), "rev"),
                ...(trace?.suggestedFix
                  ? [h.span.children(h.span.class("stax-keyhint").children("F"), "fix")]
                  : []),
              ]
            : []),
        ),
      ),
    )
  }

  return h.div.class("stax-sim-drawers").children(
    ...(sim.overridesOpen ? [renderOverridesBody()] : []),
    ...(sim.composerOpen ? [renderEnvelopeBody()] : []),
  )
}

export function renderSimulatorFramePro(h: H, model: HostModel, expanded: boolean) {
  const sim = model.simulator
  const trace = sim.trace
  const overrideCount = countActiveOverrides(sim)
  const verdictTone = trace ? computeVerdictTone(trace) : "idle"
  const verdictLabel =
    verdictTone === "idle"
      ? "Simulating"
      : verdictTone === "revert"
        ? "Reverted"
        : verdictTone === "danger"
          ? "Danger"
          : "Passed"
  const gasDanger = Boolean(trace && trace.gasLimitNum > 0 && trace.gasUsedNum / trace.gasLimitNum >= 0.9)
  const selectedFrameId = sim.selectedFrameId || trace?.callTrace?.[0]?.id || "call-0"

  // Deduplicate approval warning that restates the verdict headline
  const visibleWarnings =
    trace && trace.succeeded && trace.warnings.length > 0
      ? trace.decodedCall.selector.toLowerCase() === "0x095ea7b3" && trace.warnings.length > 1
        ? trace.warnings.filter((w) => !/^Unlimited\b/i.test(w))
        : trace.warnings
      : []

  const inlinePresetStrip = !expanded
    ? h.div.class("stax-sim-preset-strip").children(
        ...SIM_PRESETS.map(([id, label]) =>
          h.button
            .class("stax-sim-preset-tab")
            .attr("type", "button")
            .attr("data-sim-preset", id)
            .attr("data-active", sim.preset === id ? "true" : "false")
            .on("click", HostMsg.SelectSimulatorPreset({ preset: id }))
            .children(label),
        ),
      )
    : null

  const verdictChildren: Array<View.Input<HostMessage, never>> = trace
    ? [
        h.div.class("stax-verdict-line").children(
          h.span
            .class("stax-verdict-mark")
            .attr("data-trace-status", trace.succeeded ? "ok" : "revert")
            .children(verdictLabel),
          summarizeTraceSentence(h, trace, sim.previousTrace, sim.copiedTag, true),
          ...(expanded
            ? [
                h.div.class("stax-verdict-right").children(
                  h.span
                    .class("stax-verdict-gas")
                    .attr("data-high", gasDanger ? "true" : "false")
                    .children(`${trace.gasUsed} / ${trace.gasLimit} gas`),
                  ...(trace.suggestedFix
                    ? [
                        h.button
                          .class("stax-fix-btn")
                          .attr("type", "button")
                          .attr("data-apply-revert-fix", "")
                          .on("click", HostMsg.ApplyRevertFix())
                          .children(trace.suggestedFix.label, h.span.class("stax-keyhint").children("F")),
                      ]
                    : []),
                  ...(model.agentConnected
                    ? [
                        h.button
                          .class("stax-ask-agent-btn")
                          .attr("type", "button")
                          .attr("data-ask-agent-trace", "")
                          .on("click", HostMsg.AskAgentAboutTrace())
                          .children(`Ask ${model.agentName}`),
                      ]
                    : []),
                ),
              ]
            : trace.suggestedFix
              ? [
                  h.div.class("stax-verdict-right").children(
                    h.button
                      .class("stax-fix-btn")
                      .attr("type", "button")
                      .attr("data-apply-revert-fix", "")
                      .on("click", HostMsg.ApplyRevertFix())
                      .children(trace.suggestedFix.label, h.span.class("stax-keyhint").children("F")),
                  ),
                ]
              : []),
        ),
        ...(renderGasFlamebar(h, trace, selectedFrameId, true, expanded)
          ? [renderGasFlamebar(h, trace, selectedFrameId, true, expanded)!]
          : []),
        h.div.class("stax-verdict-foot").children(
          renderNetWalletStrip(h, trace, sim.previousTrace, sim.showDiffGhosts),
          ...(!expanded
            ? [
                h.div.class("stax-inline-actions").children(
                  h.span
                    .class("stax-verdict-gas")
                    .attr("data-high", gasDanger ? "true" : "false")
                    .children(`${trace.gasUsed} gas`),
                  ...(model.agentConnected
                    ? [
                        h.button
                          .class("stax-ask-agent-btn")
                          .attr("type", "button")
                          .attr("data-ask-agent-trace", "")
                          .on("click", HostMsg.AskAgentAboutTrace())
                          .children(`Ask ${model.agentName}`),
                      ]
                    : []),
                  h.button
                    .class("stax-inline-act")
                    .attr("type", "button")
                    .attr("data-toggle-overrides", "")
                    .attr("data-open", sim.overridesOpen ? "true" : "false")
                    .on("click", HostMsg.SimUi({ op: "overrides" }))
                    .children(overrideCount > 0 ? `Overrides (${overrideCount})` : "Overrides"),
                  h.button
                    .class("stax-inline-act")
                    .attr("type", "button")
                    .attr("data-toggle-composer", "")
                    .attr("data-open", sim.composerOpen ? "true" : "false")
                    .on("click", HostMsg.SimUi({ op: "composer" }))
                    .children("Edit"),
                  h.button
                    .class("stax-inline-run")
                    .attr("type", "button")
                    .attr("data-sim-run-btn", "")
                    .on("click", HostMsg.RequestRunSimulator())
                    .children("Resimulate", h.span.class("stax-keyhint").children("\u2318\u21b5")),
                ),
              ]
            : []),
        ),
        ...(visibleWarnings.length > 0
          ? [h.ul.class("stax-verdict-alerts").children(...visibleWarnings.map((w) => h.li.children(w)))]
          : []),
      ]
    : [
        h.div.class("stax-verdict-line").children(
          h.span.class("stax-verdict-mark").children("Simulating"),
          h.p.class("stax-verdict-sentence").children("Running transaction on your local testnet\u2026"),
        ),
      ]

  const verdictBand = h.header
    .class("stax-verdict")
    .attr("data-verdict", verdictTone)
    .children(...verdictChildren)

  const mainCol = h.div.class("stax-sim-main-col").children(
    ...(!expanded ? [renderControlPanel(h, model, false)] : []),
    ...(sim.errorText ? [h.p.class("stax-verdict-alert", "stax-sim-err").children(sim.errorText)] : []),
    ...(trace || sim.decodedPreview || sim.whatsAbiPreview
      ? [
          renderTraceInspectorPro(
            h,
            trace,
            sim.activeTab,
            (tab) => HostMsg.SelectSimulatorTab({ tab }),
            {
              compact: false,
              expanded,
              sim,
              copiedTag: sim.copiedTag,
              decodedFallback: sim.decodedPreview,
              whatsAbiFallback: sim.whatsAbiPreview,
            },
          ),
        ]
      : []),
  )

  return h.div
    .class("stax-frame-body", "stax-sim-studio")
    .attr("data-simulator-workbench", "")
    .attr("data-expanded", expanded ? "true" : "false")
    .attr("data-verdict", verdictTone)
    .attr("data-raw", sim.rawMode ? "true" : "false")
    .children(
      ...(inlinePresetStrip ? [inlinePresetStrip] : []),
      verdictBand,
      mainCol,
      ...(expanded ? [renderControlPanel(h, model, true)] : []),
    )
}
