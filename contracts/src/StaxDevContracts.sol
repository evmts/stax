// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Contracts deployed into the Stax local development chain genesis.
//
// None of them has a constructor or an immutable, so the compiled runtime bytecode is
// the complete contract. `scripts/build-dev-contracts.mjs` writes that runtime bytecode
// to `packages/node/src/dev-contracts.ts`, and `StaxNode` places it in genesis together
// with the storage slots listed there. Every Studio preset and wallet simulation then
// runs these opcodes in the ZEVM engine.

address constant WETH = 0x4200000000000000000000000000000000000006;
address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
address constant POOL = 0xd0b53D9277642d899DF5C87A3966A349A798F224;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IWETH is IERC20 {
    function deposit() external payable;
}

interface IDevPool {
    function swap(address recipient, uint256 minUsdcOut) external returns (uint256 usdcOut);
}

/// Storage layout shared by every dev token: slot 0 balanceOf, slot 1 allowance, slot 2 totalSupply.
abstract contract DevERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= value, "ERC20: insufficient allowance");
            allowance[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    function _transfer(address from, address to, uint256 value) internal {
        uint256 fromBalance = balanceOf[from];
        require(fromBalance >= value, "ERC20: transfer amount exceeds balance");
        balanceOf[from] = fromBalance - value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

contract DevUSDC is DevERC20 {
    function name() external pure returns (string memory) {
        return "USD Coin";
    }

    function symbol() external pure returns (string memory) {
        return "USDC";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }
}

/// A token that appears on no token list. Used by the unverified-approval Studio preset.
contract DevUnlistedToken is DevERC20 {
    function name() external pure returns (string memory) {
        return "Unlisted Token";
    }

    function symbol() external pure returns (string memory) {
        return "UNLISTED";
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }
}

contract DevWETH9 is DevERC20 {
    event Deposit(address indexed dst, uint256 wad);
    event Withdrawal(address indexed src, uint256 wad);

    function name() external pure returns (string memory) {
        return "Wrapped Ether";
    }

    function symbol() external pure returns (string memory) {
        return "WETH";
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    receive() external payable {
        _deposit();
    }

    function deposit() external payable {
        _deposit();
    }

    function withdraw(uint256 wad) external {
        uint256 held = balanceOf[msg.sender];
        require(held >= wad, "WETH: withdraw amount exceeds balance");
        balanceOf[msg.sender] = held - wad;
        totalSupply -= wad;
        emit Withdrawal(msg.sender, wad);
        (bool sent,) = msg.sender.call{value: wad}("");
        require(sent, "WETH: ETH transfer failed");
    }

    function _deposit() internal {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
        emit Deposit(msg.sender, msg.value);
    }
}

/// Constant-product WETH/USDC pool with a 0.05% fee. Storage: slot 0 reserveWeth, slot 1 reserveUsdc.
/// The caller transfers WETH in first, then calls `swap`, as in Uniswap V2.
contract DevPool {
    uint256 public reserveWeth;
    uint256 public reserveUsdc;

    event Swap(
        address indexed sender,
        address indexed recipient,
        int256 amount0,
        int256 amount1,
        uint256 reserveWeth,
        uint256 reserveUsdc
    );

    function swap(address recipient, uint256 minUsdcOut) external returns (uint256 usdcOut) {
        uint256 wethBefore = reserveWeth;
        uint256 usdcBefore = reserveUsdc;
        uint256 wethIn = IERC20(WETH).balanceOf(address(this)) - wethBefore;
        require(wethIn > 0, "Pool: no WETH received");
        uint256 inWithFee = wethIn * 9995;
        usdcOut = (inWithFee * usdcBefore) / (wethBefore * 10000 + inWithFee);
        require(usdcOut >= minUsdcOut, "Too little received");
        reserveWeth = wethBefore + wethIn;
        reserveUsdc = usdcBefore - usdcOut;
        require(IERC20(USDC).transfer(recipient, usdcOut), "Pool: USDC transfer failed");
        emit Swap(msg.sender, recipient, int256(wethIn), -int256(usdcOut), reserveWeth, reserveUsdc);
    }
}

/// Router exposing the Uniswap V3 `exactInputSingle` ABI over `DevPool`.
contract DevSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut) {
        require(params.tokenIn == WETH && params.tokenOut == USDC, "Router: unsupported pair");
        if (msg.value > 0) {
            require(msg.value == params.amountIn, "Router: value != amountIn");
            IWETH(WETH).deposit{value: msg.value}();
            require(IERC20(WETH).transfer(POOL, params.amountIn), "Router: WETH transfer failed");
        } else {
            require(IERC20(WETH).transferFrom(msg.sender, POOL, params.amountIn), "Router: WETH pull failed");
        }
        amountOut = IDevPool(POOL).swap(params.recipient, params.amountOutMinimum);
    }
}

/// Storage: slot 0 tips (mapping recipient => total), slot 1 totalTips.
contract DevTipJar {
    mapping(address => uint256) public tips;
    uint256 public totalTips;

    event TipReceived(address indexed from, address indexed to, uint256 amount);

    function tip(address recipient, uint256 minTipWei) external payable {
        require(msg.value >= minTipWei, "Tip below minimum");
        tips[recipient] += msg.value;
        totalTips += msg.value;
        emit TipReceived(msg.sender, recipient, msg.value);
    }
}

contract DevAlwaysRevert {
    fallback() external payable {
        revert("Stax: always reverts");
    }
}

/// Storage: slot 0 count.
contract DevCounter {
    uint256 public count;

    event Incremented(address indexed caller, uint256 count);

    function increment() external returns (uint256) {
        count += 1;
        emit Incremented(msg.sender, count);
        return count;
    }
}

/// Minimal EIP-1967 proxy. Genesis writes the implementation address into the EIP-1967 slot.
contract DevProxy {
    bytes32 internal constant IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    fallback() external payable {
        assembly {
            let impl := sload(IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
