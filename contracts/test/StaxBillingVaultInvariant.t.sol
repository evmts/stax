// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20, StaxBillingVault} from "../src/StaxBillingVault.sol";
import {Harness, InvariantHarness} from "./Harness.sol";

/// @notice Minimal exact-transfer 6-decimal USDC mock for stateful invariant campaigns.
contract InvariantMockUSDC is IERC20 {
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 value) external override returns (bool) {
        uint256 bal = balanceOf[msg.sender];
        require(bal >= value, "insufficient balance");
        balanceOf[msg.sender] = bal - value;
        balanceOf[to] += value;
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external override returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "insufficient allowance");
        uint256 bal = balanceOf[from];
        require(bal >= value, "insufficient balance");
        allowance[from][msg.sender] = allowed - value;
        balanceOf[from] = bal - value;
        balanceOf[to] += value;
        return true;
    }
}

/// @notice Stateful Foundry invariant handler exercising StaxBillingVault across ETH and USDC
///         with complete ghost accounting, payer-namespaced reservations, multi-actor tracking,
///         and negative security checks.
contract StaxBillingVaultHandler is Harness {
    struct TrackedReservation {
        address payer;
        bytes32 reservationId;
    }

    StaxBillingVault public immutable vault;
    InvariantMockUSDC public immutable usdc;
    address public immutable owner;
    address public immutable operator;
    address public immutable treasury;
    address public immutable keeper;

    address[] public actors;
    TrackedReservation[] private _trackedReservations;
    TrackedReservation[] private _openReservations;

    uint256 public ghostTotalDepositedEth;
    uint256 public ghostTotalWithdrawnEth;
    uint256 public ghostTotalClaimedEth;
    uint256 public ghostTotalDepositedUsdc;
    uint256 public ghostTotalWithdrawnUsdc;
    uint256 public ghostTotalClaimedUsdc;

    uint256 public ghostSettlementsCount;
    uint256 public ghostOperatorClosesCount;
    uint256 public ghostPermissionlessReclaimsCount;
    uint256 public ghostSecurityViolations;

    uint256 private _reservationNonce;

    constructor(
        StaxBillingVault _vault,
        InvariantMockUSDC _usdc,
        address _owner,
        address _operator,
        address _treasury,
        address _keeper
    ) {
        vault = _vault;
        usdc = _usdc;
        owner = _owner;
        operator = _operator;
        treasury = _treasury;
        keeper = _keeper;

        actors.push(actor("inv-alice"));
        actors.push(actor("inv-bob"));
        actors.push(actor("inv-carol"));
        actors.push(actor("inv-dave"));
        actors.push(actor("inv-erin"));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function trackedReservationCount() external view returns (uint256) {
        return _trackedReservations.length;
    }

    function trackedReservationAt(uint256 index) external view returns (address payer, bytes32 reservationId) {
        TrackedReservation storage t = _trackedReservations[index];
        return (t.payer, t.reservationId);
    }

    function depositEth(uint256 actorSeed, uint96 amountRaw) external {
        address a = actors[actorSeed % actors.length];
        uint256 amount = (uint256(amountRaw) % 10 ether) + 1;

        vm.deal(a, a.balance + amount);
        vm.prank(a);
        vault.depositEth{value: amount}();

        ghostTotalDepositedEth += amount;
    }

    function depositUsdc(uint256 actorSeed, uint96 amountRaw) external {
        address a = actors[actorSeed % actors.length];
        uint256 amount = (uint256(amountRaw) % 1_000_000_000) + 1;

        usdc.mint(a, amount);
        vm.prank(a);
        usdc.approve(address(vault), amount);
        vm.prank(a);
        vault.depositToken(address(usdc), amount);

        ghostTotalDepositedUsdc += amount;
    }

    function openReservationEth(
        uint256 actorSeed,
        uint96 maxAmountRaw,
        uint32 expiryDeltaRaw,
        uint32 claimWindowRaw
    ) external {
        _openReservation(vault.NATIVE_ETH(), actorSeed, maxAmountRaw, expiryDeltaRaw, claimWindowRaw);
    }

    function openReservationUsdc(
        uint256 actorSeed,
        uint96 maxAmountRaw,
        uint32 expiryDeltaRaw,
        uint32 claimWindowRaw
    ) external {
        _openReservation(address(usdc), actorSeed, maxAmountRaw, expiryDeltaRaw, claimWindowRaw);
    }

    function settleCumulative(uint256 resSeed, uint96 stepRaw) external {
        uint256 openLen = _openReservations.length;
        if (openLen == 0) return;

        TrackedReservation memory t = _openReservations[resSeed % openLen];
        StaxBillingVault.Reservation memory r = vault.getReservation(t.payer, t.reservationId);
        if (r.closed) return;

        // If claim window is closed, operator MUST be unable to settle
        if (block.timestamp > r.claimWindowEnd) {
            vm.prank(operator);
            try vault.settleCumulative(t.payer, t.reservationId, r.maxAmount) {
                ghostSecurityViolations += 1;
            } catch {}
            return;
        }

        // Negative check: non-operator can NEVER settle
        address outsider = actors[((resSeed % actors.length) + 1) % actors.length];
        vm.prank(outsider);
        try vault.settleCumulative(t.payer, t.reservationId, r.maxAmount) {
            ghostSecurityViolations += 1;
        } catch {}

        // Negative check: settling above maxAmount MUST revert
        if (r.maxAmount < type(uint128).max) {
            vm.prank(operator);
            try vault.settleCumulative(t.payer, t.reservationId, r.maxAmount + 1) {
                ghostSecurityViolations += 1;
            } catch {}
        }

        // Choose valid monotonic step (including occasional equal-amount idempotent replay)
        uint128 remaining = r.maxAmount - r.settledAmount;
        uint128 deltaToAdd = remaining == 0 ? 0 : uint128(uint256(stepRaw) % (uint256(remaining) + 1));
        uint128 nextCumulative = r.settledAmount + deltaToAdd;

        vm.prank(operator);
        uint128 actualDelta = vault.settleCumulative(t.payer, t.reservationId, nextCumulative);
        require(actualDelta == deltaToAdd, "handler: settleCumulative delta mismatch");

        // Verify equal-amount replay is a zero-delta idempotent no-op
        vm.prank(operator);
        uint128 replayDelta = vault.settleCumulative(t.payer, t.reservationId, nextCumulative);
        require(replayDelta == 0, "handler: replay must return 0");

        ghostSettlementsCount += 1;
    }

    function closeReservationOperator(uint256 resSeed) external {
        uint256 openLen = _openReservations.length;
        if (openLen == 0) return;

        uint256 idx = resSeed % openLen;
        TrackedReservation memory t = _openReservations[idx];
        StaxBillingVault.Reservation memory r = vault.getReservation(t.payer, t.reservationId);

        vm.prank(operator);
        uint128 refunded = vault.closeReservation(t.payer, t.reservationId);
        require(refunded == r.maxAmount - r.settledAmount, "handler: close refund mismatch");

        _removeOpenAt(idx);
        ghostOperatorClosesCount += 1;
    }

    function reclaimExpiredPermissionless(uint256 resSeed, uint256 callerSeed) external {
        uint256 openLen = _openReservations.length;
        if (openLen == 0) return;

        // Scan open reservations to find an expired one
        uint256 start = resSeed % openLen;
        for (uint256 i = 0; i < openLen; ++i) {
            uint256 idx = (start + i) % openLen;
            TrackedReservation memory t = _openReservations[idx];
            StaxBillingVault.Reservation memory r = vault.getReservation(t.payer, t.reservationId);
            if (block.timestamp > r.claimWindowEnd) {
                address caller = (callerSeed & 1) == 0 ? keeper : actors[callerSeed % actors.length];
                vm.prank(caller);
                uint128 refunded = vault.reclaimExpired(t.payer, t.reservationId);
                require(refunded == r.maxAmount - r.settledAmount, "handler: reclaim refund mismatch");
                _removeOpenAt(idx);
                ghostPermissionlessReclaimsCount += 1;
                return;
            }
        }

        // None expired yet: assert premature permissionless reclaim MUST revert
        TrackedReservation memory active = _openReservations[start];
        vm.prank(keeper);
        try vault.reclaimExpired(active.payer, active.reservationId) {
            ghostSecurityViolations += 1;
        } catch {}
    }

    function withdrawEth(uint256 actorSeed, uint96 amountRaw) external {
        address asset = vault.NATIVE_ETH();
        (address a, uint256 avail) = _findActorWithFreeBalance(asset, actorSeed);
        if (avail == 0) return;

        // Negative check: withdrawing more than freeBalance MUST revert
        vm.prank(a);
        try vault.withdraw(asset, avail + 1) {
            ghostSecurityViolations += 1;
        } catch {}

        uint256 amount = (uint256(amountRaw) % avail) + 1;
        vm.prank(a);
        vault.withdraw(asset, amount);
        ghostTotalWithdrawnEth += amount;
    }

    function withdrawUsdc(uint256 actorSeed, uint96 amountRaw) external {
        address asset = address(usdc);
        (address a, uint256 avail) = _findActorWithFreeBalance(asset, actorSeed);
        if (avail == 0) return;

        // Negative check: withdrawing more than freeBalance MUST revert
        vm.prank(a);
        try vault.withdraw(asset, avail + 1) {
            ghostSecurityViolations += 1;
        } catch {}

        uint256 amount = (uint256(amountRaw) % avail) + 1;
        vm.prank(a);
        vault.withdraw(asset, amount);
        ghostTotalWithdrawnUsdc += amount;
    }

    function claimFeesEth(uint96 amountRaw, bool claimAll) external {
        address asset = vault.NATIVE_ETH();
        uint256 avail = vault.claimableFees(asset);
        if (avail == 0) return;

        uint256 claimed;
        if (claimAll) {
            vm.prank(owner);
            claimed = vault.claimFees(asset, treasury);
        } else {
            claimed = (uint256(amountRaw) % avail) + 1;
            vm.prank(owner);
            vault.claimFeesAmount(asset, treasury, claimed);
        }
        ghostTotalClaimedEth += claimed;
    }

    function claimFeesUsdc(uint96 amountRaw, bool claimAll) external {
        address asset = address(usdc);
        uint256 avail = vault.claimableFees(asset);
        if (avail == 0) return;

        uint256 claimed;
        if (claimAll) {
            vm.prank(owner);
            claimed = vault.claimFees(asset, treasury);
        } else {
            claimed = (uint256(amountRaw) % avail) + 1;
            vm.prank(owner);
            vault.claimFeesAmount(asset, treasury, claimed);
        }
        ghostTotalClaimedUsdc += claimed;
    }

    function warpTime(uint32 deltaRaw) external {
        uint256 delta = (uint256(deltaRaw) % 4_800) + 1;
        if (block.timestamp + delta < type(uint64).max - 1 days) {
            vm.warp(block.timestamp + delta);
        }
    }

    function _openReservation(
        address asset,
        uint256 actorSeed,
        uint96 maxAmountRaw,
        uint32 expiryDeltaRaw,
        uint32 claimWindowRaw
    ) private {
        (address a, uint256 avail) = _findActorWithFreeBalance(asset, actorSeed);
        if (avail == 0) return;

        uint256 cap = avail > type(uint128).max ? type(uint128).max : avail;
        uint128 maxAmount = uint128((uint256(maxAmountRaw) % cap) + 1);
        uint64 minWin = vault.MIN_CLAIM_WINDOW_SECONDS();
        uint64 expiry = uint64(block.timestamp + uint256(minWin) + (uint256(expiryDeltaRaw) % 1_800));
        uint64 claimWindow = uint64(uint256(minWin) + (uint256(claimWindowRaw) % 900));

        bytes32 resId = keccak256(abi.encode("inv-res", ++_reservationNonce, a, asset));

        vm.prank(a);
        vault.openReservation(resId, asset, maxAmount, expiry, claimWindow);

        TrackedReservation memory tracked = TrackedReservation({payer: a, reservationId: resId});
        _trackedReservations.push(tracked);
        _openReservations.push(tracked);
    }

    function _findActorWithFreeBalance(address asset, uint256 seed) private view returns (address a, uint256 avail) {
        uint256 len = actors.length;
        uint256 start = seed % len;
        for (uint256 i = 0; i < len; ++i) {
            address candidate = actors[(start + i) % len];
            uint256 bal = vault.freeBalance(candidate, asset);
            if (bal > 0) {
                return (candidate, bal);
            }
        }
        return (address(0), 0);
    }

    function _removeOpenAt(uint256 idx) private {
        uint256 last = _openReservations.length - 1;
        if (idx != last) {
            _openReservations[idx] = _openReservations[last];
        }
        _openReservations.pop();
    }
}

/// @notice Stateful invariant campaign for StaxBillingVault (runs=128, depth=64 -> 8,192+ calls per invariant).
contract StaxBillingVaultInvariantTest is InvariantHarness {
    StaxBillingVault internal vault;
    InvariantMockUSDC internal usdc;
    StaxBillingVaultHandler internal handler;

    address internal owner;
    address internal operator;
    address internal treasury;
    address internal keeper;

    function setUp() public {
        vm.warp(1_765_000_000);
        owner = actor("inv-owner");
        operator = actor("inv-operator");
        treasury = actor("inv-treasury");
        keeper = actor("inv-keeper");

        usdc = new InvariantMockUSDC();
        vault = new StaxBillingVault(owner, operator, address(usdc));
        handler = new StaxBillingVaultHandler(vault, usdc, owner, operator, treasury, keeper);

        bytes4[] memory selectors = new bytes4[](12);
        selectors[0] = StaxBillingVaultHandler.depositEth.selector;
        selectors[1] = StaxBillingVaultHandler.depositUsdc.selector;
        selectors[2] = StaxBillingVaultHandler.openReservationEth.selector;
        selectors[3] = StaxBillingVaultHandler.openReservationUsdc.selector;
        selectors[4] = StaxBillingVaultHandler.settleCumulative.selector;
        selectors[5] = StaxBillingVaultHandler.closeReservationOperator.selector;
        selectors[6] = StaxBillingVaultHandler.reclaimExpiredPermissionless.selector;
        selectors[7] = StaxBillingVaultHandler.withdrawEth.selector;
        selectors[8] = StaxBillingVaultHandler.withdrawUsdc.selector;
        selectors[9] = StaxBillingVaultHandler.claimFeesEth.selector;
        selectors[10] = StaxBillingVaultHandler.claimFeesUsdc.selector;
        selectors[11] = StaxBillingVaultHandler.warpTime.selector;

        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_ethThreeBucketConservation() public view {
        address eth = vault.NATIVE_ETH();
        uint256 actorLen = handler.actorCount();
        uint256 sumFree;
        uint256 sumReserved;
        for (uint256 i = 0; i < actorLen; ++i) {
            address a = handler.actors(i);
            sumFree += vault.freeBalance(a, eth);
            sumReserved += vault.reservedBalance(a, eth);
        }

        uint256 totalFree = vault.totalFreeBalance(eth);
        uint256 totalReserved = vault.totalReservedBalance(eth);
        uint256 fees = vault.claimableFees(eth);
        uint256 actualBalance = address(vault).balance;

        eq(totalFree, sumFree, "ETH totalFreeBalance != sum(actor freeBalance)");
        eq(totalReserved, sumReserved, "ETH totalReservedBalance != sum(actor reservedBalance)");
        eq(actualBalance, totalFree + totalReserved + fees, "ETH 3-bucket conservation violated");
        eq(vault.totalAccountedBalance(eth), actualBalance, "ETH totalAccountedBalance != balance");

        uint256 expectedGhostNet =
            handler.ghostTotalDepositedEth() - handler.ghostTotalWithdrawnEth() - handler.ghostTotalClaimedEth();
        eq(actualBalance, expectedGhostNet, "ETH vault balance != ghost net deposits");
        eq(treasury.balance, handler.ghostTotalClaimedEth(), "ETH treasury balance != ghost claimed");
        eq(handler.ghostSecurityViolations(), 0, "ETH negative security check violated");
    }

    function invariant_usdcThreeBucketConservation() public view {
        address token = address(usdc);
        uint256 actorLen = handler.actorCount();
        uint256 sumFree;
        uint256 sumReserved;
        for (uint256 i = 0; i < actorLen; ++i) {
            address a = handler.actors(i);
            sumFree += vault.freeBalance(a, token);
            sumReserved += vault.reservedBalance(a, token);
        }

        uint256 totalFree = vault.totalFreeBalance(token);
        uint256 totalReserved = vault.totalReservedBalance(token);
        uint256 fees = vault.claimableFees(token);
        uint256 actualBalance = usdc.balanceOf(address(vault));

        eq(totalFree, sumFree, "USDC totalFreeBalance != sum(actor freeBalance)");
        eq(totalReserved, sumReserved, "USDC totalReservedBalance != sum(actor reservedBalance)");
        eq(actualBalance, totalFree + totalReserved + fees, "USDC 3-bucket conservation violated");
        eq(vault.totalAccountedBalance(token), actualBalance, "USDC totalAccountedBalance != balance");

        uint256 expectedGhostNet =
            handler.ghostTotalDepositedUsdc() - handler.ghostTotalWithdrawnUsdc() - handler.ghostTotalClaimedUsdc();
        eq(actualBalance, expectedGhostNet, "USDC vault balance != ghost net deposits");
        eq(usdc.balanceOf(treasury), handler.ghostTotalClaimedUsdc(), "USDC treasury balance != ghost claimed");
        eq(handler.ghostSecurityViolations(), 0, "USDC negative security check violated");
    }

    function invariant_noReservationSettledAboveMax() public view {
        address eth = vault.NATIVE_ETH();
        address token = address(usdc);
        uint256 len = handler.trackedReservationCount();

        uint256 openReservedEth;
        uint256 openReservedUsdc;
        uint256 totalSettledEth;
        uint256 totalSettledUsdc;

        for (uint256 i = 0; i < len; ++i) {
            (address payer, bytes32 resId) = handler.trackedReservationAt(i);
            StaxBillingVault.Reservation memory r = vault.getReservation(payer, resId);
            ok(r.settledAmount <= r.maxAmount, "reservation settledAmount > maxAmount");

            if (r.asset == eth) {
                totalSettledEth += r.settledAmount;
                if (!r.closed) {
                    openReservedEth += (r.maxAmount - r.settledAmount);
                }
            } else if (r.asset == token) {
                totalSettledUsdc += r.settledAmount;
                if (!r.closed) {
                    openReservedUsdc += (r.maxAmount - r.settledAmount);
                }
            }
        }

        eq(openReservedEth, vault.totalReservedBalance(eth), "open ETH reservations != totalReservedBalance");
        eq(openReservedUsdc, vault.totalReservedBalance(token), "open USDC reservations != totalReservedBalance");
        eq(totalSettledEth, vault.claimableFees(eth) + handler.ghostTotalClaimedEth(), "settled ETH != fees + claimed");
        eq(
            totalSettledUsdc,
            vault.claimableFees(token) + handler.ghostTotalClaimedUsdc(),
            "settled USDC != fees + claimed"
        );
    }
}
