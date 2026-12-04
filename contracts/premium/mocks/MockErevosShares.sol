// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;


/// @dev Stand-in for the real ErevosShares (mainnet-only, 9/9 minted, no testnet deployment —
/// confirmed live via Blockscout) for testing PremiumSubscription's free-access-for-holders check.
/// Open mint for test setup, unlike the real 9-max-supply contract.
/// Has no imports on purpose: OpenZeppelin 5.6's ERC721 pulls in Bytes.sol, which uses MCOPY and
/// won't compile under the London target Remix uses for Electroneum deployments. ArgusV2 only calls balanceOf.
contract MockErevosShares {
    uint256 private _nextTokenId = 1;
    mapping(address => uint256) private _balances;

    function balanceOf(address owner) external view returns (uint256) {
        return _balances[owner];
    }

    function mint(address to) external returns (uint256 tokenId) {
        tokenId = _nextTokenId++;
        _balances[to] += 1;
    }
}
