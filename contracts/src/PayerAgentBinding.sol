// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ChainPeAccessControl} from "./ChainPeAccessControl.sol";
import "./ChainPeErrors.sol" as E;
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";

/// @title PayerAgentBinding
/// @notice T-211 (CONTRACT_SPECIFICATION.md §1.3): a non-zero `payerAgentId` must belong to the payer, so a payer cannot attribute a
///         payment to someone else's agent and poison the trust graph. PaymentPolicy is the one exception: every policy payment has
///         `payer = the policy` and the policy binds the agent itself (createSession requires isAuthorizedOrOwner). The policy is
///         deployed after the payment contracts, so the admin sets it exactly once.
abstract contract PayerAgentBinding is ChainPeAccessControl {
    /// The PaymentPolicy trusted to pay for any agent it has bound (0 until set; set once).
    address public policyContract;

    event PolicyContractSet(address indexed policy);

    /// Admin, once. `policy` must be wired to this contract (its payment()/escrow() getter), else ConfigMismatch.
    function setPolicyContract(address policy) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (policyContract != address(0)) revert E.PolicyContractAlreadySet(policyContract);
        if (policy == address(0) || !_policyPointsHere(policy)) _revertConfigMismatch();
        policyContract = policy;
        emit PolicyContractSet(policy);
    }

    function _identity() internal view virtual returns (IIdentityRegistry);

    /// True when `policy` names this contract as its target (PaymentPolicy.payment() / .escrow()).
    function _policyPointsHere(address policy) internal view virtual returns (bool);

    function _revertConfigMismatch() internal pure virtual;

    /// payerAgentId == 0, the trusted policy, the agent's wallet, or its owner/operator; else PayerAgentMismatch. An agent id that does
    /// not exist (upstream isAuthorizedOrOwner reverts) is a mismatch too.
    function _checkPayerAgent(address payer, uint256 payerAgentId) internal view {
        if (payerAgentId == 0) return;
        address policy = policyContract;
        if (policy != address(0) && payer == policy) return;
        IIdentityRegistry id = _identity();
        if (id.getAgentWallet(payerAgentId) == payer) return;
        try id.isAuthorizedOrOwner(payer, payerAgentId) returns (bool ok) {
            if (ok) return;
        } catch {}
        revert E.PayerAgentMismatch(payer, payerAgentId);
    }
}

/// The getters setPolicyContract reads from PaymentPolicy (an interface, so the payment contracts do not import the policy).
interface IPolicyWiring {
    function payment() external view returns (address);
    function escrow() external view returns (address);
}
