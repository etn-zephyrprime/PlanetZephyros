// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "../interfaces/IV3SwapRouterLite.sol";

/// @dev Test double for SwapRouter02's exactInputSingle. Pays `rate` units of tokenOut per unit in,
/// from its own pre-funded balance. Accepts msg.value in place of WETH9 (as SwapRouter02 does),
/// honours amountOutMinimum, and can be switched to always revert to exercise route rollback.
contract MockV3SwapRouter {
    address public immutable WETH9;
    uint256 public immutable rate;
    bool public broken;
    uint24 public lastFee;

    constructor(address weth9_, uint256 rate_) {
        WETH9 = weth9_;
        rate = rate_;
    }

    function setBroken(bool b) external {
        broken = b;
    }

    function exactInputSingle(IV3SwapRouterLite.ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 amountOut)
    {
        require(!broken, "Pool broken");
        if (msg.value > 0) {
            require(p.tokenIn == WETH9 && msg.value == p.amountIn, "Bad native input");
        } else {
            require(IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn), "transferFrom failed");
        }
        lastFee = p.fee;
        amountOut = p.amountIn * rate;
        require(amountOut >= p.amountOutMinimum, "Too little received");
        require(IERC20(p.tokenOut).transfer(p.recipient, amountOut), "Transfer failed");
    }
}
