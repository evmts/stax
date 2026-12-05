// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StaxBillingVault} from "../src/StaxBillingVault.sol";
import {Harness} from "./Harness.sol";

contract ReentrantAttacker {
    StaxBillingVault internal immutable vault;
    uint256 internal reenterAmount;
    bool public reenteredAndFailed;

    constructor(StaxBillingVault _vault) {
        vault = _vault;
    }

    function depositAndAttack(uint256 amount) external payable {
        vault.deposit{value: msg.value}();
        reenterAmount = amount;
        vault.withdraw(amount);
    }

    receive() external payable {
        if (reenterAmount > 0) {
            uint256 a = reenterAmount;
            reenterAmount = 0;
            try vault.withdraw(a) {
                reenteredAndFailed = false;
            } catch {
                reenteredAndFailed = true;
            }
        }
    }
}

contract StaxBillingVaultTest is Harness {
    StaxBillingVault internal vault;
    address internal owner;
    address internal operator;
    address internal alice;
    address internal bob;
    address payable internal treasury;

    function setUp() public {
        owner = actor("owner");
        operator = actor("meter-operator");
        alice = actor("alice");
        bob = actor("bob");
        treasury = payable(actor("treasury"));
        vault = new StaxBillingVault(owner, operator);
    }

    function testStandingsAndPrepaidLifecycle() public {
        eq(vault.standingOf(alice), vault.STANDING_NEW(), "initial standing should be New (0)");

        vm.deal(alice, 5 ether);
        vm.prank(alice);
        vault.deposit{value: 2 ether}();

        eq(vault.balances(alice), 2 ether, "balance after deposit");
        eq(vault.standingOf(alice), vault.STANDING_PAID(), "standing after deposit should be Paid (1)");

        // Meter operator settles 0.75 ETH with receiptHash
        bytes32 receipt = keccak256("usage-receipt-1");
        vm.prank(operator);
        bool first = vault.settleUsage(alice, 0.75 ether, receipt);
        ok(first, "first settlement returns true");
        eq(vault.balances(alice), 1.25 ether, "balance after settle");
        eq(vault.accruedFees(), 0.75 ether, "accrued fees after settle");

        // Replaying same receiptHash is strictly idempotent (no double charge)
        vm.prank(operator);
        bool replay = vault.settleUsage(alice, 0.75 ether, receipt);
        ok(!replay, "replayed receipt returns false");
        eq(vault.balances(alice), 1.25 ether, "balance unchanged on replay");
        eq(vault.accruedFees(), 0.75 ether, "fees unchanged on replay");

        // Pull-safe withdrawal of remaining unspent balance
        vm.prank(alice);
        vault.withdraw(1.25 ether);
        eq(vault.balances(alice), 0, "balance zero after full withdraw");
        eq(alice.balance, 4.25 ether, "alice received unspent ETH back");
        eq(vault.standingOf(alice), vault.STANDING_PAID(), "historical paid user remains Paid (1)");

        // Enterprise override elevates standing to 2
        vm.prank(owner);
        vault.setEnterprise(bob, true);
        eq(vault.standingOf(bob), vault.STANDING_ENTERPRISE(), "enterprise standing should be 2");

        // Owner withdraws accrued fees only
        vm.prank(owner);
        vault.withdrawFees(treasury, 0.75 ether);
        eq(treasury.balance, 0.75 ether, "treasury received fees");
        eq(vault.accruedFees(), 0, "accruedFees zero after withdrawal");
    }

    function testZeroOverdraftAndAccessControl() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vault.deposit{value: 1 ether}();

        // Non-operator cannot settle usage
        vm.prank(bob);
        vm.expectRevert(StaxBillingVault.Unauthorized.selector);
        vault.settleUsage(alice, 0.1 ether, keccak256("r1"));

        // Overdraft strictly reverts
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StaxBillingVault.InsufficientBalance.selector, alice, 1.01 ether, 1 ether)
        );
        vault.settleUsage(alice, 1.01 ether, keccak256("r-overdraft"));

        // Owner cannot steal unspent user deposits via withdrawFees
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StaxBillingVault.InsufficientFees.selector, 1, 0));
        vault.withdrawFees(treasury, 1);
    }

    function testWithdrawReentrancyBlocked() public {
        ReentrantAttacker attacker = new ReentrantAttacker(vault);
        vm.deal(address(attacker), 2 ether);
        attacker.depositAndAttack{value: 2 ether}(1 ether);

        ok(attacker.reenteredAndFailed(), "reentrant withdraw must fail");
        eq(vault.balances(address(attacker)), 1 ether, "only one withdraw succeeded");
        eq(vault.totalUserBalances(), 1 ether, "accounting preserved");
    }

    function testFuzz_NoOverdraftIdempotentSettlementAndSafeWithdraw(
        uint96 rawDeposit,
        uint96 rawSettle,
        uint96 rawWithdraw,
        bytes32 receiptHash
    ) public {
        uint256 dep = uint256(rawDeposit);
        uint256 settleAmt = uint256(rawSettle);
        uint256 withdrawAmt = uint256(rawWithdraw);
        vm.assume(dep > 0);
        vm.assume(receiptHash != bytes32(0));

        vm.deal(alice, dep);
        vm.prank(alice);
        vault.deposit{value: dep}();

        uint256 expectedBalance = dep;
        uint256 expectedFees = 0;

        if (settleAmt > dep) {
            vm.prank(operator);
            vm.expectRevert(
                abi.encodeWithSelector(StaxBillingVault.InsufficientBalance.selector, alice, settleAmt, dep)
            );
            vault.settleUsage(alice, settleAmt, receiptHash);
            ok(!vault.settledReceipts(receiptHash), "failed settle must not mark receipt settled");
        } else {
            vm.prank(operator);
            bool settled = vault.settleUsage(alice, settleAmt, receiptHash);
            ok(settled, "valid settle must succeed");
            expectedBalance -= settleAmt;
            expectedFees += settleAmt;

            // Idempotent replay with any amount never double-charges
            vm.prank(operator);
            bool replayed = vault.settleUsage(alice, settleAmt, receiptHash);
            ok(!replayed, "replayed receipt must be a no-op");
        }

        eq(vault.balances(alice), expectedBalance, "balance conservation after settle");
        eq(vault.accruedFees(), expectedFees, "fee conservation after settle");
        eq(vault.totalUserBalances() + vault.accruedFees(), address(vault).balance, "vault solvency invariant");

        if (withdrawAmt == 0) {
            vm.prank(alice);
            vm.expectRevert(StaxBillingVault.ZeroAmount.selector);
            vault.withdraw(0);
        } else if (withdrawAmt > expectedBalance) {
            vm.prank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    StaxBillingVault.InsufficientBalance.selector, alice, withdrawAmt, expectedBalance
                )
            );
            vault.withdraw(withdrawAmt);
        } else {
            vm.prank(alice);
            vault.withdraw(withdrawAmt);
            expectedBalance -= withdrawAmt;
        }

        eq(vault.balances(alice), expectedBalance, "balance after withdraw");
        eq(vault.totalUserBalances() + vault.accruedFees(), address(vault).balance, "final solvency invariant");
    }
}
