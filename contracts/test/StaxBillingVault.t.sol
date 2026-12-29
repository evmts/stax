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

/// @notice Malicious ERC-20 mock that transfers exact amount on `transferFrom`,
///         but debits an extra sender-side fee from `msg.sender` (the vault) on `transfer`,
///         crediting exact `value` to `to` (draining other depositors if unchecked).
contract MockOutgoingSenderFeeToken is IERC20 {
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
        uint256 fee = value / 100;
        if (fee == 0 && value > 0) fee = 1;
        uint256 totalDebit = value + fee;
        uint256 bal = balanceOf[msg.sender];
        require(bal >= totalDebit, "insufficient balance for sender fee");
        balanceOf[msg.sender] = bal - totalDebit;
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

/// @notice Malicious ERC-20 mock that transfers exact amount on `transferFrom`,
///         but skims a recipient-side fee on `transfer` (vault debited `value`,
///         recipient receives `value - fee`).
contract MockOutgoingRecipientFeeToken is IERC20 {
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
        uint256 fee = value / 100;
        if (fee == 0 && value > 0) fee = 1;
        balanceOf[msg.sender] = bal - value;
        balanceOf[to] += value - fee;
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
            } catch (bytes memory reason) {
                reenteredAndFailed = bytes4(reason) == StaxBillingVault.ReentrancyGuard.selector;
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

    function testDepositEthForCreditsOnlyTheNamedAccountAndRejectsZeroAddress() public {
        address eth = vault.NATIVE_ETH();
        vm.deal(alice, 3 ether);

        // Alice funds Bob. Only Bob's free bucket moves, and Bob gains paid standing.
        vm.prank(alice);
        vault.depositEthFor{value: 1 ether}(bob);
        eq(vault.freeBalance(bob, eth), 1 ether, "beneficiary credited");
        eq(vault.freeBalance(alice, eth), 0, "payer not credited");
        eq(vault.totalDeposited(bob, eth), 1 ether, "totalDeposited tracks the beneficiary");
        eq(vault.standingOf(bob), vault.STANDING_PAID(), "beneficiary becomes Paid");
        eq(vault.standingOf(alice), vault.STANDING_NEW(), "payer standing unchanged");
        _assertThreeBucketConservation(eth, alice, bob);

        // The beneficiary, not the payer, can withdraw it.
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.InsufficientFreeBalance.selector, alice, eth, 1 ether, 0)
        );
        vault.withdraw(eth, 1 ether);
        vm.prank(bob);
        vault.withdraw(eth, 1 ether);
        eq(bob.balance, 1 ether, "beneficiary withdrew the deposit");
        _assertThreeBucketConservation(eth, alice, bob);

        // address(0) can never withdraw, so crediting it would burn the deposit.
        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.ZeroAddress.selector);
        vault.depositEthFor{value: 1 ether}(address(0));

        // A zero-value deposit is refused as well.
        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.ZeroAmount.selector);
        vault.depositEthFor{value: 0}(bob);
        eq(alice.balance, 2 ether, "refused deposits moved no ETH");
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
        uint128 d1 = vault.settleCumulative(alice, ethRes, 0.25 ether);
        eq(d1, 0.25 ether, "first ETH settlement delta");
        vm.prank(operator);
        uint128 d2 = vault.settleCumulative(alice, ethRes, 0.6 ether);
        eq(d2, 0.35 ether, "second ETH cumulative delta");
        vm.prank(operator);
        uint128 dReplay = vault.settleCumulative(alice, ethRes, 0.6 ether);
        eq(dReplay, 0, "equal cumulative replay is idempotent zero-delta no-op");

        // Monotonic cumulative settlement in USDC: 75 USDC -> equal replay
        vm.prank(operator);
        uint128 u1 = vault.settleCumulative(alice, usdcRes, 75_000_000);
        eq(u1, 75_000_000, "USDC settlement delta");
        vm.prank(operator);
        uint128 uReplay = vault.settleCumulative(alice, usdcRes, 75_000_000);
        eq(uReplay, 0, "USDC equal replay returns 0");

        eq(vault.reservedBalance(alice, eth), 0.4 ether, "remaining ETH reserve");
        eq(vault.claimableFees(eth), 0.6 ether, "claimable ETH fees");
        eq(vault.reservedBalance(alice, token), 125_000_000, "remaining USDC reserve");
        eq(vault.claimableFees(token), 75_000_000, "claimable USDC fees");
        _assertThreeBucketConservation(eth, alice, bob);
        _assertThreeBucketConservation(token, alice, bob);

        // Operator closes both reservations early -> unused remainder returns to freeBalance
        vm.prank(operator);
        uint128 refundedEth = vault.closeReservation(alice, ethRes);
        eq(refundedEth, 0.4 ether, "unused ETH refunded to freeBalance");

        vm.prank(operator);
        uint128 refundedUsdc = vault.closeReservation(alice, usdcRes);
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

    function testOutgoingSenderFeeTokenRevertsWithdrawAndClaimPreservingSolvency() public {
        MockOutgoingSenderFeeToken senderFee = new MockOutgoingSenderFeeToken();
        vm.prank(owner);
        vault.setSupportedAsset(address(senderFee), true);

        // Both Alice and Bob deposit so vault has surplus balance to cover the malicious sender-side fee
        senderFee.mint(alice, 100_000);
        vm.prank(alice);
        senderFee.approve(address(vault), 100_000);
        vm.prank(alice);
        vault.depositToken(address(senderFee), 100_000);

        senderFee.mint(bob, 100_000);
        vm.prank(bob);
        senderFee.approve(address(vault), 100_000);
        vm.prank(bob);
        vault.depositToken(address(senderFee), 100_000);

        // Settle fees from Alice's reservation so claimableFees is non-zero
        bytes32 resId = keccak256("sender-fee-job");
        uint64 expiry = uint64(block.timestamp + 600);
        vm.prank(alice);
        vault.openReservation(resId, address(senderFee), 40_000, expiry, 300);
        vm.prank(operator);
        vault.settleCumulative(alice, resId, 20_000);
        _assertThreeBucketConservation(address(senderFee), alice, bob);

        // Outgoing withdraw MUST revert with FeeOnTransferNotSupported() (vaultBefore - vaultAfter == 10_100 != 10_000)
        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.withdraw(address(senderFee), 10_000);

        // Outgoing claimFees and claimFeesAmount MUST revert with FeeOnTransferNotSupported()
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.claimFees(address(senderFee), treasury);

        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.claimFeesAmount(address(senderFee), treasury, 10_000);

        // Vault solvency and all balances remain completely intact
        eq(senderFee.balanceOf(address(vault)), 200_000, "vault balance untouched after reverted sender-fee transfers");
        eq(vault.freeBalance(alice, address(senderFee)), 60_000, "alice freeBalance preserved");
        eq(vault.freeBalance(bob, address(senderFee)), 100_000, "bob freeBalance preserved");
        eq(vault.claimableFees(address(senderFee)), 20_000, "claimableFees preserved");
        _assertThreeBucketConservation(address(senderFee), alice, bob);
    }

    function testOutgoingRecipientFeeTokenRevertsWithdrawAndClaimPreservingSolvency() public {
        MockOutgoingRecipientFeeToken recipientFee = new MockOutgoingRecipientFeeToken();
        vm.prank(owner);
        vault.setSupportedAsset(address(recipientFee), true);

        recipientFee.mint(alice, 100_000);
        vm.prank(alice);
        recipientFee.approve(address(vault), 100_000);
        vm.prank(alice);
        vault.depositToken(address(recipientFee), 100_000);

        bytes32 resId = keccak256("recipient-fee-job");
        uint64 expiry = uint64(block.timestamp + 600);
        vm.prank(alice);
        vault.openReservation(resId, address(recipientFee), 40_000, expiry, 300);
        vm.prank(operator);
        vault.settleCumulative(alice, resId, 20_000);
        _assertThreeBucketConservation(address(recipientFee), alice, bob);

        // Outgoing withdraw MUST revert with FeeOnTransferNotSupported() (recipientAfter - recipientBefore == 9_900 != 10_000)
        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.withdraw(address(recipientFee), 10_000);

        // Outgoing claimFees and claimFeesAmount MUST revert with FeeOnTransferNotSupported()
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.claimFees(address(recipientFee), treasury);

        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.FeeOnTransferNotSupported.selector);
        vault.claimFeesAmount(address(recipientFee), treasury, 10_000);

        // Vault solvency and all balances remain completely intact
        eq(recipientFee.balanceOf(address(vault)), 100_000, "vault balance untouched after reverted recipient-fee transfers");
        eq(recipientFee.balanceOf(alice), 0, "alice received nothing on revert");
        eq(recipientFee.balanceOf(treasury), 0, "treasury received nothing on revert");
        eq(vault.freeBalance(alice, address(recipientFee)), 60_000, "alice freeBalance preserved");
        eq(vault.claimableFees(address(recipientFee)), 20_000, "claimableFees preserved");
        _assertThreeBucketConservation(address(recipientFee), alice, bob);
    }

    function testRejectsSelfRecipientAndCodelessToken() public {
        address token = address(usdc);

        // Deposit USDC for address(vault) and alice, plus settle fees
        usdc.mint(alice, 200_000);
        vm.prank(alice);
        usdc.approve(address(vault), 200_000);
        vm.prank(alice);
        vault.depositTokenFor(address(vault), token, 50_000);
        vm.prank(alice);
        vault.depositToken(token, 150_000);

        bytes32 resId = keccak256("self-check");
        vm.prank(alice);
        vault.openReservation(resId, token, 50_000, uint64(block.timestamp + 600), 300);
        vm.prank(operator);
        vault.settleCumulative(alice, resId, 25_000);

        // withdraw with msg.sender == address(vault) reverts InvalidRecipient()
        vm.prank(address(vault));
        vm.expectRevert(StaxBillingVault.InvalidRecipient.selector);
        vault.withdraw(token, 10_000);

        // claimFees / claimFeesAmount to address(vault) reverts InvalidRecipient()
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.InvalidRecipient.selector);
        vault.claimFees(token, address(vault));

        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.InvalidRecipient.selector);
        vault.claimFeesAmount(token, address(vault), 10_000);

        // If token contract loses bytecode (selfdestruct / codeless), deposit, withdraw, and claim revert InvalidToken()
        vm.etch(token, "");

        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.InvalidToken.selector);
        vault.withdraw(token, 10_000);

        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.InvalidToken.selector);
        vault.claimFees(token, treasury);

        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.InvalidToken.selector);
        vault.depositToken(token, 10_000);
    }

    function testPayerNamespacedReservationFrontRunIsolation() public {
        address token = address(usdc);
        bytes32 sharedResId = keccak256("same-reservation-id");

        // Fund both Alice and Bob
        usdc.mint(alice, 500_000);
        vm.prank(alice);
        usdc.approve(address(vault), 500_000);
        vm.prank(alice);
        vault.depositToken(token, 500_000);

        usdc.mint(bob, 500_000);
        vm.prank(bob);
        usdc.approve(address(vault), 500_000);
        vm.prank(bob);
        vault.depositToken(token, 500_000);

        // Storage keys are distinct per payer
        bytes32 aliceKey = vault.computeReservationKey(alice, sharedResId);
        bytes32 bobKey = vault.computeReservationKey(bob, sharedResId);
        ok(aliceKey != bobKey, "payer-namespaced reservation keys must differ");

        uint64 expiry = uint64(block.timestamp + 600);

        // Bob attempts to front-run Alice's exact reservationId — both succeed with zero conflict!
        vm.prank(bob);
        vault.openReservation(sharedResId, token, 100_000, expiry, 300);

        vm.prank(alice);
        vault.openReservation(sharedResId, token, 300_000, expiry, 600);

        StaxBillingVault.Reservation memory bobRes = vault.getReservation(bob, sharedResId);
        StaxBillingVault.Reservation memory aliceRes = vault.getReservation(alice, sharedResId);
        eqAddr(bobRes.account, bob, "bob reservation account");
        eq(bobRes.maxAmount, 100_000, "bob reservation maxAmount");
        eqAddr(aliceRes.account, alice, "alice reservation account");
        eq(aliceRes.maxAmount, 300_000, "alice reservation maxAmount");

        // Operator settles Alice and Bob independently using the same reservationId
        vm.prank(operator);
        eq(vault.settleCumulative(alice, sharedResId, 120_000), 120_000, "alice settlement");
        vm.prank(operator);
        eq(vault.settleCumulative(bob, sharedResId, 30_000), 30_000, "bob settlement");

        // Closing Bob's reservation leaves Alice's reservation open and untouched
        vm.prank(operator);
        eq(vault.closeReservation(bob, sharedResId), 70_000, "bob refund");
        ok(vault.getReservation(bob, sharedResId).closed, "bob reservation closed");
        ok(!vault.getReservation(alice, sharedResId).closed, "alice reservation still open");

        // Alice's reservation can still settle further and close cleanly
        vm.prank(operator);
        eq(vault.settleCumulative(alice, sharedResId, 200_000), 80_000, "alice second settlement");
        vm.prank(operator);
        eq(vault.closeReservation(alice, sharedResId), 100_000, "alice refund");

        eq(vault.freeBalance(alice, token), 300_000, "alice final free balance");
        eq(vault.freeBalance(bob, token), 470_000, "bob final free balance");
        eq(vault.claimableFees(token), 230_000, "combined fees");
        _assertThreeBucketConservation(token, alice, bob);
    }

    function testOpenReservationRejectsZeroReservationId() public {
        address eth = vault.NATIVE_ETH();
        uint64 minWindow = vault.MIN_CLAIM_WINDOW_SECONDS();
        uint64 expiry = uint64(block.timestamp + minWindow + 600);

        vm.deal(alice, 5 ether);
        vm.prank(alice);
        vault.depositEth{value: 5 ether}();

        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.ZeroReservationId.selector);
        vault.openReservation(bytes32(0), eth, 1 ether, expiry, minWindow);
        _assertThreeBucketConservation(eth, alice, bob);

        // The same call with any other id opens the reservation, so the id alone caused the revert.
        vm.prank(alice);
        vault.openReservation(bytes32(uint256(1)), eth, 1 ether, expiry, minWindow);
        _assertThreeBucketConservation(eth, alice, bob);
    }

    function testMinimumClaimWindowEnforced() public {
        address eth = vault.NATIVE_ETH();
        uint64 minWindow = vault.MIN_CLAIM_WINDOW_SECONDS();
        eq(minWindow, 300, "MIN_CLAIM_WINDOW_SECONDS must be 300");

        vm.deal(alice, 5 ether);
        vm.prank(alice);
        vault.depositEth{value: 5 ether}();

        bytes32 resId = keccak256("min-window-check");
        uint64 validExpiry = uint64(block.timestamp + minWindow);

        // claimWindowSeconds < 300 reverts (0, 1, 299)
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ClaimWindowTooShort.selector, uint64(0), minWindow));
        vault.openReservation(resId, eth, 1 ether, validExpiry, 0);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ClaimWindowTooShort.selector, uint64(1), minWindow));
        vault.openReservation(resId, eth, 1 ether, validExpiry, 1);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.ClaimWindowTooShort.selector, uint64(minWindow - 1), minWindow)
        );
        vault.openReservation(resId, eth, 1 ether, validExpiry, minWindow - 1);

        // expiry < block.timestamp + 300 reverts (1 second and 299 seconds)
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.InvalidExpiry.selector, uint64(block.timestamp + 1), block.timestamp
            )
        );
        vault.openReservation(resId, eth, 1 ether, uint64(block.timestamp + 1), minWindow);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.InvalidExpiry.selector, uint64(block.timestamp + minWindow - 1), block.timestamp
            )
        );
        vault.openReservation(resId, eth, 1 ether, uint64(block.timestamp + minWindow - 1), minWindow);

        // Exact boundary (expiry == block.timestamp + 300, claimWindowSeconds == 300) succeeds
        vm.prank(alice);
        vault.openReservation(resId, eth, 1 ether, validExpiry, minWindow);
        StaxBillingVault.Reservation memory r = vault.getReservation(alice, resId);
        eq(r.expiry, validExpiry, "boundary expiry stored");
        eq(r.claimWindowEnd, validExpiry + minWindow, "boundary claimWindowEnd stored");
        _assertThreeBucketConservation(eth, alice, bob);
    }

    function testClaimWindowEndFitsUint64Exactly() public {
        address eth = vault.NATIVE_ETH();
        uint64 window = vault.MIN_CLAIM_WINDOW_SECONDS();
        uint64 lastExpiry = type(uint64).max - window;
        bytes32 resId = keccak256("last-expiry");
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vault.depositEth{value: 1 ether}();

        vm.prank(alice);
        vm.expectRevert(StaxBillingVault.ClaimWindowOverflow.selector);
        vault.openReservation(resId, eth, 1 ether, lastExpiry + 1, window);

        // The rejected call leaves the same funds and reservation ID available.
        vm.prank(alice);
        vault.openReservation(resId, eth, 1 ether, lastExpiry, window);
        eq(vault.getReservation(alice, resId).claimWindowEnd, type(uint64).max, "last representable window end");
        _assertThreeBucketConservation(eth, alice, bob);
    }

    function testTwoStepOwnershipTransfer() public {
        address nextOwner = actor("next-owner");

        eqAddr(vault.owner(), owner, "initial owner");
        eqAddr(vault.pendingOwner(), address(0), "initial pendingOwner is zero");

        // Non-owner cannot initiate transfer
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.transferOwnership(nextOwner);

        // Zero address cannot be pending owner
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.ZeroAddress.selector);
        vault.transferOwnership(address(0));

        // No pending owner -> acceptOwnership reverts
        vm.prank(nextOwner);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.acceptOwnership();

        // Step 1: current owner proposes nextOwner
        vm.expectEmit(true, true, false, false);
        emit StaxBillingVault.OwnershipTransferStarted(owner, nextOwner);
        vm.prank(owner);
        vault.transferOwnership(nextOwner);

        eqAddr(vault.owner(), owner, "owner unchanged before acceptance");
        eqAddr(vault.pendingOwner(), nextOwner, "pendingOwner set");

        // Unrelated address cannot accept
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.acceptOwnership();

        // Current owner cannot self-accept on behalf of pendingOwner
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.acceptOwnership();

        // Step 2: pendingOwner accepts
        vm.expectEmit(true, true, false, false);
        emit StaxBillingVault.OwnershipTransferred(owner, nextOwner);
        vm.prank(nextOwner);
        vault.acceptOwnership();

        eqAddr(vault.owner(), nextOwner, "owner updated");
        eqAddr(vault.pendingOwner(), address(0), "pendingOwner cleared");

        // Previous owner can no longer execute admin actions; new owner can
        vm.prank(owner);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setEnterprise(alice, true);

        vm.prank(nextOwner);
        vault.setEnterprise(alice, true);
        eq(vault.standingOf(alice), vault.STANDING_ENTERPRISE(), "new owner has admin authority");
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
        uint64 expiry = uint64(block.timestamp + 600);
        uint64 claimWindow = 300;
        vm.prank(alice);
        vault.openReservation(resId, address(usdc), 60_000, expiry, claimWindow);

        vm.prank(operator);
        vault.settleCumulative(alice, resId, 20_000);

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
        vault.openReservation(keccak256("blocked-after-delist"), address(usdc), 10_000, expiry, claimWindow);

        // Post-expiry reclaim, withdrawal, and fee claim all still succeed cleanly
        vm.warp(expiry + claimWindow + 1);
        vm.prank(alice);
        uint128 refunded = vault.reclaimExpired(alice, resId);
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
        vault.openReservation(keccak256("locked-job"), address(usdc), 70_000_000, uint64(block.timestamp + 600), 300);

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
        uint64 expiry = uint64(block.timestamp + 600);
        uint64 claimWindow = 300;
        uint64 claimWindowEnd = expiry + claimWindow;

        vm.prank(alice);
        vault.openReservation(resId, eth, 2 ether, expiry, claimWindow);

        // Operator settles 0.5 ETH then disappears forever
        vm.prank(operator);
        vault.settleCumulative(alice, resId, 0.5 ether);

        // Before and at claimWindowEnd, non-operator cannot close or reclaim
        vm.warp(claimWindowEnd);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.closeReservation(alice, resId);

        vm.prank(keeper);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.reclaimExpired(alice, resId);

        // The operator may close early through closeReservation, but reclaimExpired waits for every caller
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.reclaimExpired(alice, resId);

        // Strictly after claimWindowEnd: operator can no longer settle, and anyone can permissionlessly reclaim
        vm.warp(claimWindowEnd + 1);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowClosed.selector, resId, claimWindowEnd, claimWindowEnd + 1
            )
        );
        vault.settleCumulative(alice, resId, 1 ether);

        // Permissionless reclaim by an unrelated keeper returns exact 1.5 ETH to Alice's freeBalance
        vm.prank(keeper);
        uint128 refunded = vault.closeReservation(alice, resId);
        eq(refunded, 1.5 ether, "exact unused maxAmount - settledAmount refunded");
        eq(vault.freeBalance(alice, eth), 2.5 ether, "alice freeBalance restored");
        eq(vault.reservedBalance(alice, eth), 0, "alice reservedBalance cleared");
        eq(vault.claimableFees(eth), 0.5 ether, "settled fees preserved");
        ok(vault.getReservation(alice, resId).closed, "reservation marked closed");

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
        uint64 expiry = uint64(block.timestamp + 600);

        // Invalid expiry reverts
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.InvalidExpiry.selector, uint64(block.timestamp), block.timestamp)
        );
        vault.openReservation(resId, eth, 1 ether, uint64(block.timestamp), 300);

        vm.prank(alice);
        vault.openReservation(resId, eth, 1 ether, expiry, 300);

        // Duplicate reservationId for same payer reverts
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyExists.selector, resId));
        vault.openReservation(resId, eth, 0.5 ether, expiry, 300);

        // Non-operator cannot settle
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.settleCumulative(alice, resId, 0.2 ether);

        // Exceeding maxAmount reverts
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.ExceedsReservationMax.selector, resId, 1.01 ether, 1 ether)
        );
        vault.settleCumulative(alice, resId, 1.01 ether);

        // Valid monotonic step
        vm.prank(operator);
        eq(vault.settleCumulative(alice, resId, 0.4 ether), 0.4 ether, "initial cumulative settlement");

        // Decreasing cumulative amount reverts with NonMonotonicSettlement
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.NonMonotonicSettlement.selector, resId, 0.39 ether, 0.4 ether)
        );
        vault.settleCumulative(alice, resId, 0.39 ether);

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
        vault.closeReservation(alice, resId);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyClosed.selector, resId));
        vault.settleCumulative(alice, resId, 0.5 ether);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.ReservationAlreadyClosed.selector, resId));
        vault.closeReservation(alice, resId);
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
        uint64 exp1 = uint64(block.timestamp + 400);
        uint64 exp2 = uint64(block.timestamp + 600);

        vm.prank(alice);
        vault.openReservation(r1, token, 120_000_000, exp1, 300);
        vm.prank(alice);
        vault.openReservation(r2, token, 150_000_000, exp2, 300);

        eq(vault.freeBalance(alice, token), 30_000_000, "remaining free USDC after 2 reservations");
        eq(vault.reservedBalance(alice, token), 270_000_000, "sum of both concurrent reserves");

        vm.prank(operator);
        vault.settleCumulative(alice, r1, 45_000_000);
        vm.prank(operator);
        vault.settleCumulative(alice, r2, 55_000_000);

        // Close r1 early via operator, leave r2 to expire and reclaim permissionlessly
        vm.prank(operator);
        eq(vault.closeReservation(alice, r1), 75_000_000, "r1 unused refunded");
        eq(vault.freeBalance(alice, token), 105_000_000, "free USDC after r1 close");
        eq(vault.reservedBalance(alice, token), 95_000_000, "only r2 remaining reserved");
        _assertThreeBucketConservation(token, alice, bob);

        vm.warp(exp2 + 301);
        vm.prank(keeper);
        eq(vault.reclaimExpired(alice, r2), 95_000_000, "r2 permissionlessly reclaimed");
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
        uint64 claimWindow = vault.MIN_CLAIM_WINDOW_SECONDS() + uint64(claimWindowRaw);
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
        uint128 d1 = vault.settleCumulative(alice, resId, s1);
        eq(d1, s1, "first cumulative delta equals s1");

        // Equal replay is zero-delta idempotent no-op
        vm.prank(operator);
        eq(vault.settleCumulative(alice, resId, s1), 0, "equal replay returns 0");

        // Cap enforcement: maxAmount + 1 always reverts
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ExceedsReservationMax.selector, resId, uint128(aliceMax + 1), aliceMax
            )
        );
        vault.settleCumulative(alice, resId, uint128(aliceMax + 1));

        // Second monotonic step
        vm.prank(operator);
        uint128 d2 = vault.settleCumulative(alice, resId, s2);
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
            eq(vault.closeReservation(alice, resId), expectedRefund, "operator early close refund");
        } else {
            vm.warp(uint256(expiry) + uint256(claimWindow) + 1);
            vm.prank(keeper);
            eq(vault.reclaimExpired(alice, resId), expectedRefund, "permissionless post-expiry reclaim refund");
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
        uint64 minWindow = vault.MIN_CLAIM_WINDOW_SECONDS();
        uint128 maxAmount = uint128(uint256(maxRaw) + 1);
        uint128 settled = uint128(uint256(settledRaw) % (uint256(maxAmount) + 1));
        uint64 expiry = uint64(block.timestamp + uint256(minWindow) + uint256(expiryDeltaRaw));
        uint64 claimWindow = minWindow + uint64(claimWindowRaw);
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
            eq(vault.settleCumulative(alice, resId, settled), settled, "partial settlement");
        }

        // At exact claimWindowEnd, non-operator reclaim must still revert
        vm.warp(claimWindowEnd);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, claimWindowEnd
            )
        );
        vault.closeReservation(alice, resId);

        // Strictly after claimWindowEnd, operator settlement is blocked and anyone can reclaim unused reserve
        uint256 reclaimTime = uint256(claimWindowEnd) + 1 + uint256(extraDelayRaw);
        vm.warp(reclaimTime);

        if (settled < maxAmount) {
            vm.prank(operator);
            vm.expectRevert(
                abi.encodeWithSelector(StaxBillingVault.ClaimWindowClosed.selector, resId, claimWindowEnd, reclaimTime)
            );
            vault.settleCumulative(alice, resId, maxAmount);
        }

        vm.prank(keeper);
        uint128 refunded = vault.closeReservation(alice, resId);
        eq(refunded, maxAmount - settled, "exact unused remainder returned to freeBalance");
        eq(vault.freeBalance(alice, asset), maxAmount - settled, "alice freeBalance equals unused remainder");
        eq(vault.reservedBalance(alice, asset), 0, "alice reservedBalance is zero");
        eq(vault.claimableFees(asset), settled, "settled fees intact");
        _assertThreeBucketConservation(asset, alice, bob);
    }

    function testFuzz_PayerNamespacedMultiActorIsolation(
        bytes32 sharedResId,
        uint64 aliceDepRaw,
        uint64 bobDepRaw,
        uint64 aliceMaxRaw,
        uint64 bobMaxRaw,
        uint64 aliceSettleRaw,
        uint64 bobSettleRaw,
        bool useUsdc,
        bool aliceOperatorClose
    ) public {
        // The vault rejects the zero id for every payer (testOpenReservationRejectsZeroReservationId).
        vm.assume(sharedResId != bytes32(0));
        uint256 aliceDep = uint256(aliceDepRaw) + 1;
        uint256 bobDep = uint256(bobDepRaw) + 1;
        uint128 aliceMax = uint128((uint256(aliceMaxRaw) % aliceDep) + 1);
        uint128 bobMax = uint128((uint256(bobMaxRaw) % bobDep) + 1);
        uint128 aliceSettled = uint128(uint256(aliceSettleRaw) % (uint256(aliceMax) + 1));
        uint128 bobSettled = uint128(uint256(bobSettleRaw) % (uint256(bobMax) + 1));
        address asset = useUsdc ? address(usdc) : vault.NATIVE_ETH();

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

        uint64 minWindow = vault.MIN_CLAIM_WINDOW_SECONDS();
        uint64 expiry = uint64(block.timestamp + minWindow + 600);
        uint64 claimWindowEnd = expiry + minWindow;

        ok(
            vault.computeReservationKey(alice, sharedResId) != vault.computeReservationKey(bob, sharedResId),
            "payer-namespaced storage keys must be distinct"
        );

        // Both payers open concurrent reservations under the exact same reservationId
        vm.prank(alice);
        vault.openReservation(sharedResId, asset, aliceMax, expiry, minWindow);
        vm.prank(bob);
        vault.openReservation(sharedResId, asset, bobMax, expiry, minWindow);
        _assertThreeBucketConservation(asset, alice, bob);

        // Operator settles Alice and Bob independently under sharedResId
        vm.prank(operator);
        eq(vault.settleCumulative(alice, sharedResId, aliceSettled), aliceSettled, "alice settlement");
        vm.prank(operator);
        eq(vault.settleCumulative(bob, sharedResId, bobSettled), bobSettled, "bob settlement");
        eq(vault.claimableFees(asset), uint256(aliceSettled) + uint256(bobSettled), "combined fees");
        _assertThreeBucketConservation(asset, alice, bob);

        // Mixed closure: close Alice early or let both expire and reclaim permissionlessly
        if (aliceOperatorClose) {
            vm.prank(operator);
            eq(vault.closeReservation(alice, sharedResId), aliceMax - aliceSettled, "alice early close");
            ok(!vault.getReservation(bob, sharedResId).closed, "closing alice must not affect bob");
        }

        vm.warp(uint256(claimWindowEnd) + 1);
        if (!aliceOperatorClose) {
            vm.prank(keeper);
            eq(vault.reclaimExpired(alice, sharedResId), aliceMax - aliceSettled, "alice post-expiry reclaim");
        }
        vm.prank(keeper);
        eq(vault.reclaimExpired(bob, sharedResId), bobMax - bobSettled, "bob post-expiry reclaim");

        eq(vault.freeBalance(alice, asset), aliceDep - aliceSettled, "alice final free balance exact");
        eq(vault.freeBalance(bob, asset), bobDep - bobSettled, "bob final free balance exact");
        eq(vault.reservedBalance(alice, asset), 0, "alice reserved cleared");
        eq(vault.reservedBalance(bob, asset), 0, "bob reserved cleared");
        _assertThreeBucketConservation(asset, alice, bob);
    }

    function testFuzz_UnauthorizedAccessRejected(address caller) public {
        vm.assume(caller != address(0));
        vm.assume(caller != owner);
        vm.assume(caller != operator);
        vm.assume(caller != alice);

        address eth = vault.NATIVE_ETH();
        vm.deal(alice, 2 ether);
        vm.prank(alice);
        vault.depositEth{value: 2 ether}();

        bytes32 resId = keccak256("auth-fuzz-job");
        uint64 expiry = uint64(block.timestamp + 600);
        uint64 claimWindowEnd = expiry + 300;
        vm.prank(alice);
        vault.openReservation(resId, eth, 1 ether, expiry, 300);

        vm.prank(operator);
        vault.settleCumulative(alice, resId, 0.25 ether);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.settleCumulative(alice, resId, 0.5 ether);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setSupportedAsset(address(usdc), false);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setMeterOperator(caller);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.setEnterprise(caller, true);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.transferOwnership(caller);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.acceptOwnership();

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.claimFees(eth, caller);

        vm.prank(caller);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.claimFeesAmount(eth, caller, 1);

        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, block.timestamp
            )
        );
        vault.closeReservation(alice, resId);

        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(
                StaxBillingVault.ClaimWindowStillOpen.selector, resId, claimWindowEnd, block.timestamp
            )
        );
        vault.reclaimExpired(alice, resId);

        _assertThreeBucketConservation(eth, alice, bob);
    }
}
