// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChainPePayment} from "../../src/ChainPePayment.sol";
import {ChainPeTypes} from "../../src/ChainPeTypes.sol";
import {ServiceRegistry} from "../../src/ServiceRegistry.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {MockFiatToken} from "../mocks/MockFiatToken.sol";
import {MockIdentityRegistry} from "../mocks/MockIdentityRegistry.sol";
import {TokenSigs} from "./TokenSigs.sol";
import {ITestIdentity} from "./ITestIdentity.sol";

/// Shared setup: token + identity mock + ServiceRegistry + ChainPePayment, a payer agent and a provider agent
/// with a 0.05 tUSD8 service that accepts DIRECT and ESCROW.
abstract contract PaymentFixture is TokenSigs {
    uint256 internal constant PRICE = 50_000; // 0.05 tUSD8
    uint256 internal constant T0 = 1_800_000_000;

    MockFiatToken internal token;
    ITestIdentity internal id;
    ServiceRegistry internal sr;
    ChainPePayment internal pay;

    uint256 internal payerPk = 0xA11CE;
    address internal payer;
    address internal payerWallet = makeAddr("payerWallet");
    address internal providerOwner = makeAddr("providerOwner");
    address internal payTo = makeAddr("payTo");
    address internal relayer = makeAddr("relayer");
    address internal stranger = makeAddr("stranger");
    uint256 internal payerAgent;
    uint256 internal providerAgent;
    bytes32 internal serviceId;

    function _deployStack(MockFiatToken t) internal {
        token = t;
        id = _newIdentity();
        sr = new ServiceRegistry(id.registry(), address(token));
        pay = new ChainPePayment(IERC20(address(token)), sr, id.registry());
        payer = vm.addr(payerPk);
        payerAgent = id.register(payer, "https://payer.example/agent.json");
        id.setAgentWallet(payerAgent, payerWallet);
        providerAgent = id.register(providerOwner, "https://provider.example/agent.json");
        id.setAgentWallet(providerAgent, payTo);
        serviceId = _publish("research", PRICE, 3);
        token.mint(payer, 10_000_000);
    }

    /// MockIdentityRegistry by default; the *RealIdentity suites override this with the upstream ERC-8004 registry.
    function _newIdentity() internal virtual returns (ITestIdentity) {
        return new MockIdentityRegistry();
    }

    function setUp() public virtual {
        vm.warp(T0);
        _deployStack(new MockFiatToken());
    }

    function _publish(string memory name, uint256 price, uint8 modes) internal returns (bytes32) {
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: name,
            price: price,
            category: keccak256("research"),
            modes: modes,
            requiredValidator: address(0),
            minValidationScore: 0,
            completionWindow: 600,
            reviewWindow: 120,
            endpoint: "https://provider.example/research",
            metadataURI: "",
            metadataHash: bytes32(0)
        });
        vm.prank(providerOwner);
        return sr.publishService(providerAgent, input);
    }

    function _requestId(bytes32 clientNonce) internal view returns (bytes32) {
        return keccak256(
            abi.encode("chainpe.request.v1", block.chainid, payerAgent, providerAgent, serviceId, payer, clientNonce)
        );
    }

    function _intent(bytes32 clientNonce) internal view returns (ChainPeTypes.PaymentIntent memory) {
        return ChainPeTypes.PaymentIntent({
            requestId: _requestId(clientNonce),
            payerAgentId: payerAgent,
            payeeAgentId: providerAgent,
            serviceId: serviceId,
            payer: payer,
            payTo: payTo,
            amount: PRICE,
            mode: ChainPeTypes.Mode.DIRECT,
            validAfter: uint64(block.timestamp - 1),
            validBefore: uint64(block.timestamp + 600),
            salt: keccak256(abi.encode("salt", clientNonce))
        });
    }

    /// The payer's EIP-3009 ReceiveWithAuthorization for `i`, nonce = hashIntent(i) on `target`.
    function _sigFor(ChainPeTypes.PaymentIntent memory i, ChainPePayment target, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        Auth memory a = Auth(i.payer, address(target), i.amount, i.validAfter, i.validBefore, target.hashIntent(i));
        return _signReceive(token, pk, a);
    }

    function _sig(ChainPeTypes.PaymentIntent memory i) internal view returns (bytes memory) {
        return _sigFor(i, pay, payerPk);
    }

    function _settle(ChainPeTypes.PaymentIntent memory i) internal returns (bytes32) {
        bytes memory s = _sig(i);
        vm.prank(relayer);
        return pay.settleWithAuthorization(i, s);
    }

    /// griefing setup: an attacker EOA with its own agent and a 1-unit service (modes 3) paid to itself, plus tokens.
    function _attackerSetup() internal returns (address attacker, uint256 attackerAgent, bytes32 cheap) {
        attacker = makeAddr("attacker");
        attackerAgent = id.register(attacker, "https://attacker.example/agent.json");
        id.setAgentWallet(attackerAgent, attacker);
        ServiceRegistry.ServiceInput memory input = ServiceRegistry.ServiceInput({
            name: "cheap",
            price: 1,
            category: keccak256("research"),
            modes: 3,
            requiredValidator: address(0),
            minValidationScore: 0,
            completionWindow: 600,
            reviewWindow: 120,
            endpoint: "https://attacker.example/cheap",
            metadataURI: "",
            metadataHash: bytes32(0)
        });
        vm.prank(attacker);
        cheap = sr.publishService(attackerAgent, input);
        token.mint(attacker, 1_000);
    }

    /// The attacker's intent: the victim's requestId, paid by the attacker on the attacker's cheap service.
    function _griefIntent(
        ChainPeTypes.PaymentIntent memory victim,
        address attacker,
        uint256 attackerAgent,
        bytes32 cheap
    ) internal pure returns (ChainPeTypes.PaymentIntent memory a) {
        a = ChainPeTypes.PaymentIntent({
            requestId: victim.requestId,
            payerAgentId: 0,
            payeeAgentId: 0,
            serviceId: bytes32(0),
            payer: address(0),
            payTo: address(0),
            amount: 0,
            mode: victim.mode,
            validAfter: victim.validAfter,
            validBefore: victim.validBefore,
            salt: bytes32(0)
        });
        a.payer = attacker;
        a.payerAgentId = attackerAgent;
        a.payeeAgentId = attackerAgent;
        a.serviceId = cheap;
        a.payTo = attacker;
        a.amount = 1;
        a.salt = keccak256("attacker salt");
    }
}
