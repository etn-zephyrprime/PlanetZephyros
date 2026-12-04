// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Test double for a Uniswap-V2-style router used by ArgusV2 split tests. Pays out
/// `rate` units of the path's last token per unit of input, from its own pre-funded balance.
/// Honours amountOutMin, so slippage failures can be exercised.
contract MockUniswapV2Router {
    address private immutable _weth;
    uint256 public immutable rate;

    constructor(address weth_, uint256 rate_) {
        _weth = weth_;
        rate = rate_;
    }

    function WETH() external view returns (address) {
        return _weth;
    }

    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable {
        require(block.timestamp <= deadline, "Expired");
        uint256 amountOut = msg.value * rate;
        require(amountOut >= amountOutMin, "Insufficient output amount");
        require(IERC20(path[path.length - 1]).transfer(to, amountOut), "Transfer failed");
    }

    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external {
        require(block.timestamp <= deadline, "Expired");
        require(IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn), "transferFrom failed");
        uint256 amountOut = amountIn * rate;
        require(amountOut >= amountOutMin, "Insufficient output amount");
        require(IERC20(path[path.length - 1]).transfer(to, amountOut), "Transfer failed");
    }
}
