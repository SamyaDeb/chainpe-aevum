// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "../interfaces/IIdentityRegistry.sol";

/// @title M1TestIdentityRegistry -- TEMPORARY, NOT ERC-8004
/// @notice Stand-in identity registry for the first real tUSD8 payment on Aevum (task T-017) only.
///         It is NOT an ERC-8004 registry and NOT compatible with ERC-8004 tooling. It implements just the
///         IIdentityRegistry subset ChainPe calls. The M2 deployment (T-025) replaces it with the unmodified upstream
///         ERC-8004 registries, and every address deployed with it becomes obsolete.
///         Rules: the caller registers itself; agentWallet = owner (no separate payout wallet, no transfers);
///         ids start at 1.
contract M1TestIdentityRegistry is IIdentityRegistry {
    string public constant KIND = "M1TestIdentityRegistry: temporary, non-ERC-8004, replaced in M2";
    uint256 public constant MAX_URI = 256;

    uint256 public agentCount;
    mapping(uint256 => address) internal _owner;
    mapping(uint256 => string) internal _uri;

    event Registered(uint256 indexed agentId, address indexed owner, string agentURI);
    event URIUpdated(uint256 indexed agentId, string agentURI);

    error UnknownAgent(uint256 agentId);
    error NotOwner(uint256 agentId, address caller);
    error InvalidURI();

    function register(string calldata agentURI) external returns (uint256 agentId) {
        if (bytes(agentURI).length > MAX_URI) revert InvalidURI();
        agentId = ++agentCount;
        _owner[agentId] = msg.sender;
        _uri[agentId] = agentURI;
        emit Registered(agentId, msg.sender, agentURI);
    }

    function setAgentURI(uint256 agentId, string calldata agentURI) external {
        if (_owner[agentId] != msg.sender) revert NotOwner(agentId, msg.sender);
        if (bytes(agentURI).length > MAX_URI) revert InvalidURI();
        _uri[agentId] = agentURI;
        emit URIUpdated(agentId, agentURI);
    }

    function ownerOf(uint256 agentId) public view returns (address o) {
        o = _owner[agentId];
        if (o == address(0)) revert UnknownAgent(agentId);
    }

    function isAuthorizedOrOwner(address spender, uint256 agentId) external view returns (bool) {
        return spender != address(0) && _owner[agentId] == spender;
    }

    /// The payout wallet is the owner (address(0) for an unknown id, like an unset wallet).
    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _owner[agentId];
    }

    function tokenURI(uint256 agentId) external view returns (string memory) {
        ownerOf(agentId);
        return _uri[agentId];
    }
}
