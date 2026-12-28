export interface SpecimenChapter {
  readonly index: string
  readonly key: string
  readonly title: string
  readonly subtitle: string
  readonly gif: string
  readonly webm: string
  readonly mp4: string
  readonly poster: string
  readonly sealed: boolean
  readonly durationLabel: string
  readonly meta: string
  readonly beats: readonly [string, string, string]
}

export interface StoryStep {
  readonly index: string
  readonly title: string
  readonly body: string
  readonly caption: string
  readonly primaryShot: string
  readonly primaryNightShot?: string
  readonly secondaryShot: string
  readonly secondaryLabel: string
  readonly sealed: boolean
}

export interface ContactFigure {
  readonly id: string
  readonly code: string
  readonly title: string
  readonly caption: string
  readonly src: string
  readonly category: "paper" | "night" | "security" | "mobile"
  readonly resolution: string
  readonly width: number
  readonly height: number
  readonly sealed: boolean
}

export interface SpecLedgerRow {
  readonly label: string
  readonly metric: string
  readonly detail: string
}

export interface McpClientEntry {
  readonly id: "claude" | "codex" | "antigravity" | "cli"
  readonly label: string
  readonly command: string
}

export const SPECIMENS: ReadonlyArray<SpecimenChapter> = [
  {
    index: "01",
    key: "1",
    title: "Ask to swap. Build an app just in time.",
    subtitle: "Install the verified published Swap app, or synthesize a custom one right inside the thread.",
    gif: "/media/jit-swap-flow.gif",
    webm: "/media/jit-swap-flow.webm",
    mp4: "/media/jit-swap-flow.mp4",
    poster: "/media/shot-jit-choice.png",
    sealed: false,
    durationLabel: "7.4s real capture",
    meta: "LIVE CHROMIUM · LOCAL TESTNET · PAPER",
    beats: [
      "Ask for 0.1 ETH to USDC. Stax checks installed apps and offers Install Swap or Build a custom swap.",
      "Custom JIT swap materializes with 0.05 / 0.1 / 0.25 presets and a live 1.0% slippage guard.",
      "Preview runs on your local Tevm node. Approve settles and confirms Same as the preview.",
    ],
  },
  {
    index: "02",
    key: "2",
    title: "Save locally. Seal and share with SHA-384.",
    subtitle: "Name your custom app, write it to your local VFS, and lock every byte into a verifiable link.",
    gif: "/media/save-and-share-seal.gif",
    webm: "/media/save-and-share-seal.webm",
    mp4: "/media/save-and-share-seal.mp4",
    poster: "/media/shot-sealed-shareable.png",
    sealed: true,
    durationLabel: "7.3s real capture",
    meta: "LIVE CHROMIUM · WEBCRYPTO SHA-384 · SEALED",
    beats: [
      "Open the composer-slot Save sheet and name your custom app wills-swap.",
      "Make shareable seals index.html and app.ts into a deterministic stax.json SHA-384 manifest.",
      "The 2px gilded Proof Line draws across the top edge and emits a verifiable share URL.",
    ],
  },
  {
    index: "03",
    key: "3",
    title: "Built-in local testnet. Zero real funds at risk.",
    subtitle: "Mint test ETH, switch between your local fork and Base, or reset state in one click.",
    gif: "/media/local-testnet-sandbox.gif",
    webm: "/media/local-testnet-sandbox.webm",
    mp4: "/media/local-testnet-sandbox.mp4",
    poster: "/media/shot-local-testnet.png",
    sealed: false,
    durationLabel: "7.3s real capture",
    meta: "LIVE CHROMIUM · STAXNODE · EPOCH FORK",
    beats: [
      "Click Local testnet in the top rail to open the live network sheet and block counter.",
      "Mint +1 test ETH straight into StaxNode (0.75 to 1.75 ETH) and advance the local block.",
      "Toggle Base for real-funds Cmd+Enter safety, then switch back and reset the fork to 1 ETH.",
    ],
  },
  {
    index: "04",
    key: "4",
    title: "Refuse bad permissions. Block tampered bytes.",
    subtitle: "Risky approvals default to Cancel. Any 1-byte mismatch stops execution before anything runs.",
    gif: "/media/tamper-and-refuse.gif",
    webm: "/media/tamper-and-refuse.webm",
    mp4: "/media/tamper-and-refuse.mp4",
    poster: "/media/shot-tamper-blocked.png",
    sealed: true,
    durationLabel: "3.7s real capture",
    meta: "LIVE CHROMIUM · HARD-FAIL SRI · PERSON-ONLY",
    beats: [
      "A full-balance USDC spend warning elevates Cancel as the default Enter action.",
      "Pressing Enter refuses cleanly with Refused. Nothing changed.",
      "Opening a link with a single altered slippage byte fails closed: Nothing ran.",
    ],
  },
  {
    index: "05",
    key: "5",
    title: "Zero-remount Expand and bring-your-own agent.",
    subtitle: "Promote any live view full screen without losing input state, then pair Claude Code or Codex.",
    gif: "/media/night-expand-byoa.gif",
    webm: "/media/night-expand-byoa.webm",
    mp4: "/media/night-expand-byoa.mp4",
    poster: "/media/shot-creator-mcp-night.png",
    sealed: false,
    durationLabel: "6.8s real capture",
    meta: "LIVE CHROMIUM · OBSIDIAN NIGHT · CODE-MODE MCP",
    beats: [
      "Expand promotes the exact live DOM frame to full stage with zero remount and restores on Esc.",
      "Run /build to switch into Creator Mode inside the same calm host shell.",
      "Copy the local MCP setup for Claude Code, Codex, Antigravity, or the CLI.",
    ],
  },
  {
    index: "06",
    key: "6",
    title: "Inspect every call, storage slot, and ABI word.",
    subtitle: "Full local fork trace with 22px depth-stepped gas flamebar, live keccak256 slot derivation, and one-click cast repro.",
    gif: "/media/simulator-studio-trace.gif",
    webm: "/media/simulator-studio-trace.webm",
    mp4: "/media/simulator-studio-trace.mp4",
    poster: "/media/shot-simulator-trace.png",
    sealed: false,
    durationLabel: "7.2s real capture",
    meta: "LIVE CHROMIUM · SIMULATOR STUDIO · VOLTAIRE WHATSABI",
    beats: [
      "Run /simulate and Expand for the 6-frame Uniswap V3 callback tree and exact 100% self-gas icicle flamebar.",
      "Flip Decoded to Raw on Storage and Calldata to inspect live keccak256 slot derivations and copy a ready cast call command.",
      "Trigger Low gas (30k) for a red revert autopsy, then click Rerun with 155,000 gas to recover in one press.",
    ],
  },
]

export const APP_STORY: ReadonlyArray<StoryStep> = [
  {
    index: "01",
    title: "Ask for what you need, or install the published release.",
    body: "Stax replaces the tab bar of mystery web frontends with one calm conversation. Ask to swap, inspect an address, or open a stax:// release. Install a published app verified against Base, or ask Stax to synthesize a custom one right inside the thread.",
    caption: "Left: JIT prompt choice on local testnet. Inset: Published Swap 1.4.0 verified with a gilded Proof Line.",
    primaryShot: "/media/shot-jit-choice.png",
    secondaryShot: "/media/shot-published-swap.png",
    secondaryLabel: "Published Swap 1.4.0 · SHA-384 verified",
    sealed: true,
  },
  {
    index: "02",
    title: "Read the source. Simulate every transaction locally.",
    body: "Toggle Source on any just-in-time app to inspect the exact Effect and StaxNode code before running it. Every transaction executes first on your local Tevm fork so your approval sheet shows exact balance deltas before your isolated Wallet Service can sign.",
    caption: "Main: Composer-slot local testnet preview. Inset: Live generated Effect source inside the custom swap card.",
    primaryShot: "/media/shot-approval-preview.png",
    secondaryShot: "/media/shot-jit-source.png",
    secondaryLabel: "Inspectable JIT source · @stax/node",
    sealed: false,
  },
  {
    index: "03",
    title: "Seal the exact bytes. Share a link nobody can silently mutate.",
    body: "When a custom app earns a permanent spot, name it and seal it. Stax hashes index.html and app.ts with WebCrypto SHA-384, saves the bundle to your local VFS, lights the 2px gilded Proof Line, and creates a share link that re-verifies every byte before mounting.",
    caption: "Main: Sealed wills-swap 0.1.0 with gilded Proof Line. Inset: Obsidian Night custom swap workspace.",
    primaryShot: "/media/shot-sealed-shareable.png",
    primaryNightShot: "/media/shot-night-custom.png",
    secondaryShot: "/media/shot-local-testnet.png",
    secondaryLabel: "Local testnet sheet · +1 ETH faucet & reset",
    sealed: true,
  },
]

export const CONTACT_SHEET: ReadonlyArray<ContactFigure> = [
  {
    id: "fig-01",
    code: "FIG 01",
    title: "Quiet arrival (Paper)",
    caption: "Zero protocol jargon, 3 controls, single focused composer on warm archival paper.",
    src: "/media/shot-second0-paper.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-02",
    code: "FIG 02",
    title: "Quiet arrival (Obsidian Night)",
    caption: "Atomic 1-frame switch into deep mineral obsidian with soft emerald zenith light.",
    src: "/media/shot-second0-night.png",
    category: "night",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-03",
    code: "FIG 03",
    title: "Ask to swap choice",
    caption: "Stax checks installed apps and offers Build a custom swap or Install Swap on local testnet.",
    src: "/media/shot-jit-choice.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-04",
    code: "FIG 04",
    title: "Custom JIT app with live source",
    caption: "Segmented ETH presets, live slippage guard, and inspectable generated Effect source.",
    src: "/media/shot-jit-source.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-05",
    code: "FIG 05",
    title: "Composer-slot simulation preview",
    caption: "Real StaxNode fork preview rises from the composer slot while the stream dims softly above.",
    src: "/media/shot-approval-preview.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-06",
    code: "FIG 06",
    title: "Local testnet controls",
    caption: "Live local block height, +1 test ETH faucet, fork reset, and one-click Base toggle.",
    src: "/media/shot-local-testnet.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-07",
    code: "FIG 07",
    title: "Sealed shareable custom app",
    caption: "wills-swap 0.1.0 sealed with WebCrypto SHA-384 and marked by the 2px gilded Proof Line.",
    src: "/media/shot-sealed-shareable.png",
    category: "security",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: true,
  },
  {
    id: "fig-08",
    code: "FIG 08",
    title: "Published Swap 1.4.0",
    caption: "Byte-verified published release with gilded Proof Line and zero trusted CDN dependency.",
    src: "/media/shot-published-swap.png",
    category: "security",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: true,
  },
  {
    id: "fig-09",
    code: "FIG 09",
    title: "Obsidian Night swap card",
    caption: "Recessed segmented controls, inline ETH presets, and luminous ivory primary CTA.",
    src: "/media/shot-night-custom.png",
    category: "night",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-10",
    code: "FIG 10",
    title: "Risky permission refusal",
    caption: "Full-balance USDC spend warnings flip Enter to Cancel and enforce Cmd+Enter + 600ms arm delay.",
    src: "/media/shot-risk-refusal.png",
    category: "security",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-11",
    code: "FIG 11",
    title: "Hard-fail tamper refusal",
    caption: "One altered byte blocks launch with a 2px rust rule and zero click-through bypass.",
    src: "/media/shot-tamper-blocked.png",
    category: "security",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-12",
    code: "FIG 12",
    title: "Creator Mode BYOA MCP",
    caption: "Connect Claude Code, Codex, Antigravity, or CLI to build, verify, and publish Base apps.",
    src: "/media/shot-creator-mcp-night.png",
    category: "night",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-13",
    code: "FIG 13",
    title: "390px mobile layout",
    caption: "Single-row mobile card header, zero horizontal overflow, full local testnet swap ergonomics.",
    src: "/media/shot-mobile-390.png",
    category: "mobile",
    resolution: "780×1688 · 2x",
    width: 780,
    height: 1688,
    sealed: false,
  },
  {
    id: "fig-14",
    code: "FIG 14",
    title: "Transaction Simulator Studio (Paper)",
    caption: "6-frame V3 callback waterfall, 22px icicle gas flamebar, real V3 slot0 math, and one-click what-if overrides.",
    src: "/media/shot-simulator-trace.png",
    category: "paper",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
  {
    id: "fig-15",
    code: "FIG 15",
    title: "Transaction Simulator Studio (Night)",
    caption: "Obsidian Night split-pane debugger with AA-contrast depth flamebar and pinned Resimulate footer.",
    src: "/media/shot-simulator-night.png",
    category: "night",
    resolution: "2240×1440 · 2x",
    width: 2240,
    height: 1440,
    sealed: false,
  },
]

export const SPEC_LEDGER: ReadonlyArray<SpecLedgerRow> = [
  {
    label: "Formal proofs",
    metric: "6 Lean 4 modules · 115 theorems · 0 sorrys",
    detail: "Integrity, Capabilities, BillingVault, NodeRouter, SyncJournal, and McpAuth checked with -DwarningAsError=true.",
  },
  {
    label: "Differential oracle",
    metric: "3,094 native Lean 4 vectors · 0 discrepancies",
    detail: "Compiled stax-oracle binary cross-checks real TypeScript stores, verifiers, and auth state in under 40 ms.",
  },
  {
    label: "Base contracts",
    metric: "33 Foundry tests · 49,152 invariant calls",
    detail: "AppEntrypoint.sol (SHA-256/384/512 release pinning) and StaxBillingVault.sol (3-bucket escrow conservation, 0 reverts).",
  },
  {
    label: "Local EVM engines",
    metric: "zevm-light.wasm 441 KB gz · guillotine-mini 92.8 KB gz",
    detail: "Fast local fork simulation and WASM execution, backed by sfs_core.wasm (8.7 KB, 11 zero-sorry Lean theorems).",
  },
  {
    label: "Browser SRI E2E",
    metric: "8 Chromium tamper, JIT, and motion scenarios",
    detail: "Verifies real Chromium SRI refusal on 1-byte mutated JS/CSS, share-link verification, and zero-remount Expand.",
  },
]

const staxStdio = { command: "bun", args: ["--cwd", "/path/to/stax", "packages/mcp/src/stdio.ts"] }
const staxCommand = [staxStdio.command, ...staxStdio.args].join(" ")

export const MCP_CLIENTS: ReadonlyArray<McpClientEntry> = [
  {
    id: "claude",
    label: "Claude Code",
    command: `claude mcp add stax -- ${staxCommand}`,
  },
  {
    id: "codex",
    label: "Codex",
    command: `codex mcp add stax -- ${staxCommand}`,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    command: JSON.stringify({ mcpServers: { stax: staxStdio } }),
  },
  {
    id: "cli",
    label: "Local CLI",
    command: "git clone https://github.com/evmts/stax && cd stax && pnpm install && bun packages/mcp/src/stdio.ts",
  },
]

export const TAMPER_LAB_CLEAN = {
  appName: "wills-swap",
  appVersion: "0.1.0",
  router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  slippageBps: 100,
  entryScript: "/assets/index-D9ZuI5YO.js",
} as const
