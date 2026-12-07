// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentPaymentEscrow} from "../../src/AgentPaymentEscrow.sol";
import {ChainPeTypes} from "../../src/ChainPeTypes.sol";
import "../../src/ChainPeErrors.sol" as E;
import {IValidationRegistry} from "../../src/interfaces/IValidationRegistry.sol";
import {EscrowFixture} from "../utils/EscrowFixture.sol";
import {ITestIdentity} from "../utils/ITestIdentity.sol";
import {RealIdentityDriver} from "../utils/RealIdentityDriver.sol";
import {IErc8004Reputation, IErc8004Validation} from "../utils/Erc8004.sol";

/// against the real upstream ERC-8004 Identity + Validation + Reputation registries: the flow end to end
/// (validationRequest by the provider owner -> submitCompletion -> validationResponse -> releaseWithValidation), and the client named
/// by FeedbackEligible can give feedback while the provider cannot.
contract EscrowRealRegistriesTest is EscrowFixture {
    RealIdentityDriver internal driver;
    IErc8004Validation internal realVr;
    IErc8004Reputation internal rep;

    function _newIdentity() internal override returns (ITestIdentity) {
        driver = new RealIdentityDriver();
        return driver;
    }

    function setUp() public override {
        super.setUp(); // escrow with the mock validation registry
        (, address reputation, address validation) = driver.regs();
        realVr = IErc8004Validation(validation);
        rep = IErc8004Reputation(reputation);
        esc = new AgentPaymentEscrow(IERC20(address(token)), sr, id.registry(), IValidationRegistry(validation));
        esc.grantRole(esc.ARBITER_ROLE(), arbiter);
    }

    function test_ValidationReleaseEndToEnd() public {
        bytes32 pid = _fund(_eIntentFor(validated, "e2e"));
        bytes32 ev = keccak256("evidence bundle");
        bytes32 h = esc.validationRequestHashFor(pid, ev);

        // the provider (agent owner) requests validation; the escrow sees "requested, no answer" and refuses
        vm.prank(providerOwner);
        realVr.validationRequest(validator, providerAgent, "ipfs://req", h);
        vm.prank(payTo);
        esc.submitCompletion(pid, ev, "ipfs://ev", h);
        vm.warp(block.timestamp + 600);
        vm.expectRevert(abi.encodeWithSelector(E.ValidationNotSatisfied.selector, h));
        esc.releaseWithValidation(pid);

        // a low answer is not enough; the validator raises it; release works
        vm.prank(validator);
        realVr.validationResponse(h, MIN_SCORE - 1, "ipfs://resp", keccak256("r1"), "chainpe.research.v1");
        vm.expectRevert(abi.encodeWithSelector(E.ValidationNotSatisfied.selector, h));
        esc.releaseWithValidation(pid);
        vm.prank(validator);
        realVr.validationResponse(h, 95, "ipfs://resp", keccak256("r2"), "chainpe.research.v1");
        esc.releaseWithValidation(pid);
        assertEq(uint8(esc.getEscrow(pid).status), uint8(AgentPaymentEscrow.Status.RELEASED));
        assertEq(token.balanceOf(payTo), PRICE);

        // FeedbackEligible client = the payer agent's wallet: it may rate the provider; the provider may not rate itself
        vm.prank(payerWallet);
        rep.giveFeedback(providerAgent, 90, 0, "research", "cp:0x01", "https://provider.example/research", "", bytes32(0));
        assertEq(rep.getLastIndex(providerAgent, payerWallet), 1);
        vm.prank(providerOwner);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        rep.giveFeedback(providerAgent, 100, 0, "research", "cp:0x01", "", "", bytes32(0));
    }

    /// An unrequested hash makes the upstream registry revert "unknown"; the escrow turns that into ValidationNotSatisfied.
    function test_UnknownRequestHash() public {
        bytes32 pid = _fund(_eIntentFor(validated, "unknown"));
        bytes32 ev = keccak256("ev");
        bytes32 h = esc.validationRequestHashFor(pid, ev);
        vm.prank(payTo);
        esc.submitCompletion(pid, ev, "", h);
        vm.warp(block.timestamp + 600);
        vm.expectRevert(abi.encodeWithSelector(E.ValidationNotSatisfied.selector, h));
        esc.releaseWithValidation(pid);
    }

    /// A consumer who is not the payer, with an identity id that does not exist upstream: the payer short-circuit keeps the
    /// payer working, and anyone else gets the registry's ERC721NonexistentToken (drift D-2) instead of NotConsumer.
    /// an agent id that does not exist can no longer be funded (the upstream ERC721NonexistentToken inside
    /// isAuthorizedOrOwner is caught and reported as PayerAgentMismatch), so confirmCompletion never meets one.
    function test_UnknownPayerAgentId() public {
        ChainPeTypes.PaymentIntent memory i = _eIntent("ghost");
        i.payerAgentId = 999;
        _expectFundRevertReal(i, abi.encodeWithSelector(E.PayerAgentMismatch.selector, payer, uint256(999)));
    }

    function _expectFundRevertReal(ChainPeTypes.PaymentIntent memory i, bytes memory err) internal {
        bytes memory s = _eSig(i);
        vm.prank(relayer);
        vm.expectRevert(err);
        esc.fundWithAuthorization(i, s);
    }
}
