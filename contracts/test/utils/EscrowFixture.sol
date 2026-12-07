// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentPaymentEscrow} from "../../src/AgentPaymentEscrow.sol";
import {ChainPeTypes} from "../../src/ChainPeTypes.sol";
import {ServiceRegistry} from "../../src/ServiceRegistry.sol";
import {IValidationRegistry} from "../../src/interfaces/IValidationRegistry.sol";
import {MockValidationRegistry} from "../mocks/MockValidationRegistry.sol";
import {PaymentFixture} from "./PaymentFixture.sol";

/// PaymentFixture + AgentPaymentEscrow (validation registry mock), an arbiter, a validator, and three escrow services:
///   serviceId   "research"  0.05, DIRECT|ESCROW, completion 600 s, review 120 s, no validator
///   validated   "validated" 0.05, ESCROW,        completion 600 s, review 1800 s, validator min score 80 (grace = 600 s)
///   validShort  "valshort"  0.05, ESCROW,        completion 600 s, review 120 s,  validator min score 80 (grace = 120 s)
abstract contract EscrowFixture is PaymentFixture {
    AgentPaymentEscrow internal esc;
    MockValidationRegistry internal vr;
    address internal arbiter = makeAddr("arbiter");
    address internal validator = makeAddr("validator");
    bytes32 internal validated;
    bytes32 internal validShort;

    uint8 internal constant MIN_SCORE = 80;

    function setUp() public virtual override {
        super.setUp();
        _deployEscrow();
    }

    function _deployEscrow() internal {
        vr = new MockValidationRegistry();
        esc = new AgentPaymentEscrow(IERC20(address(token)), sr, id.registry(), IValidationRegistry(address(vr)));
        esc.grantRole(esc.ARBITER_ROLE(), arbiter);
        validated = _publishEscrow("validated", PRICE, 2, validator, MIN_SCORE, 600, 1800);
        validShort = _publishEscrow("valshort", PRICE, 2, validator, MIN_SCORE, 600, 120);
    }

    function _publishEscrow(
        string memory name,
        uint256 price,
        uint8 modes,
        address requiredValidator,
        uint8 minScore,
        uint32 completionWindow,
        uint32 reviewWindow
    ) internal returns (bytes32) {
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: name,
            price: price,
            category: keccak256("research"),
            modes: modes,
            requiredValidator: requiredValidator,
            minValidationScore: minScore,
            completionWindow: completionWindow,
            reviewWindow: reviewWindow,
            endpoint: "https://provider.example/research",
            metadataURI: "",
            metadataHash: bytes32(0)
        });
        vm.prank(providerOwner);
        return sr.publishService(providerAgent, input);
    }

    /// An ESCROW intent for `service` (price from the registry).
    function _eIntentFor(bytes32 service, bytes32 clientNonce) internal view returns (ChainPeTypes.PaymentIntent memory i) {
        i = _intent(clientNonce);
        i.serviceId = service;
        i.requestId = keccak256(
            abi.encode("chainpe.request.v1", block.chainid, payerAgent, providerAgent, service, payer, clientNonce)
        );
        i.amount = sr.getService(service).price;
        i.mode = ChainPeTypes.Mode.ESCROW;
    }

    function _eIntent(bytes32 clientNonce) internal view returns (ChainPeTypes.PaymentIntent memory) {
        return _eIntentFor(serviceId, clientNonce);
    }

    function _eSig(ChainPeTypes.PaymentIntent memory i) internal view returns (bytes memory) {
        Auth memory a = Auth(i.payer, address(esc), i.amount, i.validAfter, i.validBefore, esc.hashIntent(i));
        return _signReceive(token, payerPk, a);
    }

    function _fund(ChainPeTypes.PaymentIntent memory i) internal returns (bytes32) {
        bytes memory s = _eSig(i);
        vm.prank(relayer);
        return esc.fundWithAuthorization(i, s);
    }

    /// Funded + submitted by payTo with a valid evidence hash (and the required validation hash when a validator is set).
    function _submitted(bytes32 service, bytes32 clientNonce) internal returns (bytes32 pid) {
        pid = _fund(_eIntentFor(service, clientNonce));
        bytes32 ev = keccak256(abi.encode("evidence", clientNonce));
        bytes32 vh = esc.validationRequestHashFor(pid, ev);
        vm.prank(payTo);
        esc.submitCompletion(pid, ev, "ipfs://evidence", vh);
    }

    function _disputed(bytes32 clientNonce) internal returns (bytes32 pid) {
        pid = _submitted(serviceId, clientNonce);
        vm.prank(payer);
        esc.dispute(pid, keccak256("reason"), "ipfs://reason");
    }

    function _status(bytes32 pid) internal view returns (AgentPaymentEscrow.Status) {
        return esc.getEscrow(pid).status;
    }
}
