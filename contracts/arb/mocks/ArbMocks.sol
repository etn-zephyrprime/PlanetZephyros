// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Test doubles for ZephyrosFlashArb. Not for deployment.

contract MockArbToken {
    string public symbol;
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    uint256 public totalSupply;

    constructor(string memory symbol_) {
        symbol = symbol_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function transfer(address to, uint256 amount) public virtual returns (bool) {
        require(balanceOf[msg.sender] >= amount, "BAL");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// WETH9-style wrapper: withdraw() sends native coin with transfer() (2300 gas), like the real WETN.
contract ArbMockWETN is MockArbToken {
    constructor() MockArbToken("WETN") {}

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "BAL");
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        payable(msg.sender).transfer(amount);
    }
}

interface IV3Callback {
    function electroSwapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

interface IV2Callee {
    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external;
}

interface IBal {
    function balanceOf(address) external view returns (uint256);

    function transfer(address, uint256) external returns (bool);
}

/// A V3-shaped pool priced as a 0.3% constant-product curve (enough to make loop profit size-dependent).
/// Exact-input only. Sends the output first, then calls back, then checks it was paid — like the real pool.
contract ArbMockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint256 public reserve0;
    uint256 public reserve1;
    bool public unlocked = true;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function sync() external {
        reserve0 = IBal(token0).balanceOf(address(this));
        reserve1 = IBal(token1).balanceOf(address(this));
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (uint160(uint256(keccak256(abi.encode(reserve0, reserve1)))), 0, 0, 0, 0, 0, unlocked);
    }

    function liquidity() external view returns (uint128) {
        return uint128(reserve0 + reserve1);
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data) external returns (int256 amount0, int256 amount1) {
        require(unlocked, "LOK");
        require(amountSpecified > 0, "exact input only");
        unlocked = false;
        uint256 amountIn = uint256(amountSpecified);
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        uint256 out = (amountIn * 997 * rOut) / (rIn * 1000 + amountIn * 997);
        address tIn = zeroForOne ? token0 : token1;
        address tOut = zeroForOne ? token1 : token0;
        IBal(tOut).transfer(recipient, out);
        (amount0, amount1) = zeroForOne ? (int256(amountIn), -int256(out)) : (-int256(out), int256(amountIn));
        uint256 balBefore = IBal(tIn).balanceOf(address(this));
        IV3Callback(msg.sender).electroSwapV3SwapCallback(amount0, amount1, data);
        require(IBal(tIn).balanceOf(address(this)) >= balBefore + amountIn, "IIA");
        reserve0 = IBal(token0).balanceOf(address(this));
        reserve1 = IBal(token1).balanceOf(address(this));
        unlocked = true;
    }
}

/// Uniswap V2 pair logic (0.3% fee, K check, optimistic transfer + uniswapV2Call), without LP tokens.
contract ArbMockV2Pair {
    address public immutable token0;
    address public immutable token1;
    uint112 private reserve0;
    uint112 private reserve1;
    bool private locked;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (reserve0, reserve1, 0);
    }

    function sync() public {
        reserve0 = uint112(IBal(token0).balanceOf(address(this)));
        reserve1 = uint112(IBal(token1).balanceOf(address(this)));
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external {
        require(!locked, "LOCKED");
        locked = true;
        require(amount0Out > 0 || amount1Out > 0, "INSUFFICIENT_OUTPUT");
        require(amount0Out < reserve0 && amount1Out < reserve1, "INSUFFICIENT_LIQUIDITY");
        if (amount0Out > 0) IBal(token0).transfer(to, amount0Out);
        if (amount1Out > 0) IBal(token1).transfer(to, amount1Out);
        if (data.length > 0) IV2Callee(to).uniswapV2Call(msg.sender, amount0Out, amount1Out, data);
        _settle(amount0Out, amount1Out);
        locked = false;
    }

    function _settle(uint256 amount0Out, uint256 amount1Out) internal {
        uint256 b0 = IBal(token0).balanceOf(address(this));
        uint256 b1 = IBal(token1).balanceOf(address(this));
        uint256 in0 = b0 > reserve0 - amount0Out ? b0 - (reserve0 - amount0Out) : 0;
        uint256 in1 = b1 > reserve1 - amount1Out ? b1 - (reserve1 - amount1Out) : 0;
        require(in0 > 0 || in1 > 0, "INSUFFICIENT_INPUT");
        require((b0 * 1000 - in0 * 3) * (b1 * 1000 - in1 * 3) >= uint256(reserve0) * reserve1 * 1000 ** 2, "K");
        reserve0 = uint112(b0);
        reserve1 = uint112(b1);
    }
}

/// A "pool" that tries to steal through the callback: it calls back claiming it is owed tokens it never sent for.
contract ArbMaliciousPool {
    function slot0() external pure returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (1, 0, 0, 0, 0, 0, true);
    }

    function swap(address, bool, int256 amountSpecified, uint160, bytes calldata data) external returns (int256, int256) {
        IV3Callback(msg.sender).electroSwapV3SwapCallback(amountSpecified, 0, data);
        return (amountSpecified, 0);
    }
}
