// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";

/// @notice TEST ONLY. The identity operations the ServiceRegistry / ChainPePayment / escrow suites need, so the same suites run
/// against MockIdentityRegistry and against the real upstream ERC-8004 IdentityRegistry (RealIdentityDriver).
interface ITestIdentity {
    /// The address ChainPe contracts are constructed with.
    function registry() external view returns (IIdentityRegistry);
    /// Mint an agent to `owner` (agentWallet = owner, as upstream).
    function register(address owner, string calldata uri) external returns (uint256 agentId);
    /// Set the agent's payout wallet (`wallet == 0` clears it).
    function setAgentWallet(uint256 agentId, address wallet) external;
    /// Give `op` operator rights on the agent (`ok == false` removes them).
    function setOperator(uint256 agentId, address op, bool ok) external;
    /// Transfer the agent to `to` (upstream clears the agentWallet).
    function transfer(uint256 agentId, address to) external;
}
