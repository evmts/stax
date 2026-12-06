// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {
    DevAlwaysRevert,
    DevCounter,
    DevPool,
    DevProxy,
    DevSwapRouter,
    DevTipJar,
    DevUSDC,
    DevWETH9,
    POOL,
    USDC,
    WETH
} from "../src/StaxDevContracts.sol";
import {Harness} from "./Harness.sol";

/// @dev Places the dev contracts at their genesis addresses with the genesis storage, exactly
///      as `devChainGenesis` in `packages/node/src/dev-chain.ts` does, then exercises them.
contract StaxDevContractsTest is Harness {
    uint256 internal constant POOL_WETH = 50 ether;
    uint256 internal constant POOL_USDC = 142_500e6;
    bytes32 internal constant IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    DevSwapRouter internal router;
    DevTipJar internal tipJar;
    address internal alice;
    address internal bob;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function setUp() public {
        alice = actor("alice");
        bob = actor("bob");
        vm.etch(WETH, address(new DevWETH9()).code);
        vm.etch(USDC, address(new DevUSDC()).code);
        vm.etch(POOL, address(new DevPool()).code);
        router = new DevSwapRouter();
        tipJar = new DevTipJar();

        // Genesis: the pool holds 50 WETH and 142,500 USDC. WETH is backed one to one by ETH.
        vm.store(WETH, _balanceSlot(POOL), bytes32(POOL_WETH));
        vm.store(WETH, bytes32(uint256(2)), bytes32(POOL_WETH));
        vm.deal(WETH, POOL_WETH);
        vm.store(USDC, _balanceSlot(POOL), bytes32(POOL_USDC));
        vm.store(USDC, _balanceSlot(alice), bytes32(uint256(250e6)));
        vm.store(USDC, bytes32(uint256(2)), bytes32(POOL_USDC + 250e6));
        vm.store(POOL, bytes32(uint256(0)), bytes32(POOL_WETH));
        vm.store(POOL, bytes32(uint256(1)), bytes32(POOL_USDC));
        vm.deal(alice, 100 ether);
    }

    function _balanceSlot(address holder) internal pure returns (bytes32) {
        return keccak256(abi.encode(holder, uint256(0)));
    }

    function _quote(uint256 wethIn, uint256 reserveWeth, uint256 reserveUsdc) internal pure returns (uint256) {
        uint256 inWithFee = wethIn * 9995;
        return (inWithFee * reserveUsdc) / (reserveWeth * 10000 + inWithFee);
    }

    function _swap(uint256 amountIn, uint256 minOut) internal returns (uint256) {
        vm.prank(alice);
        return router.exactInputSingle{value: amountIn}(
            DevSwapRouter.ExactInputSingleParams({
                tokenIn: WETH,
                tokenOut: USDC,
                fee: 500,
                recipient: alice,
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
    }

    function testGenesisLayoutMatchesTheStorageSlotsTheNodeWrites() public view {
        eq(DevWETH9(payable(WETH)).balanceOf(POOL), POOL_WETH, "pool WETH balance slot");
        eq(DevWETH9(payable(WETH)).totalSupply(), POOL_WETH, "WETH totalSupply slot");
        eq(DevUSDC(USDC).balanceOf(alice), 250e6, "alice USDC balance slot");
        eq(DevPool(POOL).reserveWeth(), POOL_WETH, "reserveWeth slot");
        eq(DevPool(POOL).reserveUsdc(), POOL_USDC, "reserveUsdc slot");
        eq(DevUSDC(USDC).decimals(), 6, "USDC decimals");
    }

    function testSwapPaysTheConstantProductQuoteAndMovesReserves() public {
        uint256 expected = _quote(0.1 ether, POOL_WETH, POOL_USDC);
        uint256 out = _swap(0.1 ether, expected);
        eq(out, expected, "router returns the pool output");
        eq(DevUSDC(USDC).balanceOf(alice), 250e6 + expected, "alice receives USDC");
        eq(DevPool(POOL).reserveWeth(), POOL_WETH + 0.1 ether, "reserveWeth grows");
        eq(DevPool(POOL).reserveUsdc(), POOL_USDC - expected, "reserveUsdc shrinks");
        eq(DevWETH9(payable(WETH)).balanceOf(POOL), POOL_WETH + 0.1 ether, "pool holds the WETH");
        eq(WETH.balance, POOL_WETH + 0.1 ether, "WETH stays backed by ETH");
        eq(alice.balance, 100 ether - 0.1 ether, "alice paid ETH");
    }

    function testSwapRevertsWhenOutputIsBelowTheMinimum() public {
        uint256 expected = _quote(0.1 ether, POOL_WETH, POOL_USDC);
        vm.expectRevert(bytes("Too little received"));
        this.externalSwap(0.1 ether, expected + 1);
    }

    function testRouterRejectsValueThatDiffersFromAmountInAndUnknownPairs() public {
        vm.prank(alice);
        vm.expectRevert(bytes("Router: value != amountIn"));
        router.exactInputSingle{value: 1}(
            DevSwapRouter.ExactInputSingleParams(WETH, USDC, 500, alice, 2, 0, 0)
        );
        vm.prank(alice);
        vm.expectRevert(bytes("Router: unsupported pair"));
        router.exactInputSingle{value: 1}(
            DevSwapRouter.ExactInputSingleParams(USDC, WETH, 500, alice, 1, 0, 0)
        );
    }

    function testPoolRejectsASwapWithNoWethReceived() public {
        vm.expectRevert(bytes("Pool: no WETH received"));
        DevPool(POOL).swap(alice, 0);
    }

    function testErc20TransferApproveAndTransferFrom() public {
        vm.expectEmit(true, true, false, true);
        emit Transfer(alice, bob, 100e6);
        vm.prank(alice);
        ok(DevUSDC(USDC).transfer(bob, 100e6), "transfer");
        eq(DevUSDC(USDC).balanceOf(bob), 100e6, "bob credited");

        vm.prank(alice);
        vm.expectRevert(bytes("ERC20: transfer amount exceeds balance"));
        DevUSDC(USDC).transfer(bob, 150e6 + 1);

        vm.prank(bob);
        vm.expectRevert(bytes("ERC20: insufficient allowance"));
        DevUSDC(USDC).transferFrom(alice, bob, 1);

        vm.prank(alice);
        DevUSDC(USDC).approve(bob, 40e6);
        vm.prank(bob);
        DevUSDC(USDC).transferFrom(alice, bob, 30e6);
        eq(DevUSDC(USDC).allowance(alice, bob), 10e6, "allowance spent");

        vm.prank(alice);
        DevUSDC(USDC).approve(bob, type(uint256).max);
        vm.prank(bob);
        DevUSDC(USDC).transferFrom(alice, bob, 1e6);
        eq(DevUSDC(USDC).allowance(alice, bob), type(uint256).max, "unlimited allowance is not decremented");
    }

    function testWethDepositReceiveAndWithdraw() public {
        vm.prank(alice);
        DevWETH9(payable(WETH)).deposit{value: 2 ether}();
        vm.prank(alice);
        (bool sent,) = WETH.call{value: 1 ether}("");
        ok(sent, "receive wraps");
        eq(DevWETH9(payable(WETH)).balanceOf(alice), 3 ether, "wrapped");
        vm.prank(alice);
        DevWETH9(payable(WETH)).withdraw(3 ether);
        eq(DevWETH9(payable(WETH)).balanceOf(alice), 0, "unwrapped");
        eq(alice.balance, 100 ether, "ETH returned");
        eq(DevWETH9(payable(WETH)).totalSupply(), POOL_WETH, "supply restored");
        vm.prank(alice);
        vm.expectRevert(bytes("WETH: withdraw amount exceeds balance"));
        DevWETH9(payable(WETH)).withdraw(1);
    }

    function testTipJarRecordsTipsAndEnforcesTheMinimum() public {
        vm.prank(alice);
        tipJar.tip{value: 1 ether}(bob, 1 ether);
        eq(tipJar.tips(bob), 1 ether, "tip recorded");
        eq(tipJar.totalTips(), 1 ether, "total recorded");
        vm.prank(alice);
        vm.expectRevert(bytes("Tip below minimum"));
        tipJar.tip{value: 1}(bob, 2);
    }

    function testAlwaysRevertRevertsWithItsReason() public {
        DevAlwaysRevert target = new DevAlwaysRevert();
        vm.expectRevert(bytes("Stax: always reverts"));
        (bool success,) = address(target).call("");
        success;
    }

    function testProxyDelegatesToTheCounterAndKeepsItsOwnStorage() public {
        DevCounter logic = new DevCounter();
        DevProxy proxy = new DevProxy();
        vm.store(address(proxy), IMPLEMENTATION_SLOT, bytes32(uint256(uint160(address(logic)))));
        eq(DevCounter(address(proxy)).increment(), 1, "first increment through the proxy");
        eq(DevCounter(address(proxy)).increment(), 2, "second increment through the proxy");
        eq(DevCounter(address(proxy)).count(), 2, "count lives in the proxy");
        eq(logic.count(), 0, "the implementation's own storage is untouched");
    }

    /// @dev Any swap pays exactly the quote, never drains the pool, and keeps supplies consistent.
    function testFuzzSwapMatchesQuoteAndConservesSupply(uint256 amountIn) public {
        amountIn = 1 + (amountIn % 50 ether);
        uint256 usdcSupply = DevUSDC(USDC).totalSupply();
        uint256 expected = _quote(amountIn, POOL_WETH, POOL_USDC);
        uint256 out = _swap(amountIn, 0);
        eq(out, expected, "output equals the quote");
        ok(out < POOL_USDC, "the pool is never drained");
        eq(DevUSDC(USDC).totalSupply(), usdcSupply, "USDC supply is conserved");
        eq(DevUSDC(USDC).balanceOf(POOL), DevPool(POOL).reserveUsdc(), "reserveUsdc tracks the balance");
        eq(DevWETH9(payable(WETH)).balanceOf(POOL), DevPool(POOL).reserveWeth(), "reserveWeth tracks the balance");
        eq(WETH.balance, DevWETH9(payable(WETH)).totalSupply(), "WETH stays fully backed");
        // The constant product never decreases: the fee stays in the pool.
        ok(
            DevPool(POOL).reserveWeth() * DevPool(POOL).reserveUsdc() >= POOL_WETH * POOL_USDC,
            "constant product does not decrease"
        );
    }

    function externalSwap(uint256 amountIn, uint256 minOut) external returns (uint256) {
        return _swap(amountIn, minOut);
    }
}
