// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20, StaxBillingVault} from "../src/StaxBillingVault.sol";
import {Harness} from "./Harness.sol";

/// @notice Standard exact-transfer 6-decimal Base USDC mock.
contract MockUSDC is IERC20 {
    string public constant name = "USD Coin";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;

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

/// @notice Fee-on-transfer ERC-20 mock that skims 1% (at least 1 unit) on `transferFrom`.
contract MockFeeOnTransferToken is IERC20 {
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
        uint256 fee = value / 100;
        if (fee == 0 && value > 0) fee = 1;
        balanceOf[to] += value - fee;
        return true;
    }
}

/// @notice Reentrancy attacker targeting native ETH withdrawals.
contract ReentrantEthAttacker {
    StaxBillingVault internal immutable vault;
    uint256 internal reenterAmount;
    bool public reenteredAndFailed;

    constructor(StaxBillingVault _vault) {
        vault = _vault;
    }

    function depositAndAttack(uint256 amount) external payable {
        vault.depositEth{value: msg.value}();
        reenterAmount = amount;
        vault.withdraw(vault.NATIVE_ETH(), amount);
    }

    receive() external payable {
        if (reenterAmount > 0) {
            uint256 a = reenterAmount;
            reenterAmount = 0;
            try vault.withdraw(vault.NATIVE_ETH(), a) {
                reenteredAndFailed = false;
            } catch {
                reenteredAndFailed = true;
            }
        }
    }
}

/// @notice Malicious ERC-20 that attempts cross-function reentrancy during `transfer`.
contract ReentrantErc20Token is IERC20 {
    StaxBillingVault public vault;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public armed;
    bool public reenteredAndFailed;

    function configure(StaxBillingVault _vault) external {
        vault = _vault;
    }

    function arm(bool enabled) external {
        armed = enabled;
    }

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

        if (armed && msg.sender == address(vault)) {
            armed = false;
            try vault.withdraw(address(this), 1) {
                reenteredAndFailed = false;
            } catch {
                reenteredAndFailed = true;
            }
        }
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

contract StaxBillingVaultTest is Harness {
    StaxBillingVault internal vault;
    MockUSDC internal usdc;
    address internal owner;
    address internal operator;
    address internal alice;
    address internal bob;
    address internal keeper;
    address internal treasury;

    function setUp() public {
        vm.warp(1_700_000_000);
        owner = actor("owner");
        operator = actor("meter-operator");
        alice = actor("alice");
        bob = actor("bob");
        keeper = actor("keeper");
        treasury = actor("treasury");

        usdc = new MockUSDC();
        vault = new StaxBillingVault(owner, operator, address(usdc));
    }

    function _vaultAssetBalance(address asset) internal view returns (uint256) {
        if (asset == vault.NATIVE_ETH()) {
            return address(vault).balance;
        }
        return IERC20(asset).balanceOf(address(vault));
    }

    function _assertThreeBucketConservation(address asset, address a1, address a2) internal view {
        uint256 sumFree = vault.freeBalance(a1, asset) + vault.freeBalance(a2, asset);
        uint256 sumReserved = vault.reservedBalance(a1, asset) + vault.reservedBalance(a2, asset);
        uint256 fees = vault.claimableFees(asset);

        eq(vault.totalFreeBalance(asset), sumFree, "totalFreeBalance == sum(free)");
        eq(vault.totalReservedBalance(asset), sumReserved, "totalReservedBalance == sum(reserved)");
        eq(
            _vaultAssetBalance(asset),
            sumFree + sumReserved + fees,
            "vaultAssetBalance == sum(free) + sum(reserved) + claimableFees"
        );
        eq(vault.totalAccountedBalance(asset), _vaultAssetBalance(asset), "totalAccountedBalance == actual balance");
    }

    function testMultiAssetLifecycleEthAndUsdc() public {
        address eth = vault.NATIVE_ETH();
        address token = address(usdc);

        eq(vault.standingOf(alice), vault.STANDING_NEW(), "initial standing is New (0)");
        ok(vault.supportedAsset(eth), "ETH enabled by default");
        ok(vault.supportedAsset(token), "USDC enabled in constructor");

        // Alice deposits 2 ETH and 500 USDC
        vm.deal(alice, 5 ether);
        vm.prank(alice);
        vault.depositEth{value: 2 ether}();

        usdc.mint(alice, 500_000_000);
        vm.prank(alice);
        usdc.approve(address(vault), 500_000_000);
        vm.prank(alice);
        vault.depositToken(token, 500_000_000);

        eq(vault.standingOf(alice), vault.STANDING_PAID(), "deposit upgrades standing to Paid (1)");
        eq(vault.freeBalance(alice, eth), 2 ether, "alice free ETH");
        eq(vault.freeBalance(alice, token), 500_000_000, "alice free USDC");
        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);

        // Open bounded reservations in both ETH and USDC
        bytes32 ethRes = keccak256("job-eth-1");
        bytes32 usdcRes = keccak256("job-usdc-1");
        uint64 expiry = uint64(block.timestamp + 1 hours);

        vm.prank(alice);
        vault.openReservation(ethRes, eth, 1 ether, expiry, 15 minutes);
        vm.prank(alice);
        vault.openReservation(usdcRes, token, 200_000_000, expiry, 15 minutes);

        eq(vault.freeBalance(alice, eth), 1 ether, "free ETH reduced by reservation");
        eq(vault.reservedBalance(alice, eth), 1 ether, "reserved ETH equals maxAmount");
        eq(vault.freeBalance(alice, token), 300_000_000, "free USDC reduced by reservation");
        eq(vault.reservedBalance(alice, token), 200_000_000, "reserved USDC equals maxAmount");
        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);

        // Monotonic cumulative settlement: 0.25 ETH -> 0.60 ETH, plus idempotent replay at 0.60 ETH
        vm.prank(operator);
        uint128 d1 = vault.settleCumulative(ethRes, 0.25 ether);
        eq(d1, 0.25 ether, "first ETH settlement delta");
        vm.prank(operator);
        uint128 d2 = vault.settleCumulative(ethRes, 0.6 ether);
        eq(d2, 0.35 ether, "second ETH cumulative delta");
        vm.prank(operator);
        uint128 dReplay = vault.settleCumulative(ethRes, 0.6 ether);
        eq(dReplay, 0, "equal cumulative replay is idempotent zero-delta no-op");

        // Monotonic cumulative settlement in USDC: 75 USDC -> equal replay
        vm.prank(operator);
        uint128 u1 = vault.settleCumulative(usdcRes, 75_000_000);
        eq(u1, 75_000_000, "USDC settlement delta");
        vm.prank(operator);
        uint128 uReplay = vault.settleCumulative(usdcRes, 75_000_000);
        eq(uReplay, 0, "USDC equal replay returns 0");

        eq(vault.reservedBalance(alice, eth), 0.4 ether, "remaining ETH reserve");
        eq(vault.claimableFees(eth), 0.6 ether, "claimable ETH fees");
        eq(vault.reservedBalance(alice, token), 125_000_000, "remaining USDC reserve");
        eq(vault.claimableFees(token), 75_000_000, "claimable USDC fees");
        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);

        // Operator closes both reservations early -> unused remainder returns to freeBalance
        vm.prank(operator);
        uint128 refundedEth = vault.closeReservation(ethRes);
        eq(refundedEth, 0.4 ether, "unused ETH refunded to freeBalance");

        vm.prank(operator);
        uint128 refundedUsdc = vault.closeReservation(usdcRes);
        eq(refundedUsdc, 125_000_000, "unused USDC refunded to freeBalance");

        eq(vault.freeBalance(alice, eth), 1.4 ether, "alice free ETH after close");
        eq(vault.reservedBalance(alice, eth), 0, "alice reserved ETH zero after close");
        eq(vault.freeBalance(alice, token), 425_000_000, "alice free USDC after close");
        eq(vault.reservedBalance(alice, token), 0, "alice reserved USDC zero after close");
        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);

        // Alice withdraws all free ETH and USDC
        vm.prank(alice);
        vault.withdraw(eth, 1.4 ether);
        vm.prank(alice);
        vault.withdraw(token, 425_000_000);

        eq(alice.balance, 4.4 ether, "alice ETH balance restored minus settled fees");
        eq(usdc.balanceOf(alice), 425_000_000, "alice USDC balance restored minus settled fees");
        eq(vault.standingOf(alice), vault.STANDING_PAID(), "historical paid account remains Paid");

        // Enterprise standing override
        vm.prank(owner);
        vault.setEnterprise(bob, true);
        eq(vault.standingOf(bob), vault.STANDING_ENTERPRISE(), "enterprise standing is 2");

        // Owner claims segregated fees into treasury
        vm.prank(owner);
        uint256 ethFees = vault.claimFees(eth, treasury);
        eq(ethFees, 0.6 ether, "claimed ETH fees");
        eq(treasury.balance, 0.6 ether, "treasury ETH balance");

        vm.prank(owner);
        uint256 usdcFees = vault.claimFees(token, treasury);
        eq(usdcFees, 75_000_000, "claimed USDC fees");
        eq(usdc.balanceOf(treasury), 75_000_000, "treasury USDC balance");

        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);
    }

    function testFeeOnTransferTokenRejected() public {
        MockFeeOnTransferToken fot = new MockFeeOnTransferToken();
        vm.prank(owner);
        vault.setSupportedAsset(address(fot), true);

        fot.mint(alice, 1_000_000);
        vm.prank(alice);
        fot.approve(address(vault), 1_000_000);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.FeeOnTransferUnsupported.selector, address(fot), 1_000_000, 990_000
            )
        );
        vault.depositToken(address(fot), 1_000_000);

        eq(vault.freeBalance(alice, address(fot)), 0, "no credit after rejected fee-on-transfer");
        eq(fot.balanceOf(address(vault)), 0, "reverted transfer left zero vault balance");
    }

    function testUnsupportedAssetAndDelistSafety() public {
        MockUSDC unapproved = new MockUSDC();
        unapproved.mint(alice, 100_000);
        vm.prank(alice);
        unapproved.approve(address(vault), 100_000);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.UnsupportedAsset.selector, address(unapproved)));
        vault.depositToken(address(unapproved), 100_000);

        // Deposit USDC, open reservation, settle partially, then delist USDC
        usdc.mint(alice, 100_000);
        vm.prank(alice);
        usdc.approve(address(vault), 100_000);
        vm.prank(alice);
        vault.depositToken(address(usdc), 100_000);

        bytes32 resId = keccak256("delist-safety");
        uint64 expiry = uint64(block.timestamp + 60);
        vm.prank(alice);
        vault.openReservation(resId, address(usdc), 60_000, expiry, 30);

        vm.prank(operator);
        vault.settleCumulative(resId, 20_000);

        // Owner delists USDC: new deposits and reservations revert, but existing withdrawals/reclaims/claims succeed
        vm.prank(owner);
        vault.setSupportedAsset(address(usdc), false);

        usdc.mint(bob, 10_000);
        vm.prank(bob);
        usdc.approve(address(vault), 10_000);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.UnsupportedAsset.selector, address(usdc)));
        vault.depositToken(address(usdc), 10_000);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.UnsupportedAsset.selector, address(usdc)));
        vault.openReservation(keccak256("blocked-after-delist"), address(usdc), 10_000, expiry, 30);

        // Post-expiry reclaim, withdrawal, and fee claim all still succeed cleanly
        vm.warp(expiry + 31);
        vm.prank(alice);
        uint128 refunded = vault.reclaimExpired(resId);
        eq(refunded, 40_000, "reclaim still works after delist");

        vm.prank(alice);
        vault.withdraw(address(usdc), 80_000);
        eq(usdc.balanceOf(alice), 80_000, "customer recovered 100% of unspent USDC");

        vm.prank(owner);
        vault.claimFees(address(usdc), treasury);
        eq(usdc.balanceOf(treasury), 20_000, "treasury claimed settled fees after delist");
        _assertThreeBucketConservation(address(usdc), alice, bob);
    }

    function testWithdrawalStrictlyBoundedByFreeBalance() public {
        usdc.mint(alice, 100_000_000);
        vm.prank(alice);
        usdc.approve(address(vault), 100_000_000);
        vm.prank(alice);
        vault.depositToken(address(usdc), 100_000_000);

        vm.prank(alice);
        vault.openReservation(keccak256("locked-job"), address(usdc), 70_000_000, uint64(block.timestamp + 600), 60);

        // Cannot withdraw even 1 unit from active reservation
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.InsufficientFreeBalance.selector, alice, address(usdc), 30_000_001, 30_000_000
            )
        );
        vault.withdraw(address(usdc), 30_000_001);

        // Exact free balance withdrawal succeeds; reservedBalance untouched
        vm.prank(alice);
        vault.withdraw(address(usdc), 30_000_000);
        eq(vault.freeBalance(alice, address(usdc)), 0, "free balance drained cleanly");
        eq(vault.reservedBalance(alice, address(usdc)), 70_000_000, "reserved balance protected");
        _assertThreeBucketConservation(address(usdc), alice, bob);
    }

    function testPermissionlessPostExpiryReclaim() public {
        address eth = vault.NATIVE_ETH();
        vm.deal(alice, 3 ether);
        vm.prank(alice);
        vault.depositEth{value: 3 ether}();

        bytes32 resId = keccak256("abandoned-job");
        uint64 expiry = uint64(block.timestamp + 300);
        uint64 claimWindow = 120;
        uint64 claimWindowEnd = expiry + claimWindow;

        vm.prank(alice);
        vault.openReservation(resId, eth, 2 ether, expiry, claimWindow);

        // Operator settles 0.5 ETH then disappears forever
        vm.prank(operator);
        vault.settleCumulative(resId, 0.5 ether);

        // Before and at claimWindowEnd, non-operator cannot close or reclaim
        vm.warp(claimWindowEnd);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.closeReservation(resId);

        vm.prank(keeper);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.reclaimExpired(resId);

        // Strictly after claimWindowEnd: operator can no longer settle, and anyone can permissionlessly reclaim
        vm.warp(claimWindowEnd + 1);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowClosed.selector, resId, claimWindowEnd, claimWindowEnd + 1
            )
        );
        vault.settleCumulative(resId, 1 ether);

        // Permissionless reclaim by an unrelated keeper returns exact 1.5 ETH to Alice's freeBalance
        vm.prank(keeper);
        uint128 refunded = vault.closeReservation(resId);
        eq(refunded, 1.5 ether, "exact unused maxAmount - settledAmount refunded");
        eq(vault.freeBalance(alice, eth), 2.5 ether, "alice freeBalance restored");
        eq(vault.reservedBalance(alice, eth), 0, "alice reservedBalance cleared");
        eq(vault.claimableFees(eth), 0.5 ether, "settled fees preserved");
        ok(vault.getReservation(resId).closed, "reservation marked closed");

        // Alice withdraws all 2.5 ETH cleanly
        vm.prank(alice);
        vault.withdraw(eth, 2.5 ether);
        eq(alice.balance, 2.5 ether, "alice recovered all unused ETH");
        _assertThreeBucketConservation(eth, alice, bob);
    }

    function testMonotonicSettlementCapAndAccessControl() public {
        address eth = vault.NATIVE_ETH();
        vm.deal(alice, 2 ether);
        vm.prank(alice);
        vault.depositEth{value: 2 ether}();

        bytes32 resId = keccak256("cap-check");
        uint64 expiry = uint64(block.timestamp + 300);

        // Invalid expiry reverts
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.InvalidExpiry.selector, uint64(block.timestamp), block.timestamp)
        );
        vault.openReservation(resId, eth, 1 ether, uint64(block.timestamp), 60);

        vm.prank(alice);
        vault.openReservation(resId, eth, 1 ether, expiry, 60);

        // Duplicate reservationId reverts
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyExists.selector, resId));
        vault.openReservation(resId, eth, 0.5 ether, expiry, 60);

        // Non-operator cannot settle
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.settleCumulative(resId, 0.2 ether);

        // Exceeding maxAmount reverts
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.ExceedsReservationMax.selector, resId, 1.01 ether, 1 ether)
        );
        vault.settleCumulative(resId, 1.01 ether);

        // Valid monotonic step
        vm.prank(operator);
        eq(vault.settleCumulative(resId, 0.4 ether), 0.4 ether, "initial cumulative settlement");

        // Decreasing cumulative amount reverts with NonMonotonicSettlement
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.NonMonotonicSettlement.selector, resId, 0.39 ether, 0.4 ether)
        );
        vault.settleCumulative(resId, 0.39 ether);

        // Non-owner cannot claim fees or change admin state
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.claimFees(eth, bob);

        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setSupportedAsset(address(usdc), false);

        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setMeterOperator(bob);

        // Close reservation; further settlement or close reverts
        vm.prank(operator);
        vault.closeReservation(resId);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyClosed.selector, resId));
        vault.settleCumulative(resId, 0.5 ether);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyClosed.selector, resId));
        vault.closeReservation(resId);
    }

    function testMultipleConcurrentReservationsAndDirectReceive() public {
        address eth = vault.NATIVE_ETH();
        address token = address(usdc);

        // Direct ETH send triggers receive()
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool okSend,) = address(vault).call{value: 1 ether}("");
        ok(okSend, "receive() accepts native ETH deposit");
        eq(vault.freeBalance(alice, eth), 1 ether, "receive() credits freeBalance");
        _assertThreeBucketConservation(eth, alice, bob);

        // Deposit USDC on behalf of Alice via depositTokenFor
        usdc.mint(bob, 300_000_000);
        vm.prank(bob);
        usdc.approve(address(vault), 300_000_000);
        vm.prank(bob);
        vault.depositTokenFor(alice, token, 300_000_000);

        bytes32 r1 = keccak256("concurrent-1");
        bytes32 r2 = keccak256("concurrent-2");
        uint64 exp1 = uint64(block.timestamp + 100);
        uint64 exp2 = uint64(block.timestamp + 200);

        vm.prank(alice);
        vault.openReservation(r1, token, 120_000_000, exp1, 50);
        vm.prank(alice);
        vault.openReservation(r2, token, 150_000_000, exp2, 50);

        eq(vault.freeBalance(alice, token), 30_000_000, "remaining free USDC after 2 reservations");
        eq(vault.reservedBalance(alice, token), 270_000_000, "sum of both concurrent reserves");

        vm.prank(operator);
        vault.settleCumulative(r1, 45_000_000);
        vm.prank(operator);
        vault.settleCumulative(r2, 55_000_000);

        // Close r1 early via operator, leave r2 to expire and reclaim permissionlessly
        vm.prank(operator);
        eq(vault.closeReservation(r1), 75_000_000, "r1 unused refunded");
        eq(vault.freeBalance(alice, token), 105_000_000, "free USDC after r1 close");
        eq(vault.reservedBalance(alice, token), 95_000_000, "only r2 remaining reserved");
        _assertThreeBucketConservation(token, alice, bob);

        vm.warp(exp2 + 51);
        vm.prank(keeper);
        eq(vault.reclaimExpired(r2), 95_000_000, "r2 permissionlessly reclaimed");
        eq(vault.freeBalance(alice, token), 200_000_000, "free USDC after both closed");
        eq(vault.reservedBalance(alice, token), 0, "reserved USDC zero");
        eq(vault.claimableFees(token), 100_000_000, "cumulative fees across both jobs");

        // Partial fee claim via claimFeesAmount then full remainder via claimFees
        vm.prank(owner);
        vault.claimFeesAmount(token, treasury, 40_000_000);
        eq(vault.claimableFees(token), 60_000_000, "remaining fees after partial claim");
        vm.prank(owner);
        eq(vault.claimFees(token, treasury), 60_000_000, "final fee claim");
        eq(usdc.balanceOf(treasury), 100_000_000, "treasury received exact total fees");
        _assertThreeBucketConservation(token, alice, bob);
    }

    function testReentrancyBlockedEthAndErc20() public {
        // 1. ETH reentrancy blocked
        ReentrantEthAttacker ethAttacker = new ReentrantEthAttacker(vault);
        vm.deal(address(ethAttacker), 2 ether);
        ethAttacker.depositAndAttack{value: 2 ether}(1 ether);

        ok(ethAttacker.reenteredAndFailed(), "ETH reentrant withdraw must fail");
        eq(vault.freeBalance(address(ethAttacker), vault.NATIVE_ETH()), 1 ether, "only one ETH withdraw succeeded");
        eq(vault.totalFreeBalance(vault.NATIVE_ETH()), 1 ether, "ETH accounting preserved");

        // 2. ERC-20 callback reentrancy blocked
        ReentrantErc20Token malToken = new ReentrantErc20Token();
        malToken.configure(vault);
        vm.prank(owner);
        vault.setSupportedAsset(address(malToken), true);

        malToken.mint(alice, 1000);
        vm.prank(alice);
        malToken.approve(address(vault), 1000);
        vm.prank(alice);
        vault.depositToken(address(malToken), 1000);

        malToken.arm(true);
        vm.prank(alice);
        vault.withdraw(address(malToken), 400);

        ok(malToken.reenteredAndFailed(), "ERC-20 reentrant withdraw must fail");
        eq(vault.freeBalance(alice, address(malToken)), 600, "only one ERC-20 withdraw succeeded");
        eq(vault.totalFreeBalance(address(malToken)), 600, "ERC-20 accounting preserved");
    }

    function testFuzz_ThreeBucketConservationEthAndUsdc(
        uint64 aliceDepRaw,
        uint64 bobDepRaw,
        uint64 aliceMaxRaw,
        uint64 settle1Raw,
        uint64 settle2Raw,
        uint64 aliceWithdrawRaw,
        uint32 claimWindowRaw,
        bool useUsdc,
        bool operatorClosesEarly
    ) public {
        uint256 aliceDep = uint256(aliceDepRaw) + 1;
        uint256 bobDep = uint256(bobDepRaw) + 1;
        uint128 aliceMax = uint128((uint256(aliceMaxRaw) % aliceDep) + 1);
        uint128 s1 = uint128(uint256(settle1Raw) % (uint256(aliceMax) + 1));
        uint128 s2 = s1 + uint128(uint256(settle2Raw) % (uint256(aliceMax - s1) + 1));
        uint64 expiry = uint64(block.timestamp + 3600);
        uint64 claimWindow = uint64(claimWindowRaw);
        address asset = useUsdc ? address(usdc) : vault.NATIVE_ETH();

        // Fund and deposit for both Alice and Bob
        if (useUsdc) {
            usdc.mint(alice, aliceDep);
            vm.prank(alice);
            usdc.approve(address(vault), aliceDep);
            vm.prank(alice);
            vault.depositToken(asset, aliceDep);

            usdc.mint(bob, bobDep);
            vm.prank(bob);
            usdc.approve(address(vault), bobDep);
            vm.prank(bob);
            vault.depositToken(asset, bobDep);
        } else {
            vm.deal(alice, aliceDep);
            vm.prank(alice);
            vault.depositEth{value: aliceDep}();

            vm.deal(bob, bobDep);
            vm.prank(bob);
            vault.depositEth{value: bobDep}();
        }
        _assertThreeBucketConservation(asset, alice, bob);

        // Alice opens bounded reservation
        bytes32 resId = keccak256(abi.encode("fuzz-res", useUsdc, aliceDep, aliceMax));
        vm.prank(alice);
        vault.openReservation(resId, asset, aliceMax, expiry, claimWindow);
        _assertThreeBucketConservation(asset, alice, bob);

        // Withdrawal exceeding remaining freeBalance MUST revert (cannot steal active reservation)
        uint256 freeAfterReserve = aliceDep - aliceMax;
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.InsufficientFreeBalance.selector,
                alice,
                asset,
                freeAfterReserve + 1,
                freeAfterReserve
            )
        );
        vault.withdraw(asset, freeAfterReserve + 1);

        // Monotonic cumulative settlements + equal replay + cap enforcement
        vm.prank(operator);
        uint128 d1 = vault.settleCumulative(resId, s1);
        eq(d1, s1, "first cumulative delta equals s1");

        // Equal replay is zero-delta idempotent no-op
        vm.prank(operator);
        eq(vault.settleCumulative(resId, s1), 0, "equal replay returns 0");

        // Cap enforcement: maxAmount + 1 always reverts
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ExceedsReservationMax.selector, resId, uint128(aliceMax + 1), aliceMax
            )
        );
        vault.settleCumulative(resId, uint128(aliceMax + 1));

        // Second monotonic step
        vm.prank(operator);
        uint128 d2 = vault.settleCumulative(resId, s2);
        eq(d2, s2 - s1, "second cumulative delta equals s2 - s1");
        eq(vault.claimableFees(asset), s2, "claimableFees tracks cumulative s2");
        _assertThreeBucketConservation(asset, alice, bob);

        // Optional withdrawal from Alice's freeBalance while reservation is open
        if (freeAfterReserve > 0) {
            uint256 w = (uint256(aliceWithdrawRaw) % freeAfterReserve) + 1;
            vm.prank(alice);
            vault.withdraw(asset, w);
            eq(vault.freeBalance(alice, asset), freeAfterReserve - w, "freeBalance decremented exactly");
            eq(vault.reservedBalance(alice, asset), aliceMax - s2, "reservedBalance untouched by withdraw");
            _assertThreeBucketConservation(asset, alice, bob);
        }

        // Close reservation: either operator early or permissionless post-expiry reclaim by keeper
        uint128 expectedRefund = aliceMax - s2;
        if (operatorClosesEarly) {
            vm.prank(operator);
            eq(vault.closeReservation(resId), expectedRefund, "operator early close refund");
        } else {
            vm.warp(uint256(expiry) + uint256(claimWindow) + 1);
            vm.prank(keeper);
            eq(vault.reclaimExpired(resId), expectedRefund, "permissionless post-expiry reclaim refund");
        }

        eq(vault.reservedBalance(alice, asset), 0, "reserved balance zero after close");
        eq(vault.freeBalance(bob, asset), bobDep, "bob balance completely isolated");
        _assertThreeBucketConservation(asset, alice, bob);

        // Claim fees if non-zero
        if (s2 > 0) {
            vm.prank(owner);
            uint256 claimed = vault.claimFees(asset, treasury);
            eq(claimed, s2, "claimed fees equals s2");
            eq(vault.claimableFees(asset), 0, "claimableFees zero after claim");
        }
        _assertThreeBucketConservation(asset, alice, bob);
    }

    function testFuzz_PermissionlessReclaimAfterExpiry(
        uint64 maxRaw,
        uint64 settledRaw,
        uint32 expiryDeltaRaw,
        uint32 claimWindowRaw,
        uint32 extraDelayRaw,
        bool useUsdc
    ) public {
        uint128 maxAmount = uint128(uint256(maxRaw) + 1);
        uint128 settled = uint128(uint256(settledRaw) % (uint256(maxAmount) + 1));
        uint64 expiry = uint64(block.timestamp + uint256(expiryDeltaRaw) + 1);
        uint64 claimWindow = uint64(claimWindowRaw);
        uint64 claimWindowEnd = expiry + claimWindow;
        address asset = useUsdc ? address(usdc) : vault.NATIVE_ETH();

        if (useUsdc) {
            usdc.mint(alice, maxAmount);
            vm.prank(alice);
            usdc.approve(address(vault), maxAmount);
            vm.prank(alice);
            vault.depositToken(asset, maxAmount);
        } else {
            vm.deal(alice, maxAmount);
            vm.prank(alice);
            vault.depositEth{value: maxAmount}();
        }

        bytes32 resId = keccak256(abi.encode("reclaim-fuzz", maxAmount, settled, useUsdc));
        vm.prank(alice);
        vault.openReservation(resId, asset, maxAmount, expiry, claimWindow);

        if (settled > 0) {
            vm.prank(operator);
            eq(vault.settleCumulative(resId, settled), settled, "partial settlement");
        }

        // At exact claimWindowEnd, non-operator reclaim must still revert
        vm.warp(claimWindowEnd);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.closeReservation(resId);

        // Strictly after claimWindowEnd, operator settlement is blocked and anyone can reclaim unused reserve
        uint256 reclaimTime = uint256(claimWindowEnd) + 1 + uint256(extraDelayRaw);
        vm.warp(reclaimTime);

        if (settled < maxAmount) {
            vm.prank(operator);
            vm.expectRevert(
                abi.encodeWithSelector(StaxBillingVault.ClaimWindowClosed.selector, resId, claimWindowEnd, reclaimTime)
            );
            vault.settleCumulative(resId, maxAmount);
        }

        vm.prank(keeper);
        uint128 refunded = vault.closeReservation(resId);
        eq(refunded, maxAmount - settled, "exact unused remainder returned to freeBalance");
        eq(vault.freeBalance(alice, asset), maxAmount - settled, "alice freeBalance equals unused remainder");
        eq(vault.reservedBalance(alice, asset), 0, "alice reservedBalance is zero");
        eq(vault.claimableFees(asset), settled, "settled fees intact");
        _assertThreeBucketConservation(asset, alice, bob);
    }
}
