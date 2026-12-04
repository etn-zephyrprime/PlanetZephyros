// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../ArgusV2.sol";

/// @dev Upgrade-safety test double: appends one variable after ArgusV2's storage gap.
contract ArgusV2Upgraded is ArgusV2 {
    uint256 public newVar;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function setNewVar(uint256 v) external onlyOwner {
        newVar = v;
    }

    function initializeV2() external reinitializer(2) {}
}
