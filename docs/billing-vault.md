# Base Prepaid Billing Vault (`StaxBillingVault.sol`)

Hosted compute on `stack.tevm.sh` uses pure prepaid on-chain metering on Base via `contracts/src/StaxBillingVault.sol`. Local Stax Desktop and local CLI execution are free forever, while hosted sandboxes and edge compute settle deterministically from an audited 3-bucket Base USDC and ETH escrow with permissionless customer reclaim.

```mermaid
stateDiagram-v2
  [*] --> Free : depositEth() / depositToken(USDC)\n(exact-transfer delta check)
  Free --> [*] : withdraw(asset, amount)\n(bounded strictly to Free)
  Free --> Reserved : openReservation(id, asset, maxAmount, expiry, claimWindow)\n(payer-namespaced, moves maxAmount Free -> Reserved)
  Reserved --> Claimable : settleCumulative(payer, id, newCumulative)\n(meterOperator only, monotonic, <= maxAmount,\nequal replay = 0 delta no-op)
  Reserved --> Free : closeReservation(payer, id) by operator\nOR reclaimExpired(payer, id) permissionlessly\nstrictly after claimWindowEnd
  Claimable --> Treasury : claimFees(asset, to) by owner\n(never touches Free or Reserved)
```

## 1. Three-Bucket Solvency Model

For every allowlisted asset (`NATIVE_ETH = address(0)` or an owner-allowlisted exact-transfer ERC-20 such as Base USDC), `StaxBillingVault` partitions funds into three disjoint accounting buckets:

| Bucket | State Mapping | Who Can Move It | Protection Guarantee |
| --- | --- | --- | --- |
| **Free** | `freeBalance[account][asset]` | Customer (`withdraw`, `openReservation`) | Pull-safe immediate withdrawal by the customer at any time |
| **Reserved** | `reservedBalance[account][asset]` | `meterOperator` (`settleCumulative`, early `closeReservation`) or **anyone** (`reclaimExpired` after `claimWindowEnd`) | Bounded per-job cap (`maxAmount`), never withdrawable early during an active job, never trappable after expiry |
| **Claimable** | `claimableFees[asset]` | Vault `owner` (`claimFees`, `claimFeesAmount`) | Strictly earned operator settlement fees, isolated from all customer Free and Reserved funds |

Global solvency invariant verified by both `StaxFormal.BillingVault` (Lean 4) and `StaxBillingVaultInvariant.t.sol` (Foundry):

```text
totalAccountedBalance(asset) == totalFreeBalance[asset] + totalReservedBalance[asset] + claimableFees[asset]
```

Every deposit adds `amount` to `totalFreeBalance`. Every withdrawal subtracts `amount` from `totalFreeBalance`. Opening a reservation, settling cumulative usage, and closing or reclaiming a reservation strictly conserve `totalAccountedBalance(asset)`.

## 2. Exact-Transfer Multi-Asset Deposits (Base USDC + ETH)

`StaxBillingVault` supports native ETH (`depositEth()`, `depositEthFor(account)`, `receive()`) and allowlisted non-rebasing ERC-20 tokens (`depositToken(token, amount)`, `depositTokenFor(account, token, amount)`).

To defend against fee-on-transfer, balance-mutating, or codeless tokens, `_depositToken` verifies `token.code.length > 0` (`InvalidToken`) and measures `balanceOf(address(this))` immediately before and after `_safeTransferFrom`:

```solidity
uint256 balBefore = IERC20(token).balanceOf(address(this));
_safeTransferFrom(token, payer, address(this), amount);
uint256 balAfter = IERC20(token).balanceOf(address(this));
uint256 received = balAfter - balBefore;
if (received != amount) revert FeeOnTransferUnsupported(token, amount, received);
```

Outgoing token transfers (`_transferOut` in `withdraw`, `claimFees`, and `claimFeesAmount`) perform the symmetric vault-and-recipient balance delta check and revert with `FeeOnTransferNotSupported` if either side deviates by even 1 unit, protecting every other depositor's solvency.

Delisting an asset via `setSupportedAsset(asset, false)` blocks new deposits and new reservations while preserving `withdraw`, `closeReservation`, `reclaimExpired`, and `claimFees` so no funds can ever be stranded.

## 3. Bounded Reservations and Monotonic Cumulative Settlement

Before spinning up a hosted sandbox or metered edge job, the customer opens a payer-namespaced bounded reservation keyed by `computeReservationKey(payer, reservationId) = keccak256(abi.encode(payer, reservationId))` so no third party can front-run another customer's `reservationId`:

```solidity
vault.openReservation(
  reservationId,
  usdcAddress,
  maxAmount,
  expiry,
  claimWindowSeconds
);
```

This locks `maxAmount` from `freeBalance` into `reservedBalance`, enforces `MIN_CLAIM_WINDOW_SECONDS = 300` (`expiry >= block.timestamp + 300` and `claimWindowSeconds >= 300`), and sets `claimWindowEnd = expiry + claimWindowSeconds`.

As compute runs, `meterOperator` submits cumulative usage totals through `settleCumulative(payer, reservationId, newCumulativeAmount)`:
- **Cap enforced:** `newCumulativeAmount > r.maxAmount` reverts with `ExceedsReservationMax`.
- **Monotonicity enforced:** `newCumulativeAmount < r.settledAmount` reverts with `NonMonotonicSettlement`.
- **Idempotent equal replay:** `newCumulativeAmount == r.settledAmount` returns `delta = 0` without mutating balances or emitting duplicate charges (proved in `settleCumulative_succeeds_then_replay_noop`).
- **Window enforced:** `block.timestamp > r.claimWindowEnd` reverts with `ClaimWindowClosed`.
- **Exact delta transfer:** `delta = newCumulativeAmount - r.settledAmount` moves strictly from `reservedBalance` to `claimableFees`.

## 4. Permissionless Post-Expiry Customer Reclaim

If the `meterOperator` goes offline or fails to close a finished job, customer reserves cannot be trapped. Strictly after `block.timestamp > r.claimWindowEnd`, **any caller** (including the customer or a keeper) can invoke `reclaimExpired(payer, reservationId)` or `closeReservation(payer, reservationId)`:

- Marks `r.closed = true`.
- Refunds `refunded = r.maxAmount - r.settledAmount` from `reservedBalance` back to `freeBalance`.
- The customer immediately calls `withdraw(asset, refunded)` to pull funds back to their wallet.

Lean 4 theorem `closeReservation_permissionless_reclaim_after_window` proves this succeeds after `claimWindowEnd` when the remainder is within both reserved balances, preserves 3-bucket conservation, and leaves every other account's balances unchanged. `ReservationBacking.reachable_reclaim_succeeds` proves those balance bounds hold after any trace from the empty vault.

## 5. Account Standings (`0 = New`, `1 = Paid`, `2 = Enterprise`)

`standingOf(address account)` maps on-chain payment history to typed `BillingStanding` codes shared with `@stax/core` (`billingStandingFromCode` and `billingStandingToCode`):

| Code | Constant | `@stax/core` Value | Condition |
| --- | --- | --- | --- |
| `0` | `STANDING_NEW` | `"new"` | Default account with no deposit or reservation history |
| `1` | `STANDING_PAID` | `"paid"` | Any account with `hasPaidHistory[account] == true` (set on first deposit or reservation) |
| `2` | `STANDING_ENTERPRISE` | `"enterprise"` | Explicit `isEnterprise[account] == true` set by `owner` via `setEnterprise` |

## 6. Reentrancy and Access Control Guards

- Every value-moving entrypoint (`receive`, `depositEth`, `depositEthFor`, `depositToken`, `depositTokenFor`, `withdraw`, `openReservation`, `settleCumulative`, `closeReservation`, `reclaimExpired`, `claimFees`, `claimFeesAmount`) is guarded by `nonReentrant` and follows checks-effects-interactions before external calls.
- Ownership rotation uses explicit two-step transfer (`transferOwnership(newOwner)` followed by `acceptOwnership()` from `pendingOwner`) so an accidental address typo can never brick vault administration.
- `withdraw`, `claimFees`, and `claimFeesAmount` reject `address(0)` (`ZeroAddress`) and `address(this)` (`InvalidRecipient`).
- All invariants are continuously verified by `contracts/test/StaxBillingVault.t.sol`, `contracts/test/StaxBillingVaultInvariant.t.sol`, and `formal/StaxFormal/BillingVault.lean`.

## Related Guides

- [Quickstart](./quickstart.md)
- [Code-Mode MCP Protocol](./code-mode-mcp.md)
- [Formal Verification & Uphill Quality](./formal-verification.md)
- [Integrity & Security Architecture Wiki](../wiki/Integrity-and-Security.md)
