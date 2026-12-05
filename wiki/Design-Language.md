---
lifecycle: artifact
owner: Will
date: 2026-12-05
status: draft for Will's review
---

# Stax Design Language

Stax is one chat-width shell that runs verified on-chain apps and builds new ones. The chrome shows evidence, not brand.

This spec extends Smithers Paper and the interaction laws in `Smithers-Ops/Design.md`. It adds four things: a proof line, three trust states, a host-owned signing sheet, and a block screen with no bypass. Everything else is inherited.

Labels:

- **[law]** inherited from `Design.md` or the Paper theme. Do not change.
- **[brief]** named in the brief for this spec.
- **[new]** introduced here, with the reason beside it.
- **[open]** undecided. Collected in section 8.

Sources read: `frontend-design`, `design-critique`, `github-like-default-ui`, `landing-pages-intentionally-simple`, `Design.md`, `themes/paper.ts`, `AppShell.tsx`, `app-shell.css`, `tevm-games/src/explorer/View.vibe`, `explorer.css`, `tevm-games/src/styles.css`, `standaloneThemeCss.ts`, and the `@effect/ui` docs shipped in `tevm-games/node_modules/@effect/ui`.

Example values in this file (`uniswap.base.eth@1.4.0`, `#24,891,204`, `-0.25 ETH`, `+712.40 USDC`) come from the prototype brief. They are placeholders, not product data.

---

## 1. Aesthetic direction and Mist lineage

### 1.1 The one idea

Every surface answers one question before any other: **what was checked, against what, at which block.**

A SaaS dashboard shows you numbers and asks you to trust the server. A crypto wallet shows you a logo and a gradient and asks you to trust the brand. Stax shows the hash it computed, the hash the chain holds, and the block it read. If the two hashes differ, the app does not run.

### 1.2 The signature: the proof line [new]

One line of mono text sits under the address row for every running app.

```
stax://uniswap.base.eth@1.4.0
sha384 9kQ2…v8xA   Base #24,891,204   AppEntrypoint
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔  1px gold
```

Reason: the frontend-design skill asks for one element that could only belong to this product. A hash, a block number, and a contract name on every app is that element. It is the only place gold appears.

Rules:

- The proof line is text. It is selectable and copyable. Activating a segment opens the Explorer card for that hash or block.
- Gold is a 1px hairline and a 10% wash. Gold is never a text color, never a button, never a gradient.
- No proof, no gold. A local build in Creator Mode has no proof line. It has a dashed hairline (1.4).
- No shield icon, no checkmark badge, no "Secure" label. The hash is the claim.

### 1.3 The mono rule [new]

If a value came from the chain or from a hash function, it renders in IBM Plex Mono with tabular numerals. Addresses, hashes, block numbers, amounts, gas, `stax://` ids, build targets, error codes.

If a person or the agent wrote it, it renders in Inter.

Reason: the reader can separate machine facts from prose at a glance, without a legend.

### 1.4 Three trust states, never by color alone [new]

| State | Hairline | Fill | Text that always accompanies it |
| --- | --- | --- | --- |
| Verified on chain | 1px solid gold, top edge | gold 10% on the proof line only | the hash and block |
| Simulated on a fork | 1px dashed slate blue, all edges | slate blue 10% | `Fork of Base #<block>` |
| Blocked | 1px solid rust, all edges | rust 10% | the error code |

Unverified is not a state. An app that fails verification renders the block screen and nothing else.

Reason for dashed: a simulation is not chain state. A dashed line reads as provisional in print and in both themes. It survives grayscale and color blindness.

### 1.5 What Stax inherits from Paper [law]

- Warm paper `#f7f4ee` in light. Deep slate-ink `#0d1514` in dark.
- Muted water teal `#0f766e` light and `#45c4b2` dark. Tinted fills at 10%.
- Hairline borders at 8% to 18% ink.
- Serif chapter titles. Inter for prose and controls. IBM Plex Mono for chain facts.
- Cards have a hairline and no shadow. Only the sheet, the palette, and toasts lift off the page.

### 1.6 Mist lineage

Mist put the node, the accounts, and the apps in one window. The browser owned the keys and apps had to ask. That model was right. Mist shipped a full node and an Electron shell, and the Ethereum Foundation retired it in 2019.

| Mist idea | Stax form |
| --- | --- |
| The browser owns accounts. Apps ask. | The host owns the signing sheet. Apps cannot draw in it. The agent cannot click it. |
| A node ships with the browser. | A mode pill: Light, Local, Fork. Light is the default. |
| Apps load from a decentralized name. | `stax://name@version` resolves to an `AppEntrypoint` record on Base. The bytes must match the recorded hash. |
| One wallet, built in. | Wallet, Explorer, and Node are swappable services behind one strip. |

### 1.7 What Stax refuses to look like

- **A SaaS dashboard.** No sidebar, no KPI row, no charts-first page. One 48rem column.
- **A crypto wallet.** No purple, no neon, no glassmorphic token cards, no price tickers, no portfolio pie.
- **A block explorer portal.** The Explorer is a card in the conversation, built like `tevm-games/src/explorer/View.vibe`: a search field, a definition list, a table.

Full cut list in section 7.

---

## 2. Token system

Color names follow Paper (`paper.ts`, kebab-cased). Scale names follow `tevm-games/src/styles.css`, which `explorer.css` already consumes. New tokens are marked.

### 2.1 Light

```css
:root, [data-theme="light"] {
  color-scheme: light;

  /* Surfaces [law: paper.light] */
  --bg: #f7f4ee;
  --surface: #fffefa;
  --surface-2: #efeae0;
  --surface-glass: rgba(255, 254, 250, 0.72);
  --surface-glass-strong: rgba(255, 254, 250, 0.85);
  --code-bg: #efeae0;
  --inline-code-bg: rgba(33, 29, 24, 0.06);
  --inverse-bg: #211d18;
  --inverse-text: #f7f4ee;

  /* Ink [law] */
  --text: #211d18;
  --text-muted: #665f54;
  --text-faint: #6c655a;
  --text-placeholder: #6d665b;

  /* Borders [law] */
  --border-color: rgba(33, 29, 24, 0.08);
  --border-strong-color: rgba(33, 29, 24, 0.14);
  --border-solid-color: #e4ddcf;
  --hover: #efeae0;
  --hover-subtle: rgba(33, 29, 24, 0.03);

  /* Brand and Paper semantics [law] */
  --brand: #0f766e;
  --on-brand: #fffefa;
  --success: #0b5b57;
  --danger: #a4442a;
  --on-danger: #fffefa;
  --warning: #8c5a08;
  --info: #3c6879;

  /* Stax trust states [new] */
  --verified: #a67c1a;            /* gold light. Hairline and wash only. Never text. */
  --fork: var(--info);            /* slate blue. Always with a dashed hairline. */
  --block: var(--danger);         /* rust. Hard-fail integrity block. */

  /* Shadows [law] */
  --shadow-rgb: 33 29 24;
  --shadow-1: 0 1px 2px rgb(var(--shadow-rgb) / 0.04), 0 1px 3px rgb(var(--shadow-rgb) / 0.06);
  --shadow-2: 0 1px 2px rgb(var(--shadow-rgb) / 0.04), 0 12px 32px rgb(var(--shadow-rgb) / 0.1);
  --shadow-3: 0 4px 12px rgb(var(--shadow-rgb) / 0.1), 0 16px 48px rgb(var(--shadow-rgb) / 0.14);
}
```

### 2.2 Dark

```css
[data-theme="dark"] {
  color-scheme: dark;

  --bg: #0d1514;
  --surface: #131b1a;
  --surface-2: #1a2422;
  --surface-3: #202b29;
  --surface-glass: rgba(19, 27, 26, 0.72);
  --surface-glass-strong: rgba(19, 27, 26, 0.85);
  --code-bg: #101917;
  --inline-code-bg: rgba(236, 231, 219, 0.08);
  --inverse-bg: #ece7db;
  --inverse-text: #211d18;

  --text: #ece7db;
  --text-muted: #a8a193;
  --text-faint: #969083;
  --text-placeholder: #958f82;

  --border-color: rgba(236, 231, 219, 0.1);
  --border-strong-color: rgba(236, 231, 219, 0.18);
  --border-solid-color: #293532;
  --hover: #1a2422;
  --hover-subtle: rgba(236, 231, 219, 0.05);

  --brand: #45c4b2;
  --on-brand: #0d1514;
  --success: #7fbfb3;
  --danger: #d97757;
  --on-danger: #0d1514;
  --warning: #f0c169;
  --info: #82a8b8;

  --verified: #e3b95a;
  --fork: var(--info);
  --block: var(--danger);

  --shadow-rgb: 0 0 0;
  --shadow-1: 0 1px 2px rgb(var(--shadow-rgb) / 0.24), 0 1px 3px rgb(var(--shadow-rgb) / 0.32);
  --shadow-2: 0 1px 2px rgb(var(--shadow-rgb) / 0.24), 0 12px 32px rgb(var(--shadow-rgb) / 0.4);
  --shadow-3: 0 4px 12px rgb(var(--shadow-rgb) / 0.45), 0 16px 48px rgb(var(--shadow-rgb) / 0.5);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) { /* same values as [data-theme="dark"] */ }
}
```

### 2.3 Theme-independent tokens

```css
:root {
  /* Derived fills. One recipe, 10%. [brief] */
  --brand-fill:    color-mix(in srgb, var(--brand) 10%, transparent);
  --verified-fill: color-mix(in srgb, var(--verified) 10%, transparent);
  --warning-fill:  color-mix(in srgb, var(--warning) 10%, transparent);
  --fork-fill:     color-mix(in srgb, var(--fork) 10%, transparent);
  --block-fill:    color-mix(in srgb, var(--block) 10%, transparent);

  /* Hairlines */
  --border:          1px solid var(--border-color);
  --border-strong:   1px solid var(--border-strong-color);
  --border-verified: 1px solid var(--verified);
  --border-fork:     1px dashed var(--fork);
  --border-block:    1px solid var(--block);
  --focus:           2px solid var(--brand);
  --focus-offset:    2px;

  /* Type families */
  --font-sans:  Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono:  "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --font-serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; /* [open] 8.1 */

  /* Type scale [law: tevm-games styles.css] */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-md: 1rem;
  --text-lg: 1.25rem;
  --text-xl: clamp(1.5rem, 1.1rem + 1.8vw, 2.25rem);
  --weight-regular: 400;
  --weight-strong: 600;
  --leading-tight: 1.15;
  --leading: 1.5;
  --measure: 34rem;

  /* Space. 4px base. [law] */
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-5: 1.5rem;
  --space-6: 2rem;
  --space-7: 3rem;

  /* Radii [law] */
  --radius-sm: 0.375rem;   /* inputs, buttons, chips */
  --radius-md: 0.75rem;    /* cards, sheet, palette */
  --radius-pill: 999px;    /* the mode pill only */

  /* Layout */
  --shell: 48rem;          /* [law: app-shell.css] */
  --shell-pad: 1rem;
  --shell-gap: 1rem;
  --rail: 22rem;           /* chat rail in split layout [new] */
  --hit: 2.75rem;          /* minimum target [law] */

  /* Motion */
  --dur-1: 140ms;          /* hover, press, focus [law: styles.css --ease] */
  --dur-2: 240ms;          /* maximize, minimize, sheet [new] */
  --ease-out: cubic-bezier(0.2, 0, 0, 1);
  --toast-hold: 300ms;     /* [law: Design.md 13] */
}
```

### 2.4 Type roles

| Role | Family | Size | Weight | Used for |
| --- | --- | --- | --- | --- |
| Chapter title | serif | `--text-lg` | 400 | card titles, sheet title |
| Block title | serif | `--text-xl` | 400 | the integrity block screen, the landing page |
| Body | sans | `--text-md` | 400 | conversation prose |
| Control | sans | `--text-sm` | 600 | buttons, field labels, table headers |
| Meta | sans | `--text-sm` | 400 | muted secondary lines |
| Chain fact | mono | `--text-sm` | 400 | hashes, addresses, blocks, targets, codes |
| Amount | mono, `tabular-nums` | `--text-md` | 600 | balance deltas in the signing sheet |

Rules:

- Serif never renders data. Mono never renders prose.
- Two weights. No italics. No uppercase tracking labels.
- Hashes truncate as first 8 and last 6 characters with a full `title` and `aria-label`, as `View.vibe` does. Expected and received hashes on the block screen never truncate.

### 2.5 Spacing rhythm

```
shell padding        --space-4
between cards        --space-4
card padding         --space-4      (--space-3 under 36rem)
inside a card group  --space-2
title to body        --space-3
section to section   --space-5
```

One column. Cards are full column width. No card grid.

### 2.6 Motion

```css
@property --motion-hold { syntax: '<time>'; inherits: false; initial-value: 0ms; }

.card, .sheet, .palette { transition: background-color var(--dur-1) var(--ease-out), border-color var(--dur-1) var(--ease-out); }

/* Maximize and minimize: the same element, moved. */
.card[data-card-id] { view-transition-name: var(--card-vt); }
::view-transition-group(*) { animation-duration: var(--dur-2); animation-timing-function: var(--ease-out); }

/* The 300ms toast law. A toast waits 300ms before it paints. */
.toast { --motion-hold: var(--toast-hold); animation: toast-in var(--dur-1) var(--ease-out) var(--toast-hold) both; }
@keyframes toast-in { from { opacity: 0; transform: translateY(4px); } }

/* Reduced motion: every animation ends at once. A hold is a wait, not motion, so it stays. */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after,
  ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) {
    animation-delay: var(--motion-hold, 0ms) !important;
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    scroll-behavior: auto !important;
    transition-delay: var(--motion-hold, 0ms) !important;
    transition-duration: 0.001ms !important;
  }
}
```

The reduced-motion block is Smithers' `reducedMotionCss`, copied. Import it. Do not fork it.

Motion laws:

| Law | Rule |
| --- | --- |
| 300ms toast [law] | Work that settles under 300ms paints only its result. Past 300ms, one toast names the work and resolves into the result. |
| Zero spinners [brief] | No rotating or pulsing indicator exists in the system at any duration. Slow work shows a text act line that names the real step. Known progress shows `step 2 of 3`. |
| One mover [law] | At most one surface animates at a time. |
| Same component [law] | Maximize animates one element between two bounds. No cut, no remount. Focus stays on the card. |
| No entrance choreography [new] | Cards appear in place. They do not slide or stagger. Reason: the timeline is a document. |
| No motion as meaning [law] | Every state has text. |

### 2.7 Contrast, measured

WCAG ratios computed from the tokens above.

| Pair | Light | Dark | Need |
| --- | --- | --- | --- |
| `--text` on `--bg` | 15.26 | 15.00 | 4.5 |
| `--text-muted` on `--bg` | 5.74 | 7.21 | 4.5 |
| `--text-muted` on `--surface-2` | 5.26 | 6.20 | 4.5 |
| `--brand` on `--bg` | 4.99 | 8.63 | 4.5 |
| `--brand` on `--brand-fill` over `--surface` | 4.71 | 6.84 | 4.5 |
| `--brand` on `--surface-2` | 4.57 | 7.42 | 4.5 |
| `--danger` on `--block-fill` over `--surface` | 5.22 | 4.95 | 4.5 |
| `--warning` on `--warning-fill` over `--surface` | 5.08 | 8.48 | 4.5 |
| `--info` on `--fork-fill` over `--surface` | 5.26 | 5.86 | 4.5 |
| `--on-brand` on `--brand` | 5.42 | 8.63 | 4.5 |
| `--on-danger` on `--danger` | 6.05 | 5.93 | 4.5 |
| `--verified` hairline on `--bg` | 3.47 | 10.01 | 3.0 |
| `--text` on `--verified-fill` over `--surface` | 14.85 | 11.68 | 4.5 |

Light `--verified` passes as a boundary and fails as text (3.47). That is why gold is never text.

Not measured: glass surfaces over scrolling content. Section 3.1 puts the composer on solid `--surface` for that reason.

---

## 3. Host app grammar: one shell, two modes

### 3.1 The shell [law]

One page. One column, `max-width: 48rem`. Header, timeline, composer. This is `AppShell.tsx` with the header contents replaced.

```
┌──────────────────────────── 48rem ────────────────────────────┐
│ [stax://uniswap.base.eth@1.4.0            ] (Light)  Creator  │  address row
│ sha384 9kQ2…v8xA   Base #24,891,204   AppEntrypoint           │  proof line
│▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔│  gold, verified only
│                                                    (toasts)   │
│   timeline: messages and embedded cards                       │
│                                                               │
│   ┌───────────────────────────────────────────────────────┐   │
│   │ App card                                    Maximize  │   │
│   └───────────────────────────────────────────────────────┘   │
│                                                               │
│ ┌───────────────────────────────────────────────────────────┐ │
│ │ composer                                                  │ │
│ └───────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────┘
```

| Region | Element | Contents |
| --- | --- | --- |
| Address row | `header` | address field, mode pill, mode switch, theme, account |
| Proof line | `p` in `header`, `role="status"` | hash, block, contract. Empty when no app runs. |
| Toasts | corner stack under the header [law: AppShell] | work past 300ms |
| Timeline | `section[aria-label="Conversation"]` | messages, cards |
| Composer | bottom, solid `--surface`, `--border-strong`, `--radius-md` | the only input. Morphs into the sheet. |

Fixed grammar, both modes: column width, composer position, card anatomy, palette, keyboard map, sheet, toasts.

What a mode changes: the address row contents, which cards appear, what the recommendation is.

Mode is one field in the shell Model. Switching mode does not navigate, does not clear the conversation, and does not remount cards.

### 3.2 Card anatomy

```
┌───────────────────────────────────────────────────────────┐
│ Title in serif                                  Maximize  │
│ Result line. The thing the user wanted.                   │
│                                                           │
│ body                                                      │
│                                                           │
│ [Primary]  Secondary                                      │
└───────────────────────────────────────────────────────────┘
```

- `article` with an `h2`. `--surface`, `--border`, `--radius-md`. No shadow.
- Content order follows `Design.md` 4: result, then state and the one decision, then reason, then evidence on demand.
- One primary button per card at most. Brand fill. Secondary actions are text buttons.
- `Maximize` is a text button, top right, muted. It reads `Minimize` when maximized. It is user-only.
- A card with nothing to show shows nothing. An empty state is valid.

### 3.3 Maximize and minimize [law]

```
 embedded                full                        split
┌──────────┐      ┌──────────────────────┐   ┌────────┬─────────────────┐
│ timeline │      │ Title       Minimize │   │ chat   │ Title  Minimize │
│ ┌──────┐ │  →   │                      │ ↔ │ rail   │                 │
│ │ card │ │      │ card, full bounds    │   │ 22rem  │ card            │
│ └──────┘ │      │                      │   │        │                 │
│ composer │      └──────────────────────┘   │composer│                 │
└──────────┘                                 └────────┴─────────────────┘
```

- The card is one component instance in all three layouts. Its Model, scroll position, and focus survive.
- The move runs as a View Transition named for the card id, 240ms.
- Trigger axis is `user`. The agent has no verb that maximizes, minimizes, or splits. It cannot promise one.
- `Escape` minimizes. Invoking Maximize on a maximized card minimizes it. Toggles toggle.
- Under 60rem wide, split is unavailable and its command is absent.
- In full layout the proof line stays visible above the card. An app can never cover its own proof.

### 3.4 Normal Mode: the trustless wallet browser [brief]

Normal Mode is the default. It opens and runs immutable apps published on Base.

#### 3.4.1 Opening an app

```
stax://name@version
   │
   ├─ 1 resolve     name and version → AppEntrypoint record on Base     RESOLUTION_FAILED
   ├─ 2 manifest    record → manifest. Parse and validate.              MANIFEST_INVALID
   ├─ 3 integrity   hash(fetched bytes) = hash in the record            INTEGRITY_MISMATCH
   ▼
  run in the app card, proof line set, gold hairline on
```

The step-to-code mapping is inferred from the code names [new]. Confirm against `AppEntrypoint.sol` before build (8.2).

States of the address row:

| State | Address row | Proof line | Card |
| --- | --- | --- | --- |
| Empty | placeholder `stax://` | empty | none. The composer shows the one recommendation. |
| Verifying, under 300ms | the typed id | empty | none |
| Verifying, past 300ms | the typed id | empty | toast: `Verifying uniswap.base.eth` then the current step name |
| Running | the verified id | hash, block, contract, gold hairline | app card |
| Blocked | the typed id, rust hairline | the error code in rust | block screen |

The app card:

- Title: the app name from the verified manifest. Result line: empty. The app surface fills the body.
- The app runs in a sandboxed surface inside the card bounds. It cannot draw outside them. It cannot draw the sheet, the address row, or the proof line.
- The card has no host buttons besides Maximize. The app owns its body.

#### 3.4.2 Service discovery strip [brief]

Three swappable services. The mode pill is always visible. The strip opens in place below the address row.

```
closed:   [stax://uniswap.base.eth@1.4.0                ] (Light)  Creator

open:     [stax://uniswap.base.eth@1.4.0                ] (Light)  Creator
          Wallet    <active wallet service>              Change
          Explorer  <active explorer service>            Change
          Node      ( Light | Local | Fork )
```

- The mode pill is the only pill in the product. `--radius-pill`, `--text-sm`, weight 600.
- The strip is controls. It shows no block ticker, no latency, no peer count, no balance.
- `Change` opens a listbox of discovered services of that kind. Picking one swaps the Layer. Nothing else on screen changes.
- The Node control is a three-option radio group. Arrow keys move, Space selects.

Mode pill states:

| Mode | Pill | Shell effect |
| --- | --- | --- |
| Light | `--surface-2` fill, `--text` | none. Calm is the healthy state. |
| Local | `--brand-fill`, `--brand` text | none |
| Fork | `--fork-fill`, `--fork` text, dashed border | every card that shows fork state gets `--border-fork` and the line `Fork of Base #<block>` |

Fork mode is loud on purpose. A person must never mistake a simulated balance for a real one.

The strip defaults to closed [new]. Reason: `Design.md` 13 bans standing status chrome. See critique row 2.

#### 3.4.3 The Wallet sheet: permission and signing [brief]

The sheet is the composer, morphed [law: "the composer is the only input, and it morphs"]. It is bottom anchored, shell width, `--shadow-2`. It is not a centered modal and not a page.

```
┌───────────────────────────────────────────────────────────────┐
│ Sign transaction                                              │  serif
│ uniswap.base.eth@1.4.0   sha384 9kQ2…v8xA                     │  host's verified record
│ ┌┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┐ │
│ ┆ Simulated on fork of Base #24,891,204                     ┆ │  dashed, fork fill
│ ┆   ETH      −0.25                                          ┆ │
│ ┆   USDC   +712.40                                          ┆ │
│ ┆   Gas    <max fee> ETH                                    ┆ │
│ └┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┘ │
│ To  0x<contract>                                    Details   │
│                                          [Reject]   [Sign]    │
└───────────────────────────────────────────────────────────────┘
```

Laws of the sheet:

1. **Host-owned.** The host renders it from the host's own verified record. No string in the sheet comes from the app except the transaction itself.
2. **User-only.** Sign and Reject are on the `user` trigger axis. The agent cannot invoke them, cannot see them as tools, and cannot promise them. A conversational "sign it" opens the sheet. It does not sign.
3. **Simulation is mandatory.** [brief] Sign does not exist until the local ZEVM fork simulation returns a diff.
4. **No diff, no Sign.** [new] If the simulation reverts or cannot run, the sheet shows the reason and offers Reject and Try again. There is no path to sign without a diff. Reason: a bypass here defeats law 3. See 8.4.
5. **Approval covers what was shown.** [law] If the transaction changes, the sheet reruns the simulation and asks again.
6. **Focus lands on Reject.** `Escape` rejects. A forced close rejects.
7. **The app goes inert** while the sheet is open. The proof line stays visible.

Diff rows: asset in sans, amount in mono, tabular, weight 600, right aligned on the decimal. A minus sign is U+2212. Losses are `--text`. Gains are `--text`. Color does not rank the rows. The sign does.

Sheet states:

| State | Body | Actions |
| --- | --- | --- |
| Simulating, under 300ms | empty diff frame | Reject |
| Simulating, past 300ms | `Simulating on fork of Base #<block>` | Reject |
| Ready | diff | Reject, Sign |
| Reverted | the revert reason, mono, `role="alert"` | Reject, Try again |
| Cannot simulate | the cause in plain words | Reject, Try again |
| Signed | sheet closes. The composer returns. A toast carries the transaction hash if broadcast runs past 300ms. | |
| Fork mode | same diff. The button reads `Sign on fork`. [new] | Reject, Sign on fork |

`Details` discloses evidence in place: calldata, decoded call, full address, nonce. Closed by default.

Permission variant: same sheet, title `Connect`, body lists what the app asks for, actions Reject and Connect. The permission list is [open] 8.3. This spec names no permission.

#### 3.4.4 The Hard-Fail Integrity Block [brief]

The block screen replaces the app card body. No app byte is rendered or executed.

```
┌───────────────────────────────────────────────────────────────┐  1px rust, rust 10% fill
│ This app did not load                                         │  serif, --text-xl
│ INTEGRITY_MISMATCH                                            │  mono, rust
│                                                               │
│ Expected   sha384-<full hash>                                 │
│            AppEntrypoint on Base, block #24,891,204           │
│ Received   sha384-<full hash>                                 │
│            ipfs://<cid>                                       │
│                                                               │
│ [Return to verified pin]                                      │
└───────────────────────────────────────────────────────────────┘
```

Zero bypass, stated as structure:

- No "Proceed anyway". No "I understand the risk". No checkbox.
- No command, no keyboard path, no setting, and no flag in Normal Mode loads the bytes.
- The agent has no verb that loads the bytes.
- The fetched bytes are discarded before the screen paints.
- `role="alert"`. Focus moves to the heading.
- The address row gets `--border-block`. The proof line shows the code.

Error taxonomy:

| Code | Step | The screen shows | Action |
| --- | --- | --- | --- |
| `RESOLUTION_FAILED` | 1 | the `stax://` id, the node mode used, the cause | Try again |
| `MANIFEST_INVALID` | 2 | the record address, the first failing field | Return to verified pin |
| `INTEGRITY_MISMATCH` | 3 | expected hash with its block, received hash with its source | Return to verified pin |

`Return to verified pin` appears only when an earlier pinned version exists. With no pin, the screen has no button. That is a valid state.

`Try again` reruns the whole pipeline. It never skips a step.

Copy is fixed: one title for all three codes, the code, the two facts, one action. No paragraph explains hashing.

#### 3.4.5 The Explorer card

Build it from `tevm-games/src/explorer/View.vibe` unchanged in structure: search field, heading, definition list, tables in a scroll region, `details` for calldata and logs, source and permalink.

- `Replay locally` stays the one action. Its result gets `--border-fork` and the fork line. Replay is a simulation.
- The source line names the Explorer Service in use. Swapping the service in the strip changes the source line.
- Rename the `be-` tokens to the names in section 2 when porting: `--ink` to `--text`, `--muted` to `--text-muted`, `--line` to `--border-color`, `--sunken` to `--surface-2`, `--accent` to `--brand`.

### 3.5 Creator Mode: the greenfield app factory [brief]

Same shell. Same column. The address row shows the project name instead of a `stax://` id. There is no proof line and no gold until release.

A local build runs in the same app card with `--border-fork` and the line `Local build`. [new] Reason: an unverified build must never look verified.

Five cards. Each embeds at column width and maximizes by 3.3.

#### BYOA Code-Mode MCP connection card

```
┌───────────────────────────────────────────────────────────────┐
│ Connect your agent                                  Maximize  │
│ https://stack.tevm.sh/mcp                              [Copy] │
│ stax mcp                                                Copy  │
└───────────────────────────────────────────────────────────────┘
```

- Result: the endpoint, mono. Primary: Copy.
- Once an agent connects, the result line becomes `Connected` plus the agent's own name. The endpoint moves to evidence.
- Maximized: the Code-Mode `run` cell. A call that needs a person shows the same sheet as 3.4.3. The agent cannot approve its own call.
- No connection diagram. No list of supported agents.

#### Greenfield build DAG card

```
┌───────────────────────────────────────────────────────────────┐
│ Build                                               Maximize  │
│ 5 targets passed                                              │
│   //:core         cached                                      │
│   //:contracts    built      <time>                           │
│   //:integrity    built      <time>                           │
│   //:formal       cached                                      │
│   //:uphill       cached                                      │
└───────────────────────────────────────────────────────────────┘
```

- Embedded: a list in dependency order, indented by depth. Target in mono, state in sans, time in mono.
- Maximized: the same rows plus edges, drawn as an SVG graph. The graph is the maximized view, never the embedded one.
- States per row, each a word: `queued`, `building`, `cached`, `built`, `failed`. A failed row opens its log in place.
- A failed build leads with the failed target as the result line. Primary: Rebuild.
- No progress ring. No percent bar unless the build reports real counts.

#### Mythical History stacked diff card

```
┌───────────────────────────────────────────────────────────────┐
│ History                                             Maximize  │
│ 5 changes, linear                                             │
│ ○ formal      <change id>   <description>                     │
│ ○ host        <change id>   <description>                     │
│ ● core        <change id>   <description>                     │
│ ○ contracts   <change id>   <description>                     │
│ ○ docs        <change id>   <description>                     │
│ ───────────────────────────────────────────────────────────── │
│ diff of the selected change                                   │
└───────────────────────────────────────────────────────────────┘
```

- A listbox of changes, newest on top. Arrow keys move the selection. The diff below follows.
- Embedded shows the diff stat. Maximized shows the full diff.
- The stack is a single line. No branch graph, no avatars, no relative timestamps.

#### Uphill and Lean verification scorecard card

```
┌───────────────────────────────────────────────────────────────┐
│ Verification                                        Maximize  │
│ Ready to release                                              │
│   Lean      0 sorry                                           │
│   Uphill    96 / 100                                          │
│   <failing rule, if any, with its reason>                     │
└───────────────────────────────────────────────────────────────┘
```

- The result line is a verdict in words: `Ready to release` or `Not ready` plus the first reason. [law: reasons before numbers]
- Numbers appear because they compare against a bar: `0 sorry`, `96 / 100`.
- Each failing check is a row with its reason and a link to the file. Passing checks collapse into a count.
- No gauge, no ring, no letter grade, no trend chart, no confetti.

#### Base `AppEntrypoint` release card

```
┌───────────────────────────────────────────────────────────────┐
│ Release                                             Maximize  │
│ <name>@<version>                                              │
│   Manifest   sha384-<hash>                                    │
│   Contract   AppEntrypoint on Base  0x<address>               │
│ [Release]                                                     │
└───────────────────────────────────────────────────────────────┘
```

- Release is a transaction. It opens the sheet from 3.4.3 with a mandatory fork simulation. There is one signing path in the product.
- Release is disabled while the scorecard reads `Not ready`. The card says which check blocks it.
- After release, the card gains the gold hairline and a proof line, and its primary becomes `Open`. Open switches to Normal Mode and runs the `stax://` address through the full pipeline in 3.4.1.

That last step is the loop. The creator sees their app verified the same way every user will.

### 3.6 States every surface covers

| State | Rule |
| --- | --- |
| Default | result first |
| Focus | `--focus` ring, `--focus-offset`, both themes |
| Empty | the one recommendation, or nothing |
| Loading under 300ms | nothing |
| Loading past 300ms | a text act line that names the real step |
| Error | what the user was doing, the cause, one next step |
| Dark | every token has a dark value. No surface hardcodes a color. |
| Narrow, 390px | one column. Card padding drops to `--space-3`. Definition lists stack. Tables scroll inside their region. |

---

## 4. Three-way invocation parity and keyboard model

### 4.1 Three paths, one command [law]

Every capability is a command. Every command has three equal paths.

```
conversation ─┐
/name         ├──►  command  ──►  the same update, the same card
UI control   ─┘
```

| Path | Model in the loop |
| --- | --- |
| Conversation | yes. The agent picks the command. |
| `/name` | no. `/name` alone invokes. `/name` plus text hands both to the agent. |
| UI control | no. Zero AI. A button sends a message to `update`. |

A button with no command is a bug. A command with no button is fine. Prompt-string buttons are banned.

### 4.2 Trigger axis

Every command declares `user`, `agent`, or `both`.

| Command | Axis | `/name` | Control |
| --- | --- | --- | --- |
| Open an app | both | `/open stax://…` | address field |
| Search the explorer | both | `/explore <query>` | Explorer search field |
| Replay locally | both | `/replay <tx>` | Replay locally |
| Build | both | `/build` | Rebuild |
| Verify | both | `/verify` | scorecard card |
| Show history | both | `/history` | History card |
| Connect an agent | both | `/connect` | Copy |
| Prepare a release | both | `/release` | Release |
| Sign, Reject, Connect in the sheet | **user** | none | sheet buttons |
| Maximize, Minimize, Split | **user** | `/maximize`, `/minimize`, `/split` | card button |
| Switch mode | **user** | `/normal`, `/creator` | mode switch |
| Switch node mode | **user** | `/node light`, `/node local`, `/node fork` | Node control |
| Swap a service | **user** | `/wallet`, `/explorer` | Change |
| Theme | **user** | `/theme` | theme button |
| Stop | **user** | `/stop` | `Escape` |
| Return to verified pin | **user** | `/pin` | block screen button |

`/name` values are proposals [new] except `/` itself. Sign has no slash name on purpose. Signing takes a deliberate act inside the sheet.

User-only commands are invisible to the agent. It cannot call them or claim them.

### 4.3 The palette

- `/` in an empty composer, or `Mod+K` anywhere, opens it.
- The recommended next step is the first row, in the one recommendation treatment: `--brand-fill` row, brand text.
- Bare `/` then `Enter` runs the recommendation.
- Typing filters. Arrow keys move. `Enter` runs. `Escape` closes and returns focus to where it was.
- The list holds commands only. No recent files, no settings search, no AI suggestions row.
- Absent beats disabled. A command that cannot run here is not listed.

Recommendation by state:

| State | Recommendation |
| --- | --- |
| Normal, nothing open | Open an app |
| Normal, blocked with a pin | Return to verified pin |
| Creator, nothing built | Build |
| Creator, build failed | Rebuild |
| Creator, built, not verified | Verify |
| Creator, ready | Release |
| Creator, released | Open |
| None applies | empty row. That is correct. |

### 4.4 Keyboard map

Rule: no binding uses a chord the browser reserves (`Mod+L`, `Mod+T`, `Mod+W`, `Mod+N`, `Mod+R`). The same keys work on `stack.tevm.sh` and in Electrobun. `Mod` is Command on macOS and Control elsewhere.

**Global**

| Key | Action |
| --- | --- |
| `/` in an empty composer | open the palette |
| `Mod+K` | open the palette |
| `Enter` in the composer | send |
| `Shift+Enter` | newline |
| `Escape` | see 4.5 |
| `Alt+ArrowUp`, `Alt+ArrowDown` | move focus to the previous or next card |
| `Alt+A` | focus the address field |
| `Alt+C` | focus the composer |
| `Tab`, `Shift+Tab` | document order: address row, timeline, composer |

**Card has focus** (focus is on the card, not in a field)

| Key | Action |
| --- | --- |
| `Enter` | run the card's primary action |
| `M` | maximize or minimize |
| `S` | split or leave split |
| `E` | open or close evidence |
| `Tab` | into the card's controls |

**Palette**

| Key | Action |
| --- | --- |
| `ArrowUp`, `ArrowDown` | move |
| `Enter` | run the selection. With no typing, runs the recommendation. |
| `Escape` | close |

**Sheet**

| Key | Action |
| --- | --- |
| `Tab` | Reject, Details, Sign, in that order after the diff |
| `Enter` on the focused button | activate it |
| `Mod+Enter` | Sign, only in the Ready state |
| `Escape` | Reject |

Plain `Enter` never signs unless focus sits on Sign. Focus opens on Reject.

**Block screen**

| Key | Action |
| --- | --- |
| `Enter` | the one action, if present |
| `Escape` | nothing. There is no dismissal that loads the app. |

**Lists and radios** (History, build rows, Node control, service listbox)

| Key | Action |
| --- | --- |
| `ArrowUp`, `ArrowDown`, `Home`, `End` | move |
| `Space`, `Enter` | select |

### 4.5 Escape order

`Escape` does the first thing that applies and stops.

```
1  palette open          → close it
2  sheet open            → Reject
3  listbox or menu open  → close it
4  strip open            → close it
5  card maximized        → minimize
6  foreground work       → stop it
7  otherwise             → nothing
```

### 4.6 Focus rules

- Focus is always visible. `--focus` on every focusable element in both themes.
- Maximize and minimize keep focus on the card. The element does not remount.
- Closing the palette, the sheet, or the strip returns focus to the element that opened it.
- A new card does not steal focus. It announces as content.
- The block screen takes focus. It is an alert.
- Landmarks are stable: `header`, conversation `section`, composer. Reshaping never renames them.

---

## 5. `@effect/ui` component contract

Verified against the `@effect/ui` docs in `tevm-games/node_modules/@effect/ui` and against `View.vibe`. `@effect/ui-kit` is named in those docs and is not installed in `tevm-games`. Confirm it is available before using its `Dialog` or `ToastProvider` (8.6).

### 5.1 Primitive mapping

| Design primitive | `@effect/ui` construct | Notes |
| --- | --- | --- |
| Shell | `Html.component({ name: "Shell", model, message })` at the root | Model holds `mode`, `layout`, `maximized`, `paletteOpen`, `stripOpen`, `sheet`. |
| Mode | a literal field `"normal" \| "creator"` in the Shell Model | Not a route. Switching does not remount. |
| Screen state of a surface | `schema` with a literal `phase`, as `View.vibe` does, or `UiSchema.TaggedEnum` when variants carry different data | The open pipeline is a tagged enum. See 5.2. |
| Message | `UiSchema.TaggedEnum({ … })` | Past-tense facts: `ClickedSign`, `PressedEscape`, `SucceededVerify`. Never `SetMode`, never `Noop`. |
| Card | one `Html.component` per card kind, keyed by card id | The Shell declares each card inside `h.keepAlive((s) => Card(s, { key }))`. The instance survives a move between timeline and maximized bounds. |
| Card frame | a stateless view function `Card(h)` that returns its builder | CapitalCase. The caller adds children. |
| Maximize and minimize | `$.evolve({ maximized }).viewTransition(["maximize"])` in Shell `update` | Card root gets `.style({ viewTransitionName: "card-" + id })`. Time it with `:active-view-transition-type(maximize)`. |
| Card to Shell | card `events`: `RequestedMaximize`, `RequestedMinimize` | Shell maps them in `onEmit` to `RequestedMaximizeCard({ id })`. A card never maximizes itself. |
| Palette | `h.div.popover("manual", open)` owned by the Shell, with a headless listbox for rows | Escape and outside press are dismissal requests to the Shell. |
| Sheet | `h.dialog.modal(open)` owned by the Shell | `cancel` maps to `RequestedRejectSheet`. A `close` while `open` is still true is a Reject. The host fails closed. |
| Toasts | one provider at the root, `restore: false` | The 300ms hold is CSS (`--motion-hold`), plus a `WaitBeforeToast` Command so a settled result cancels the toast before it mounts. |
| Chain reads | `Query.Service`, declared in each component's `queries` | The Model never copies fetched data. A changed result re-renders with no message. |
| Live chain data | `Query.StreamService` | New heads for the Explorer card. |
| Writes | `Command.Service` in the file of the component that runs it | `SimulateTransaction`, `SignTransaction`, `VerifyApp`, `BuildTargets`. The body returns the consumer's message through `Effect.match`. |
| Swappable service | an Effect service tag with one Layer per implementation | Wallet, Explorer, Node. The strip swaps the Layer. Components keep naming the tag. |
| Swappable view | `Feature.Service` | Only where a service brings its own UI, such as a wallet's account picker. |
| Global keys | `HtmlSubscription.onDocument("keydown", …)` for `Mod+K` and the `Alt` bindings | `HtmlSubscription.shortcuts` skips modifier combos by default. |
| Card keys | `HtmlSubscription.shortcuts([{ key: "m", … }])` gated on `model.focusedCard` | The default skips keys typed into a field, which is the behavior wanted. |
| `Escape` | one `shortcuts` row with `whileTyping: true` and `whileModal: true` | One handler implements the order in 4.5. |
| Secrets | `Schema.Redacted` in Models, messages, and Command args | Redacted from the message log, history, and server page state. |
| History restore | `restore` on the Shell clears `sheet`, `paletteOpen`, `stripOpen` | Back never reopens a signing sheet. |

### 5.2 Core schemas

Written in stock VibeLang, in the style of `View.vibe`. Field lists are the design contract, not final names.

```ts
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"

export schema Proof { id:string; hash:string; block:string; contract:string }

export const OpenState = UiSchema.TaggedEnum({
  Empty:{},
  Verifying:{id:string, step:"resolve" | "manifest" | "integrity"},
  Running:{proof:Proof},
  Blocked:{id:string, code:"RESOLUTION_FAILED" | "MANIFEST_INVALID" | "INTEGRITY_MISMATCH", expected:string, received:string, source:string, pin:string}
})

export const SheetState = UiSchema.TaggedEnum({
  Closed:{},
  Simulating:{request:string},
  Ready:{request:string, forkBlock:string, deltas:Delta[], gas:string},
  Reverted:{request:string, reason:string},
  Unavailable:{request:string, cause:string}
})

export schema Delta { asset:string; amount:string }

export schema ShellModel {
  mode:"normal" | "creator"
  node:"light" | "local" | "fork"
  layout:"embedded" | "full" | "split"
  maximized:string
  paletteOpen:boolean
  stripOpen:boolean
}

export const ShellMsg = UiSchema.TaggedEnum({
  ClickedModeSwitch:{},
  PickedNodeMode:{node:"light" | "local" | "fork"},
  RequestedMaximizeCard:{id:string},
  RequestedMinimizeCard:{},
  PressedEscape:{},
  PressedPaletteKey:{},
  ClickedSign:{},
  RequestedRejectSheet:{},
  SucceededVerify:{proof:Proof},
  FailedVerify:{code:"RESOLUTION_FAILED" | "MANIFEST_INVALID" | "INTEGRITY_MISMATCH", expected:string, received:string, source:string}
})
```

Structural guarantees the types carry:

- `Blocked` has no field that holds app bytes. The view cannot render what the Model cannot hold.
- `ClickedSign` is handled only when `SheetState` is `Ready`. In every other state `update` returns the Model unchanged.
- No message maximizes a card from a Command result. `RequestedMaximizeCard` is sent by a view handler or a key handler only. The agent's tool surface has no path to it.

### 5.3 `HostLayers`: one app, two hosts [brief]

```
                    Shell and every card (identical source)
                                   │
                       requires service tags only
                                   │
              ┌────────────────────┴────────────────────┐
     HostLayers.web                            HostLayers.desktop
     stack.tevm.sh                             Electrobun
              │                                          │
   BrowserHost, router, HTTP               BrowserHost in the webview, router,
   browser storage                         native bridges for keychain, files, node
```

- `HostLayers` is one value per host that provides every platform Layer. Each entry module provides it once. Components never import a host.
- Domain Layers are provided by the component that needs them with `Component.provide`. They are never provided in an entry module.
- The component tree is byte-identical across hosts. A host difference is a Layer difference.
- When a host lacks a service, its Layer returns a typed unavailable state. The UI shows the honest next step. It does not hide or grey the control. [law: `Design.md` 12]
- No component reads the user agent, the window type, or an `isDesktop` flag.

The service list inside `HostLayers` is [open] 8.5. This spec names Wallet, Explorer, and Node because the brief does.

### 5.4 Deterministic controls, enforced

- A view handler sends a message. `update` is pure. It returns the next Model and Commands.
- No Command that calls a model is reachable from a button's message. Review checks this by reading `update`.
- The agent's commands and the user's commands are separate registries built from the same definitions, filtered by trigger axis. A `user` command is absent from the agent registry.

### 5.5 Tests the contract implies

| Level | Test |
| --- | --- |
| `Story` | `ClickedSign` in `Simulating`, `Reverted`, and `Unavailable` leaves the Model unchanged. |
| `Story` | `PressedEscape` follows the order in 4.5, one step per press. |
| `Scene` | The `Blocked` view has no element with a proceed action for any of the three codes. |
| `Scene` | The sheet in `Ready` renders deltas from the Model and no app-provided string besides the request. |
| `Play` | Maximize then minimize keeps the card's Model and focus. |
| `Play` | A Command that settles in 200ms mounts no toast. One that settles in 400ms mounts one. |
| `Play` | The same suite passes under `HostLayers.web` and a test double of `HostLayers.desktop`. |

---

## 6. Self-critique

Run with `design-critique`. That skill reviews supplied evidence: screenshots, recordings, axe output. None exists for this spec. This table critiques the spec text only.

| # | Location | Finding | Rule | Severity | Fix |
| --- | --- | --- | --- | --- | --- |
| 1 | 2.1 `--verified` and `--warning` | Gold and amber sit close in hue. A reader could take a verified hairline for a warning. | Hierarchy and consistency | major | Kept apart by role: gold is hairline and wash only, warning is text only, and each has its own words. Needs a screenshot check in both themes before build. |
| 2 | 3.4.2 strip | The brief asks for a service discovery strip. `Design.md` 13 bans standing status chrome. | Product laws | major | Strip defaults closed. Only the mode pill stands. The strip holds controls and no live readouts. Will decides if closed is right (8.7). |
| 3 | 3.1 proof line | A line that never leaves the header is standing chrome. | Product laws | major | Kept. It is evidence for the running app, not system status, and it is empty when no app runs. This is the one deliberate exception. |
| 4 | 3.4.3 law 4 | "No diff, no Sign" blocks a user whose transaction cannot be simulated. | Usability, dead end | major | Kept as the position. The dead end has a named next step, Try again. Logged as 8.4. |
| 5 | 4.2 slash names | The `/name` values are not in the brief. | NO INVENTION | major | Marked [new] as proposals. Will names them. |
| 6 | 3.5 `Local build` label, `Sign on fork` label | Copy the brief does not name. | NO INVENTION | minor | Marked [new]. Each prevents a false trust reading. Cut either and the state lies. |
| 7 | 3.4.4 `MANIFEST_INVALID` with no pin | The screen has no action. | Usability, dead end | minor | Valid. Nothing the user can do fixes a bad manifest. The address field stays usable. |
| 8 | 4.4 card keys `M`, `S`, `E` | Single keys work only when a card has focus. A person in the composer must press `Alt+ArrowUp` first. | Keyboard | minor | Kept. Chords that work on the web without browser conflict are few. `/maximize` covers the composer path. |
| 9 | 3.5 MCP card | "Connect your agent" is a title the brief does not word. | NO INVENTION | minor | Card titles are placeholders until Will rewrites copy. |
| 10 | 2.3 `--font-serif` | No serif family is named in the sources. | Missing evidence | minor | System serif stack, zero downloads. Logged as 8.1. |
| 11 | 3.4.1 pipeline | Step-to-code mapping is inferred from the three names. | Missing evidence | major | Confirm against `AppEntrypoint.sol`. Logged as 8.2. |
| 12 | 5 whole section | `HostLayers` and the service tags are specified from the brief, not from Stax source. No Stax repo was found on this machine. | Missing evidence | major | Treat section 5 as a contract proposal until checked against code. |
| 13 | 3.5 scorecard | `96 / 100` is a score on a surface. | `Design.md` 7 | minor | Kept. It compares against a release bar and changes the user's move. The verdict in words comes first. |
| 14 | whole spec | Length. This document is long for a team that wants minimal text. | MINIMAL TEXT | minor | The laws fit on section 7. Build from the tables. |

What works and must not change by accident: the 48rem column, the composer as the only input, the sheet as a morphed composer, one signing path for swaps and releases, text for every state.

**Verdict: blocked (missing evidence).** The spec cannot pass critique until a prototype yields screenshots of focus, error, empty, narrow, and dark states, and until rows 11 and 12 are checked against source.

---

## 7. Visual cut list

Stax refuses each of these. Adding one needs Will's word.

**Chrome**

- No sidebar. No tab bar. No second page.
- No standing status bar. No block ticker, gas ticker, peer count, sync bar, or latency dot.
- No breadcrumb. No footer. No provenance footer.
- No notification badge counts on cards.
- No floating action button.

**Dashboard habits**

- No analytics dashboard. No summary home.
- No KPI card row. No stat tiles.
- No charts on any default surface. No sparklines.
- No gauges, rings, or letter grades on the scorecard.
- No "was this helpful" prompt.

**Crypto habits**

- No purple. No neon. No gradient of any hue.
- No glassmorphic token cards. No glow. No animated borders.
- No token logos grid. No portfolio pie. No fiat price ticker.
- No identicon or blockie unless Will names one.
- No shield, lock, or checkmark icon standing in for a hash.
- No "Secure" or "Verified" label without the hash beside it.
- No countdown timers. No urgency copy.

**Motion**

- No spinners. Not under 300ms, not over.
- No skeleton shimmer.
- No entrance stagger. No parallax. No confetti.
- No toast for work that settles under 300ms.
- No agent-forced maximize.

**Trust**

- No "Proceed anyway" on the block screen. No setting that adds one.
- No signing without a simulation diff.
- No app pixels in the sheet, the address row, or the proof line.
- No gold on anything the chain did not verify.

**Copy**

- No sentence beside a button. No tooltip that repeats a label.
- No onboarding tour. No feature catalog in an empty state.
- No em-dashes, no semicolons, no hype words in UI copy.
- No control, badge, or label the brief does not name.

---

## 8. Open questions

1. **Serif family.** Sources say "serif chapter titles" and name no face. Default here: the system serif stack. Confidence 60%.
2. **Pipeline mapping.** Do `RESOLUTION_FAILED`, `MANIFEST_INVALID`, and `INTEGRITY_MISMATCH` map to resolve, manifest, and integrity as drawn in 3.4.1? Needs `AppEntrypoint.sol`.
3. **Permission list.** What can an app ask for in the Connect sheet? The spec names nothing.
4. **No diff, no Sign.** Is there any transaction a user must be able to sign when simulation cannot run? Default here: no. Confidence 75%.
5. **`HostLayers` service list.** Which services beyond Wallet, Explorer, and Node does a host provide?
6. **`@effect/ui-kit`.** Is it available to Stax for `Dialog` and `ToastProvider`? It is not installed in `tevm-games`.
7. **Strip default.** Closed with only the mode pill standing, as specified, or always open as the brief's wording suggests? Default here: closed. Confidence 70%.
8. **Second mirror.** On `INTEGRITY_MISMATCH`, may the host fetch from another mirror and verify again? Verification still runs, so it is not a bypass. Not specified because the brief does not name it.
9. **Slash names.** Section 4.2 proposes them. Will names them.

Next action: build the single-file prototype from sections 2 through 4, capture the eight states in 3.6 in both themes, and rerun section 6 against the screenshots.
