import type { Html } from "@effect/ui/html"
import {
  HostMsg,
  type DecodedCalldataModel,
  type FullSimulationTraceModel,
  type HostMessage,
  type HostModel,
  type TraceStorageDiffModel,
  type TraceTab,
  type TraceTokenChangeModel,
  type WhatsAbiReportModel,
} from "./model.ts"

type H = Html.H<HostMessage>

function shortHex(hex: string, head = 6, tail = 4): string {
  if (!hex || hex.length <= head + tail + 3) return hex
  const tailStr = tail > 0 ? hex.slice(-tail) : ""
  return `${hex.slice(0, head)}\u2026${tailStr}`
}

function formatGasPct(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0
  return Math.max(2, Math.min(100, Math.round((used / limit) * 100)))
}

function formatUnitsApprox(raw: string, decimals: number): string {
  try {
    const val = BigInt(raw)
    if (val === 0n) return "0"
    const neg = val < 0n
    const abs = neg ? -val : val
    const base = 10n ** BigInt(decimals)
    const whole = abs / base
    const frac = abs % base
    if (frac === 0n) return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}`
    const fracStr = frac.toString().padStart(decimals, "0").slice(0, 4).replace(/0+$/, "")
    return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${fracStr ? `.${fracStr}` : ""}`
  } catch {
    return raw
  }
}

function splitWordDiff(beforeHex: string, afterHex: string): { prefix: string; changed: string } {
  const b = beforeHex.toLowerCase()
  const a = afterHex.toLowerCase()
  let idx = 0
  const max = Math.min(b.length, a.length)
  while (idx < max && b[idx] === a[idx]) idx += 1
  if (idx <= 2) return { prefix: a.slice(0, 2), changed: a.slice(2) }
  return { prefix: a.slice(0, idx), changed: a.slice(idx) }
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
  if (g && g !== "185000" && g !== "65000" && g !== "85000" && g !== "55000") n += 1
  return n
}

function renderRunDiffRibbon(
  h: H,
  prev: FullSimulationTraceModel | null,
  curr: FullSimulationTraceModel,
) {
  if (!prev || prev.runNumber === curr.runNumber) return null
  const chips: Array<{ label: string; tone: "neutral" | "good" | "bad" }> = []

  if (prev.succeeded !== curr.succeeded) {
    chips.push({
      label: `Status ${prev.succeeded ? "Passed" : "Reverted"} \u2192 ${curr.succeeded ? "Passed" : "Reverted"}`,
      tone: curr.succeeded ? "good" : "bad",
    })
  }
  if (prev.gasUsedNum !== curr.gasUsedNum) {
    const delta = curr.gasUsedNum - prev.gasUsedNum
    const sign = delta > 0 ? "+" : ""
    chips.push({
      label: `Gas ${prev.gasUsed} \u2192 ${curr.gasUsed} (${sign}${delta.toLocaleString("en-US")})`,
      tone: !curr.succeeded ? "bad" : delta < 0 ? "good" : "neutral",
    })
  }
  if (prev.valueEth !== curr.valueEth) {
    chips.push({
      label: `Value ${prev.valueEth} \u2192 ${curr.valueEth} ETH`,
      tone: "neutral",
    })
  }
  if (prev.blockNumber !== curr.blockNumber) {
    chips.push({
      label: `Block #${prev.blockNumber} \u2192 #${curr.blockNumber}`,
      tone: "neutral",
    })
  }
  const prevOut = prev.tokenChanges.find((t) => t.account === prev.from && t.direction === "in")
  const currOut = curr.tokenChanges.find((t) => t.account === curr.from && t.direction === "in")
  if (prevOut && currOut && prevOut.deltaFormatted !== currOut.deltaFormatted) {
    chips.push({
      label: `Output ${prevOut.deltaFormatted} \u2192 ${currOut.deltaFormatted}`,
      tone: "good",
    })
  }

  if (chips.length === 0) {
    chips.push({ label: "Identical state transitions", tone: "neutral" })
  }

  return h.div.class("stax-sim-diff-ribbon").attr("data-run-diff", "").children(
    h.span.class("stax-sim-diff-label").children(`Run #${prev.runNumber} \u2192 #${curr.runNumber}`),
    h.div.class("stax-sim-diff-chips").children(
      ...chips.map((c) => h.span.class("stax-sim-diff-chip").attr("data-tone", c.tone).children(c.label)),
    ),
  )
}

function renderAssetFlowCard(h: H, trace: FullSimulationTraceModel, compact = false) {
  const userChanges = trace.tokenChanges.filter((t) => t.account.toLowerCase() === trace.from.toLowerCase())
  const counterpartyChanges = trace.tokenChanges.filter((t) => t.account.toLowerCase() !== trace.from.toLowerCase())
  const isApprove = trace.decodedCall.selector === "0x095ea7b3"
  const isUnlimitedApprove = trace.warnings.some((w) => /unlimited/i.test(w))

  const renderFlowTokenPill = (tc: TraceTokenChangeModel) =>
    h.div
      .class("stax-flow-delta")
      .attr("data-dir", tc.direction)
      .attr("data-verified", tc.verified ? "true" : "false")
      .children(
        h.span.class("stax-flow-delta-amt").children(tc.deltaFormatted),
        h.span.class("stax-flow-delta-meta").children(
          tc.verified ? tc.tokenLists[0] ?? "Verified" : "Unverified token",
        ),
      )

  return h.div
    .class("stax-flow-schematic")
    .attr("data-flow-schematic", "")
    .attr("data-compact", compact ? "true" : "false")
    .children(
      // Left node: Sender
      h.div.class("stax-flow-node").children(
        h.div.class("stax-flow-node-head").children(
          h.span.class("stax-flow-role").children("Sender"),
          h.span.class("stax-flow-addr").children(shortHex(trace.from)),
        ),
        h.div.class("stax-flow-node-title").children(trace.fromLabel || "Your Wallet"),
        h.div.class("stax-flow-deltas").children(
          ...(userChanges.length > 0
            ? userChanges.map(renderFlowTokenPill)
            : [
                h.div
                  .class("stax-flow-delta")
                  .attr("data-dir", "neutral")
                  .children(
                    h.span.class("stax-flow-delta-amt").children(isApprove ? "Allowance grant" : "No direct debit"),
                    h.span.class("stax-flow-delta-meta").children("Gas paid on local fork"),
                  ),
              ]),
        ),
      ),

      // Center rail: Method call connector
      h.div.class("stax-flow-rail").attr("data-status", trace.succeeded ? "ok" : "revert").children(
        h.span.class("stax-flow-selector").children(trace.decodedCall.selector),
        h.div.class("stax-flow-fn").children(`${trace.decodedCall.functionName || "call"}()`),
        h.div.class("stax-flow-arrow").attr("aria-hidden", "true").children(
          h.span.class("stax-flow-arrow-line"),
          h.span.class("stax-flow-arrow-head").children("\u2192"),
        ),
        h.div.class("stax-flow-rail-meta").children(
          trace.valueWei !== "0" ? `${trace.valueEth} ETH · ${trace.gasUsed} gas` : `${trace.gasUsed} gas`,
        ),
      ),

      // Right node: Target Contract / Protocol
      h.div.class("stax-flow-node").attr("data-risk", trace.toVerified ? "safe" : "warn").children(
        h.div.class("stax-flow-node-head").children(
          h.span
            .class("stax-flow-trust")
            .attr("data-verified", trace.toVerified ? "true" : "false")
            .children(trace.toVerified ? `Verified · ${trace.toProtocol}` : "Unverified contract"),
          h.span.class("stax-flow-addr").children(shortHex(trace.to)),
        ),
        h.div.class("stax-flow-node-title").children(trace.toLabel),
        h.div.class("stax-flow-deltas").children(
          ...(isApprove
            ? [
                h.div
                  .class("stax-flow-delta")
                  .attr("data-dir", isUnlimitedApprove ? "out" : "neutral")
                  .attr("data-verified", isUnlimitedApprove ? "false" : "true")
                  .children(
                    h.span
                      .class("stax-flow-delta-amt")
                      .children(isUnlimitedApprove ? "\u221e Unlimited Allowance" : "Bounded Allowance"),
                    h.span
                      .class("stax-flow-delta-meta")
                      .children(
                        trace.decodedCall.params[0]
                          ? `Spender ${shortHex(trace.decodedCall.params[0].value)}`
                          : "ERC-20 approval",
                      ),
                  ),
              ]
            : counterpartyChanges.length > 0
              ? counterpartyChanges.slice(0, 3).map(renderFlowTokenPill)
              : [
                  h.div
                    .class("stax-flow-delta")
                    .attr("data-dir", "neutral")
                    .children(
                      h.span.class("stax-flow-delta-amt").children(`${trace.storageDiffs.length} storage slots`),
                      h.span.class("stax-flow-delta-meta").children(`${trace.logs.length} emitted logs`),
                    ),
                ]),
        ),
      ),
    )
}

function renderCallWaterfallTab(h: H, trace: FullSimulationTraceModel) {
  const frames = trace.callTrace ?? []
  if (frames.length === 0) {
    return h.p.class("stax-sim-empty").children("No execution frames recorded.")
  }
  return h.div.class("stax-waterfall").attr("data-call-waterfall", "").children(
    ...frames.map((frame) => {
      const shareRatio = Math.max(0.04, Math.min(1, frame.gasSharePct / 100))
      return h.div
        .class("stax-wf-row")
        .attr("data-depth", String(Math.min(3, frame.depth)))
        .attr("data-status", frame.succeeded ? "ok" : "revert")
        .children(
          h.div.class("stax-wf-main").children(
            h.div.class("stax-wf-line").children(
              h.span
                .class("stax-wf-op")
                .attr("data-kind", frame.succeeded ? frame.callType : "REVERT")
                .children(frame.succeeded ? frame.callType : "REVERT"),
              h.span.class("stax-wf-contract").children(frame.contractName),
              h.span.class("stax-wf-dot").children("."),
              h.span.class("stax-wf-fn").children(frame.functionName),
              ...(frame.selector ? [h.span.class("stax-wf-sel").children(frame.selector)] : []),
              ...(frame.valueEth ? [h.span.class("stax-wf-val").children(`${frame.valueEth} ETH`)] : []),
            ),
            ...(frame.argsPreview
              ? [h.div.class("stax-wf-args").children(`(${frame.argsPreview})`)]
              : []),
            ...(frame.revertReason
              ? [h.div.class("stax-wf-revert").children(frame.revertReason)]
              : []),
          ),
          h.div.class("stax-wf-side").children(
            h.div.class("stax-wf-gas-head").children(
              h.span.class("stax-wf-gas-num").children(`${frame.gasUsed.toLocaleString("en-US")} gas`),
              h.span.class("stax-wf-gas-pct").children(`${frame.gasSharePct}%`),
            ),
            h.div.class("stax-wf-gas-track").children(
              h.span
                .class("stax-wf-gas-fill")
                .attr("data-status", frame.succeeded ? "ok" : "revert")
                .attr("style", `transform: scaleX(${shareRatio.toFixed(3)})`),
            ),
            ...(frame.sstoreCount > 0 || frame.logCount > 0
              ? [
                  h.div.class("stax-wf-effects").children(
                    ...(frame.sstoreCount > 0
                      ? [h.span.class("stax-wf-chip").children(`SSTORE \u00d7${frame.sstoreCount}`)]
                      : []),
                    ...(frame.logCount > 0
                      ? [h.span.class("stax-wf-chip").children(`LOG \u00d7${frame.logCount}`)]
                      : []),
                  ),
                ]
              : []),
          ),
        )
    }),
  )
}

function renderBalancesTab(
  h: H,
  trace: FullSimulationTraceModel,
  copiedTag: string,
  allowCopy: boolean,
) {
  if (trace.tokenChanges.length === 0) {
    return h.p.class("stax-sim-empty").children("No ERC-20 or native ETH balance changes in this execution.")
  }

  const groups = new Map<string, { label: string; isSender: boolean; items: Array<TraceTokenChangeModel> }>()
  for (const tc of trace.tokenChanges) {
    const key = tc.account.toLowerCase()
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(tc)
    } else {
      groups.set(key, {
        label: tc.accountLabel,
        isSender: key === trace.from.toLowerCase(),
        items: [tc],
      })
    }
  }
  const ordered = [...groups.entries()].sort((a, b) => Number(b[1].isSender) - Number(a[1].isSender))

  return h.div.class("stax-ledger-groups").children(
    ...ordered.map(([addr, grp]) =>
      h.div.class("stax-ledger-group").children(
        h.div.class("stax-ledger-group-head").children(
          h.span.class("stax-ledger-acct").children(
            grp.isSender ? `${grp.label} (Sender)` : grp.label,
          ),
          h.span.class("stax-ledger-addr").children(shortHex(addr, 8, 6)),
        ),
        h.div.class("stax-ledger-rows").children(
          ...grp.items.map((tc) => {
            const copyId = `tok:${tc.tokenAddress}`
            const beforeFmt = formatUnitsApprox(tc.beforeRaw, tc.decimals)
            const afterFmt = formatUnitsApprox(tc.afterRaw, tc.decimals)
            return h.div
              .class("stax-bal-row")
              .attr("data-token-change", tc.symbol)
              .attr("data-token-verified", tc.verified ? "true" : "false")
              .children(
                h.div.class("stax-bal-id").children(
                  h.span
                    .class("stax-bal-monogram")
                    .attr("data-verified", tc.verified ? "true" : "false")
                    .children(tc.symbol.slice(0, 4)),
                  h.div.class("stax-bal-info").children(
                    h.div.class("stax-bal-name-line").children(
                      h.span.class("stax-bal-name").children(tc.name),
                      h.span.class("stax-bal-sym").children(tc.symbol),
                      h.span.class("stax-bal-std").children(`${tc.standard.toUpperCase()} · ${tc.decimals}d`),
                    ),
                    h.div.class("stax-bal-lists").children(
                      ...(tc.verified
                        ? tc.tokenLists.map((listName) =>
                            h.span.class("stax-list-pill").attr("data-verified", "true").children(`\u2713 ${listName}`),
                          )
                        : [
                            h.span
                              .class("stax-list-pill")
                              .attr("data-verified", "false")
                              .children("Unverified · Not on popular token lists"),
                          ]),
                      ...(allowCopy
                        ? [
                            h.button
                              .class("stax-copy-micro")
                              .attr("type", "button")
                              .on("click", HostMsg.RequestCopySimText({ value: tc.tokenAddress, tag: copyId }))
                              .children(copiedTag === copyId ? "Copied" : shortHex(tc.tokenAddress)),
                          ]
                        : [h.span.class("stax-ledger-addr").children(shortHex(tc.tokenAddress))]),
                    ),
                  ),
                ),
                h.div.class("stax-bal-right").children(
                  h.span.class("stax-bal-delta").attr("data-dir", tc.direction).children(tc.deltaFormatted),
                  h.span.class("stax-bal-before-after").children(`${beforeFmt} \u2192 ${afterFmt}`),
                ),
              )
          }),
        ),
      ),
    ),
  )
}

function renderStorageTab(
  h: H,
  trace: FullSimulationTraceModel,
  copiedTag: string,
  allowCopy: boolean,
) {
  if (trace.storageDiffs.length === 0) {
    return h.p.class("stax-sim-empty").children("No storage slots mutated.")
  }

  const byContract = new Map<string, { name: string; items: Array<TraceStorageDiffModel> }>()
  for (const s of trace.storageDiffs) {
    const k = s.contractAddress.toLowerCase()
    const hit = byContract.get(k)
    if (hit) hit.items.push(s)
    else byContract.set(k, { name: s.contractName, items: [s] })
  }

  return h.div.class("stax-ledger-groups").children(
    ...[...byContract.entries()].map(([addr, grp]) =>
      h.div.class("stax-ledger-group").children(
        h.div.class("stax-ledger-group-head").children(
          h.span.class("stax-ledger-acct").children(grp.name),
          h.span.class("stax-ledger-addr").children(shortHex(addr, 8, 6)),
        ),
        h.div.class("stax-ledger-rows").children(
          ...grp.items.map((diff, idx) => {
            const copyId = `slot:${addr}:${idx}`
            const afterSplit = splitWordDiff(diff.before, diff.after)
            return h.div.class("stax-slot-card").attr("data-storage-diff", String(idx)).children(
              h.div.class("stax-slot-top").children(
                h.span.class("stax-slot-var").children(diff.slotLabel),
                ...(allowCopy
                  ? [
                      h.button
                        .class("stax-copy-micro")
                        .attr("type", "button")
                        .on("click", HostMsg.RequestCopySimText({ value: diff.slot, tag: copyId }))
                        .children(copiedTag === copyId ? "Copied slot" : `slot ${shortHex(diff.slot, 10, 6)}`),
                    ]
                  : [h.span.class("stax-ledger-addr").children(`slot ${shortHex(diff.slot, 10, 6)}`)]),
              ),
              h.div.class("stax-slot-decoded").children(
                h.span.class("stax-slot-before").children(diff.decodedBefore),
                h.span.class("stax-slot-arrow").children("\u2192"),
                h.span.class("stax-slot-after").children(diff.decodedAfter),
              ),
              h.div.class("stax-slot-words").children(
                h.span.class("stax-slot-word-before").children(shortHex(diff.before, 10, 8)),
                h.span.class("stax-slot-arrow").children("\u2192"),
                h.span.class("stax-slot-word-after").children(
                  afterSplit.prefix.length > 10 ? `${afterSplit.prefix.slice(0, 8)}\u2026` : afterSplit.prefix,
                  h.span.class("stax-slot-word-hl").children(
                    afterSplit.changed.length > 14 ? `\u2026${afterSplit.changed.slice(-12)}` : afterSplit.changed,
                  ),
                ),
              ),
            )
          }),
        ),
      ),
    ),
  )
}

function renderCalldataAbiTab(
  h: H,
  decoded: DecodedCalldataModel | null,
  rawCalldata: string,
  sim: HostModel["simulator"] | null,
  copiedTag: string,
  allowEncoder: boolean,
) {
  const { selector, words } = sliceCalldataWords(decoded?.rawCalldata ?? rawCalldata)
  return h.div.class("stax-abi-pane").children(
    ...(decoded
      ? [
          h.div.class("stax-abi-sig-card").children(
            h.div.class("stax-abi-sig-top").children(
              h.span.class("stax-abi-sel-badge").children(decoded.selector),
              h.span.class("stax-abi-fn-name").children(decoded.functionName),
              h.span.class("stax-abi-src-pill").children(decoded.abiSource),
              ...(allowEncoder
                ? [
                    h.button
                      .class("stax-copy-micro")
                      .attr("type", "button")
                      .on("click", HostMsg.RequestCopySimText({ value: decoded.rawCalldata, tag: "calldata" }))
                      .children(copiedTag === "calldata" ? "Copied calldata" : "Copy calldata"),
                  ]
                : []),
            ),
            h.div.class("stax-abi-sig-text").children(decoded.signature),
          ),
          ...(decoded.params.length > 0
            ? [
                h.div.class("stax-param-table").children(
                  h.div.class("stax-param-head").children(
                    h.span.children("Parameter"),
                    h.span.children("Type"),
                    h.span.children("Decoded value"),
                  ),
                  ...decoded.params.map((p) =>
                    h.div.class("stax-param-tr").children(
                      h.span.class("stax-param-name").children(p.name),
                      h.span.class("stax-param-type").children(p.type),
                      h.div.class("stax-param-val-col").children(
                        ...(p.display ? [h.span.class("stax-param-human").children(p.display)] : []),
                        h.span.class("stax-param-raw").children(p.value),
                      ),
                    ),
                  ),
                ),
              ]
            : [h.p.class("stax-sim-empty").children("Zero calldata parameters (no-arg function or ETH transfer).")]),
          ...(words.length > 0
            ? [
                h.div.class("stax-word-map").children(
                  h.div.class("stax-word-map-head").children(
                    h.span.children(`ABI Byte Layout (${Math.max(0, (decoded.rawCalldata.length - 2) / 2)} bytes)`),
                    h.span.class("stax-word-sel-chip").children(`selector ${selector}`),
                  ),
                  h.div.class("stax-word-grid").children(
                    ...words.slice(0, 10).map((word, idx) =>
                      h.div.class("stax-word-row").children(
                        h.span.class("stax-word-idx").children(`[${idx}]`),
                        h.code.class("stax-word-hex").children(`0x${word}`),
                      ),
                    ),
                    ...(words.length > 10
                      ? [h.div.class("stax-word-more").children(`+ ${words.length - 10} more 32-byte words`)]
                      : []),
                  ),
                ),
              ]
            : []),
        ]
      : [h.p.class("stax-sim-empty").children("Paste calldata or run a simulation to auto-decode ABI parameters.")]),

    ...(allowEncoder && sim
      ? [
          h.div.class("stax-encoder-box").children(
            h.div.class("stax-encoder-head").children(
              h.span.class("stax-encoder-title").children("ABI Encoder & Decoder Studio"),
              h.button
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-toggle-abi-studio", "")
                .on("click", HostMsg.ToggleSimulatorAbiStudio())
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
                        .children("Decode Calldata"),
                      h.button
                        .class("stax-primary-btn")
                        .attr("type", "button")
                        .on("click", HostMsg.RequestRunSimulator())
                        .children("Simulate Calldata", h.span.class("stax-keyhint").children("\u21b5")),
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
    ...trace.logs.map((log, idx) => {
      const copyId = `topic:${idx}`
      return h.div.class("stax-log-card").attr("data-trace-log", String(idx)).children(
        h.div.class("stax-log-head").children(
          h.span.class("stax-log-idx").children(`#${idx}`),
          h.span.class("stax-log-contract").children(log.contractName),
          h.span.class("stax-log-event").children(log.eventName),
          ...(allowCopy
            ? [
                h.button
                  .class("stax-copy-micro")
                  .attr("type", "button")
                  .on("click", HostMsg.RequestCopySimText({ value: log.topic0, tag: copyId }))
                  .children(copiedTag === copyId ? "Copied topic0" : `topic0 ${shortHex(log.topic0, 10, 4)}`),
              ]
            : [h.span.class("stax-ledger-addr").children(shortHex(log.topic0, 10, 4))]),
        ),
        h.div.class("stax-log-sig").children(log.signature),
        h.div.class("stax-log-args").children(
          ...log.args.map((arg) =>
            h.div.class("stax-log-arg").children(
              h.span.class("stax-log-arg-k").children(arg.name),
              h.span.class("stax-log-arg-v").children(
                arg.display ? `${arg.display} (${shortHex(arg.value, 10, 4)})` : arg.value,
              ),
            ),
          ),
        ),
      )
    }),
  )
}

function renderWhatsAbiTab(
  h: H,
  whatsAbi: WhatsAbiReportModel | null,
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
    h.div.class("stax-wabi-banner").children(
      h.div.class("stax-wabi-banner-top").children(
        h.span.class("stax-wabi-title").children("Voltaire WhatsABI Bytecode Extraction"),
        h.span.class("stax-wabi-size").children(`${whatsAbi.bytecodeBytes} bytes`),
      ),
      h.div.class("stax-wabi-caps").children(
        h.span.class("stax-wabi-cap").children(`Selectors: ${whatsAbi.selectorCount}`),
        h.span.class("stax-wabi-cap").children(`Events: ${whatsAbi.eventCount}`),
        h.span
          .class("stax-wabi-cap")
          .attr("data-active", whatsAbi.hasSstore ? "true" : "false")
          .children(`SSTORE: ${whatsAbi.hasSstore ? "yes" : "no"}`),
        h.span
          .class("stax-wabi-cap")
          .attr("data-active", whatsAbi.hasSload ? "true" : "false")
          .children(`SLOAD: ${whatsAbi.hasSload ? "yes" : "no"}`),
      ),
    ),
    ...(whatsAbi.selectors.length > 0
      ? [
          h.div.class("stax-wabi-list").children(
            ...whatsAbi.selectors.map((s) =>
              h.div.class("stax-wabi-row").attr("data-whatsabi-selector", s.selector).children(
                h.span.class("stax-abi-sel-badge").children(s.selector),
                h.span.class("stax-wabi-mut").children(s.stateMutability),
                h.span.class("stax-wabi-sig").children(s.signature ?? "Unknown 4-byte selector"),
                ...(allowLoadInEncoder && s.signature
                  ? [
                      h.button
                        .class("stax-copy-micro")
                        .attr("type", "button")
                        .attr("data-use-whatsabi-selector", s.selector)
                        .on(
                          "click",
                          HostMsg.UseWhatsAbiSelectorInEncoder({
                            signature: s.signature,
                            selector: s.selector,
                          }),
                        )
                        .children("Use in Encoder"),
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
            ...whatsAbi.events.map((e) =>
              h.div.class("stax-wabi-row").children(
                h.span.class("stax-wabi-ev-tag").children("EVENT"),
                h.span.class("stax-wabi-sig").children(e.signature ?? shortHex(e.topic0, 14, 8)),
                h.span.class("stax-ledger-addr").children(shortHex(e.topic0, 10, 4)),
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
    readonly sim?: HostModel["simulator"] | null
    readonly copiedTag?: string
    readonly decodedFallback?: DecodedCalldataModel | null
    readonly whatsAbiFallback?: WhatsAbiReportModel | null
  },
) {
  const compact = options?.compact === true
  const copiedTag = options?.copiedTag ?? ""
  const sim = options?.sim ?? null
  const allowInteractive = sim !== null
  const decoded = trace?.decodedCall ?? options?.decodedFallback ?? null
  const whatsAbi = trace?.whatsAbi ?? options?.whatsAbiFallback ?? null

  const tabs: ReadonlyArray<readonly [TraceTab, string]> = [
    ["trace", `Trace (${trace?.callTrace?.length ?? 0})`],
    ["tokens", `Balances (${trace?.tokenChanges.length ?? 0})`],
    ["storage", `Storage (${trace?.storageDiffs.length ?? 0})`],
    ["calldata", "ABI & Calldata"],
    ["logs", `Logs (${trace?.logs.length ?? 0})`],
    ["whatsabi", `WhatsABI (${whatsAbi?.selectorCount ?? 0})`],
  ]

  return h.div
    .class("stax-trace-studio")
    .attr("data-trace-panel", "")
    .attr("data-compact", compact ? "true" : "false")
    .children(
      ...(compact && trace ? [renderAssetFlowCard(h, trace, true)] : []),
      ...(compact && trace && trace.warnings.length > 0
        ? [
            h.div.class("stax-sim-risk-banner").children(
              ...trace.warnings.map((w) => h.div.class("stax-sim-risk-item").children(w)),
            ),
          ]
        : []),
      h.div.class("stax-trace-tabbar").attr("role", "tablist").children(
        ...tabs.map(([id, label]) =>
          h.button
            .class("stax-trace-tab-btn")
            .attr("type", "button")
            .attr("role", "tab")
            .attr("data-trace-tab", id)
            .attr("aria-selected", activeTab === id ? "true" : "false")
            .attr("data-active", activeTab === id ? "true" : "false")
            .on("click", onSelectTab(id))
            .children(label),
        ),
      ),
      h.div.class("stax-trace-stage").children(
        activeTab === "trace"
          ? trace
            ? renderCallWaterfallTab(h, trace)
            : h.p.class("stax-sim-empty").children("Run a simulation to inspect the EVM call tree.")
          : activeTab === "tokens"
            ? trace
              ? renderBalancesTab(h, trace, copiedTag, allowInteractive)
              : h.p.class("stax-sim-empty").children("Run a simulation to inspect token balance changes.")
            : activeTab === "storage"
              ? trace
                ? renderStorageTab(h, trace, copiedTag, allowInteractive)
                : h.p.class("stax-sim-empty").children("Run a simulation to inspect storage slot diffs.")
              : activeTab === "calldata"
                ? renderCalldataAbiTab(h, decoded, decoded?.rawCalldata ?? sim?.calldata ?? "0x", sim, copiedTag, allowInteractive)
                : activeTab === "logs"
                  ? trace
                    ? renderLogsTab(h, trace, copiedTag, allowInteractive)
                    : h.p.class("stax-sim-empty").children("Run a simulation to inspect emitted EVM logs.")
                  : renderWhatsAbiTab(h, whatsAbi, allowInteractive),
      ),
    )
}

function renderControlPanel(h: H, model: HostModel, expanded: boolean) {
  const sim = model.simulator
  const presets: ReadonlyArray<readonly [string, string]> = [
    ["swap", "Uniswap V3 Swap"],
    ["risky-approve", "Risky Approve"],
    ["usdc-transfer", "USDC Transfer"],
    ["unverified-token", "Unverified + WhatsABI"],
    ["weth-deposit", "WETH Deposit"],
  ]

  const renderOverridesBody = () =>
    h.div.class("stax-sim-panel-block").attr("data-sim-overrides-panel", "").children(
      h.div.class("stax-sim-panel-head").children(
        h.span.class("stax-sim-panel-title").children("What-if state overrides"),
        h.button
          .class("stax-copy-micro")
          .attr("type", "button")
          .attr("data-whatif", "reset")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "reset" }))
          .children("Reset"),
      ),
      h.div.class("stax-whatif-row").children(
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "oog")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "oog" }))
          .children("Low gas (30k · OOG)"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "whale-5x")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "whale-5x" }))
          .children("5\u00d7 size"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "fund-10eth")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "fund-10eth" }))
          .children("+10 ETH balance"),
        h.button
          .class("stax-whatif-chip")
          .attr("type", "button")
          .attr("data-whatif", "next-block")
          .on("click", HostMsg.ApplySimulatorWhatIf({ kind: "next-block" }))
          .children("Block +1"),
      ),
      h.div.class("stax-sim-override-grid").children(
        h.label.class("stax-sim-field").children(
          h.span.class("stax-sim-field-label").children("Value (ETH)"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("data-sim-value", "")
            .attr("placeholder", "0.1")
            .value(sim.valueEth)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "valueEth", value })),
        ),
        h.label.class("stax-sim-field").children(
          h.span.class("stax-sim-field-label").children("Gas limit"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("data-sim-gas", "")
            .attr("placeholder", "185000")
            .value(sim.gasLimit)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "gasLimit", value })),
        ),
        h.label.class("stax-sim-field").children(
          h.span.class("stax-sim-field-label").children("Wallet ETH override"),
          h.input
            .class("stax-name-input", "stax-mono")
            .attr("type", "text")
            .attr("placeholder", "fork default")
            .value(sim.fromBalanceEth)
            .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "fromBalanceEth", value })),
        ),
        h.label.class("stax-sim-field").children(
          h.span.class("stax-sim-field-label").children("Block # override"),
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
    h.div.class("stax-sim-panel-block").attr("data-sim-composer-panel", "").children(
      h.div.class("stax-sim-panel-head").children(
        h.span.class("stax-sim-panel-title").children("Transaction envelope & bytecode"),
        h.div.class("stax-sim-mini-btns").children(
          h.button
            .class("stax-copy-micro")
            .attr("type", "button")
            .attr("data-sim-decode-btn", "")
            .on("click", HostMsg.RequestDecodeAbi())
            .children("Decode"),
          h.button
            .class("stax-copy-micro")
            .attr("type", "button")
            .attr("data-sim-whatsabi-btn", "")
            .on("click", HostMsg.RequestWhatsAbiExtract())
            .children("WhatsABI"),
        ),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-sim-field-label").children("Target contract (To)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-to", "")
          .attr("placeholder", "0x...")
          .value(sim.to)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "to", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-sim-field-label").children("Calldata (0x...)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-calldata", "")
          .attr("placeholder", "0x...")
          .value(sim.calldata)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "calldata", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-sim-field-label").children("Bytecode override (WhatsABI / revert test)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-bytecode", "")
          .attr("placeholder", "Optional EVM bytecode hex (e.g. 0x60006000fd)")
          .value(sim.bytecodeInput)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "bytecodeInput", value })),
      ),
    )

  if (expanded) {
    return h.aside.class("stax-sim-rail").children(
      h.div.class("stax-sim-panel-block").children(
        h.div.class("stax-sim-panel-head").children(
          h.span.class("stax-sim-panel-title").children("Scenarios"),
        ),
        h.div.class("stax-sim-preset-col").children(
          ...presets.map(([id, label]) =>
            h.button
              .class("stax-sim-preset-pill")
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
      h.button
        .class("stax-primary-btn", "stax-sim-rail-run")
        .attr("type", "button")
        .attr("data-sim-run-btn", "")
        .on("click", HostMsg.RequestRunSimulator())
        .children("Resimulate on local fork", h.span.class("stax-keyhint").children("\u21b5")),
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
  const presets: ReadonlyArray<readonly [string, string]> = [
    ["swap", "Uniswap V3 Swap"],
    ["risky-approve", "Risky Approve"],
    ["usdc-transfer", "USDC Transfer"],
    ["unverified-token", "Unverified + WhatsABI"],
    ["weth-deposit", "WETH Deposit"],
  ]

  const gasPct = trace ? formatGasPct(trace.gasUsedNum ?? 45000, trace.gasLimitNum ?? 185000) : 0
  const hasHighRisk = Boolean(trace && (!trace.succeeded || trace.warnings.length > 0))
  const verdictTone = !trace ? "idle" : !trace.succeeded ? "revert" : trace.warnings.length > 0 ? "risk" : "pass"
  const verdictLabel = !trace
    ? "Ready to simulate"
    : !trace.succeeded
      ? "Simulation Reverted"
      : trace.warnings.length > 0
        ? "Passed with Warnings"
        : "Simulation Passed"
  const diffRibbon = trace ? renderRunDiffRibbon(h, sim.previousTrace, trace) : null

  const heroAndTrace = h.div.class("stax-sim-main-col").children(
    ...(!expanded
      ? [
          h.div.class("stax-sim-preset-strip").children(
            ...presets.map(([id, label]) =>
              h.button
                .class("stax-sim-preset-pill")
                .attr("type", "button")
                .attr("data-sim-preset", id)
                .attr("data-active", sim.preset === id ? "true" : "false")
                .on("click", HostMsg.SelectSimulatorPreset({ preset: id }))
                .children(label),
            ),
          ),
        ]
      : []),

    ...(trace
      ? [
          h.div.class("stax-sim-hero").attr("data-verdict", verdictTone).children(
            h.div.class("stax-sim-hero-top").children(
              h.div.class("stax-sim-verdict-col").children(
                h.div.class("stax-sim-verdict-row").children(
                  h.span
                    .class("stax-sim-verdict-badge")
                    .attr("data-trace-status", trace.succeeded ? "ok" : "revert")
                    .attr("data-tone", verdictTone)
                    .children(h.span.class("stax-sim-led"), h.span.children(verdictLabel)),
                  h.span.class("stax-sim-run-pill").children(`Run #${trace.runNumber}`),
                  h.span
                    .class("stax-sim-block-pill")
                    .children(`Block #${Number(trace.blockNumber).toLocaleString("en-US")}`),
                ),
                h.div.class("stax-sim-headline").children(
                  h.span.class("stax-sim-headline-target").children(trace.toLabel),
                  h.span.class("stax-sim-headline-sep").children("·"),
                  h.code.class("stax-sim-headline-fn").children(`${trace.decodedCall.functionName}()`),
                ),
              ),
              h.div.class("stax-sim-gas-meter").children(
                h.div.class("stax-sim-gas-meta").children(
                  h.span.class("stax-sim-gas-used").children(`${trace.gasUsed} / ${trace.gasLimit} gas`),
                  h.span.class("stax-sim-gas-pct").children(`${gasPct}%`),
                ),
                h.div.class("stax-sim-gas-bar").children(
                  h.span
                    .class("stax-sim-gas-bar-fill")
                    .attr("data-tone", verdictTone)
                    .attr("style", `transform: scaleX(${(gasPct / 100).toFixed(3)})`),
                ),
              ),
            ),
            ...(diffRibbon ? [diffRibbon] : []),
            renderAssetFlowCard(h, trace, false),
            ...(hasHighRisk && trace.warnings.length > 0
              ? [
                  h.div.class("stax-sim-risk-banner").children(
                    ...trace.warnings.map((w) => h.div.class("stax-sim-risk-item").children(w)),
                  ),
                ]
              : []),
          ),
        ]
      : [
          h.div.class("stax-sim-hero", "stax-sim-hero-loading").children(
            h.span
              .class("stax-sim-verdict-badge")
              .attr("data-tone", "idle")
              .children("Running simulation on local Base fork\u2026"),
          ),
        ]),

    ...(!expanded
      ? [
          h.div.class("stax-sim-toolbar").children(
            h.div.class("stax-sim-env-summary").children(
              h.span.class("stax-sim-env-item").children(`To ${shortHex(sim.to)}`),
              h.span.class("stax-sim-env-dot").children("·"),
              h.span.class("stax-sim-env-item").children(`${sim.valueEth || "0"} ETH`),
              h.span.class("stax-sim-env-dot").children("·"),
              h.span
                .class("stax-sim-env-item")
                .children(`${Math.max(0, sim.calldata.replace(/^0x/, "").length / 2)} B`),
            ),
            h.div.class("stax-sim-toolbar-actions").children(
              h.button
                .class("stax-sim-toggle-btn")
                .attr("type", "button")
                .attr("data-toggle-overrides", "")
                .attr("data-open", sim.overridesOpen ? "true" : "false")
                .on("click", HostMsg.ToggleSimulatorOverrides())
                .children(overrideCount > 0 ? `Overrides (${overrideCount})` : "Overrides"),
              h.button
                .class("stax-sim-toggle-btn")
                .attr("type", "button")
                .attr("data-toggle-composer", "")
                .attr("data-open", sim.composerOpen ? "true" : "false")
                .on("click", HostMsg.ToggleSimulatorComposer())
                .children("Edit Tx"),
              h.button
                .class("stax-primary-btn")
                .attr("type", "button")
                .attr("data-sim-run-btn", "")
                .on("click", HostMsg.RequestRunSimulator())
                .children("Resimulate", h.span.class("stax-keyhint").children("\u21b5")),
            ),
          ),
          renderControlPanel(h, model, false),
        ]
      : []),

    ...(sim.errorText ? [h.p.class("stax-danger-text").children(sim.errorText)] : []),

    ...(trace || sim.decodedPreview || sim.whatsAbiPreview
      ? [
          renderTraceInspectorPro(
            h,
            trace,
            sim.activeTab,
            (tab) => HostMsg.SelectSimulatorTab({ tab }),
            {
              compact: false,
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
    .children(...(expanded ? [renderControlPanel(h, model, true), heroAndTrace] : [heroAndTrace]))
}
