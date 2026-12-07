// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The subset of the ERC-8004 IdentityRegistry that ChainPe calls (CONTRACT_SPECIFICATION.md §7).
///         Compatibility with the pinned upstream code is checked in T-021.
interface IIdentityRegistry {
    function ownerOf(uint256 agentId) external view returns (address);
    function isAuthorizedOrOwner(address spender, uint256 agentId) external view returns (bool);
    function getAgentWallet(uint256 agentId) external view returns (address);
    function tokenURI(uint256 agentId) external view returns (string memory);
}
