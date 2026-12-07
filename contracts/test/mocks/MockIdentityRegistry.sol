// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {ITestIdentity} from "../utils/ITestIdentity.sol";

/// @notice TEST ONLY. Minimal stand-in for the ERC-8004 IdentityRegistry until the upstream registries land.
///         Implements the IIdentityRegistry subset plus setters. Mirrors the upstream rules ChainPe relies on:
///         the agentWallet starts as the owner and is cleared on transfer.
contract MockIdentityRegistry is IIdentityRegistry, ITestIdentity {
    uint256 public nextId = 1;
    mapping(uint256 => address) internal _owner;
    mapping(uint256 => address) internal _wallet;
    mapping(uint256 => string) internal _uri;
    mapping(uint256 => mapping(address => bool)) public operator;

    function registry() external view returns (IIdentityRegistry) {
        return this;
    }

    function register(address owner, string calldata uri) external returns (uint256 id) {
        id = nextId++;
        _owner[id] = owner;
        _wallet[id] = owner;
        _uri[id] = uri;
    }

    function setAgentWallet(uint256 id, address wallet) external {
        _wallet[id] = wallet;
    }

    function setOperator(uint256 id, address op, bool ok) external {
        operator[id][op] = ok;
    }

    function transfer(uint256 id, address to) external {
        _owner[id] = to;
        _wallet[id] = address(0); // upstream clears the agentWallet on transfer
    }

    function ownerOf(uint256 id) external view returns (address) {
        return _owner[id];
    }

    function isAuthorizedOrOwner(address spender, uint256 id) external view returns (bool) {
        return spender != address(0) && (spender == _owner[id] || operator[id][spender]);
    }

    function getAgentWallet(uint256 id) external view returns (address) {
        return _wallet[id];
    }

    function tokenURI(uint256 id) external view returns (string memory) {
        return _uri[id];
    }
}
