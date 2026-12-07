// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ChainPePaymentTest} from "../ChainPePayment.t.sol";
import {ChainPePaymentInvariantTest} from "../ChainPePaymentInvariant.t.sol";
import {ServiceRegistryTest} from "../ServiceRegistry.t.sol";
import {AgentPaymentEscrowTest} from "../AgentPaymentEscrow.t.sol";
import {AgentPaymentEscrowInvariantTest} from "../AgentPaymentEscrowInvariant.t.sol";
import {PaymentPolicyTest} from "../PaymentPolicy.t.sol";
import {PaymentPolicyRefundsTest} from "../PaymentPolicyRefunds.t.sol";
import {PaymentPolicyInvariantTest} from "../PaymentPolicyInvariant.t.sol";
import {PaymentPolicy} from "../../src/PaymentPolicy.sol";
import {ITestIdentity} from "../utils/ITestIdentity.sol";
import {RealIdentityDriver} from "../utils/RealIdentityDriver.sol";

// the full ServiceRegistry, ChainPePayment, AgentPaymentEscrow and PaymentPolicy suites (unit + invariant), re-run against the real upstream ERC-8004
// IdentityRegistry (deployed behind its UUPS proxy with the upstream bootstrap) instead of MockIdentityRegistry.

contract ServiceRegistryRealIdentityTest is ServiceRegistryTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract ChainPePaymentRealIdentityTest is ChainPePaymentTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract ChainPePaymentInvariantRealIdentityTest is ChainPePaymentInvariantTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract AgentPaymentEscrowRealIdentityTest is AgentPaymentEscrowTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract AgentPaymentEscrowInvariantRealIdentityTest is AgentPaymentEscrowInvariantTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract PaymentPolicyRealIdentityTest is PaymentPolicyTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }

    /// Upstream reverts for an agent id that was never minted (drift D-2), before ChainPe's NotAgentOperator.
    function test_SCPOL47_unknownAgentIdRevertsUpstream() public {
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.agentId = 9_999;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSignature("ERC721NonexistentToken(uint256)", uint256(9_999)));
        pol.createSession(makeAddr("k"), c);
    }
}

contract PaymentPolicyRefundsRealIdentityTest is PaymentPolicyRefundsTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}

contract PaymentPolicyInvariantRealIdentityTest is PaymentPolicyInvariantTest {
    function _newIdentity() internal override returns (ITestIdentity) {
        return new RealIdentityDriver();
    }
}
