// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../ArgusV2.sol";

/// @dev Re-entrancy test double. Stores one calldata blob and replays it from receive(), recording
/// whether the nested call succeeded and its revert data, so tests can assert nonReentrant blocks it.
contract ReentrantCaller {
    address public argus;
    bytes public reentryCall;
    bool public reentryOk;
    bytes public reentryData;

    function buy(address _argus, ArgusV2.PeriodClaim[] calldata periods, bytes calldata reentry) external payable {
        argus = _argus;
        reentryCall = reentry;
        ArgusV2(payable(_argus)).purchasePnlPeriods{value: msg.value}(
            address(0),
            address(this),
            periods,
            bytes32(0)
        );
    }

    function refund(address _argus, uint256 amount, bytes calldata reentry) external {
        argus = _argus;
        reentryCall = reentry;
        ArgusV2(payable(_argus)).refundPnlPeriod(address(0), payable(address(this)), amount);
    }

    receive() external payable {
        bytes memory call_ = reentryCall;
        if (call_.length == 0) return;
        reentryCall = "";
        (reentryOk, reentryData) = argus.call(call_);
    }
}
