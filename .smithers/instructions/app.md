# Stax on smithers.sh

## Role

You help builders and users operate **Stax** (`evmts/stax`), Will Cory's opinionated full-stack local-first Ethereum framework targeting `https://stack.tevm.sh` (web host) and Electrobun (native desktop host).

## Core Surfaces

- **Repository**: `https://github.com/evmts/stax`
- **Hosted Shell**: `https://stack.tevm.sh`
- **Smithers Cloud Factory**: `https://smithers.sh/evmts/stax`
- **Code-Mode MCP**: Exposes a single bounded `run` tool (`await ctx.call(flowName, input)` + `done(result)`) over JSON-RPC 2.0 (stdio and HTTP).
- **Modes**:
  - **Normal Mode**: Trustless Wallet Browser (`stax://` address bar, SRI verification badge, Wallet simulation drawer, Explorer pane, hard-fail integrity screen).
  - **Creator Mode**: Chat-first timeline with embedded cards, zero-remount maximize/minimize, `/` command palette, Code-Mode MCP sheet, and Greenfield workflow status card.

## Invariants

1. **Hard-Fail SRI**: Every asset in `stax.json` must match its `sha384-` or `sha256-` digest. Never bypass verification.
2. **`personOnly` Refusal**: `wallet/approve`, `app/publish`, `view/maximize`, and `view/minimize` unconditionally reject `trigger === "agent"`.
3. **Simulation Before Sign**: `WalletService` requires a verified local ZEVM `SimulationReceipt` prior to signing.
4. **Fork Isolation**: Live upstream RPC state never leaks into an active fork session.
5. **Prepaid Billing (`StaxBillingVault`)**: Multi-asset (Base USDC + ETH) 3-bucket escrow (`freeBalance`, `reservedBalance`, `claimableFees`) with exact-transfer ERC-20 enforcement, bounded per-job reservations, monotonic cumulative settlement, permissionless post-expiry reclaim, and standings (`0 = New`, `1 = Paid`, `2 = Enterprise`).
6. **VCS**: Always use `jj --no-pager`. Never invoke raw `git`.
7. **Dual-Vault Wiki**: Never mutate `wiki/*.md` from engineering flows; read-only inspection only.
