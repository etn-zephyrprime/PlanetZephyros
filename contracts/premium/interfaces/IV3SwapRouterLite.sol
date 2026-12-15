// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Trimmed Uniswap V3 SwapRouter02 (IV3SwapRouter) interface: ElectroSwap's V3 router at
/// 0x5A3AB7e9f405250B36e7e0a4654c1052EADC1F07. SwapRouter02's ExactInputSingleParams has no
/// deadline field (unlike the original V3 SwapRouter), so callers enforce their own deadline.
interface IV3SwapRouterLite {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function WETH9() external view returns (address);

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}
