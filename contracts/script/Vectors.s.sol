// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../src/interfaces/IValidationRegistry.sol";
import {MockFiatToken} from "../test/mocks/MockFiatToken.sol";
import {MockIdentityRegistry} from "../test/mocks/MockIdentityRegistry.sol";
import {MockValidationRegistry} from "../test/mocks/MockValidationRegistry.sol";

/// Golden vectors: 20 payment intents (incl. edge values) hashed by the real ChainPePayment.hashIntent, the
/// tUSD8-style EIP-3009 ReceiveWithAuthorization digest (nonce = intent hash), and the request id of §1.2.
/// adds the escrow domain: the same intents hashed by AgentPaymentEscrow.hashIntent, their EIP-3009 digest (to = escrow),
/// and the validation request hash.
/// Local only, nothing is broadcast:
///   forge script script/Vectors.s.sol            (writes ../packages/shared/test/vectors.json)
contract Vectors is Script {
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    ChainPePayment internal pay;
    AgentPaymentEscrow internal esc;
    MockFiatToken internal token;

    function run() external {
        vm.chainId(31337);
        token = new MockFiatToken();
        MockIdentityRegistry id = new MockIdentityRegistry();
        ServiceRegistry sr = new ServiceRegistry(IIdentityRegistry(address(id)), address(token));
        pay = new ChainPePayment(IERC20(address(token)), sr, IIdentityRegistry(address(id)));
        // deployed after ChainPePayment so the addresses (and every existing hash) stay the same
        esc = new AgentPaymentEscrow(
            IERC20(address(token)), sr, IIdentityRegistry(address(id)), IValidationRegistry(address(new MockValidationRegistry()))
        );

        ChainPeTypes.PaymentIntent[20] memory v = _intents();
        string memory items;
        for (uint256 k = 0; k < 20; ++k) {
            items = string.concat(items, k == 0 ? "" : ",\n    ", _vector(k, v[k]));
        }
        string memory json = string.concat(
            "{\n \"description\": \"Golden vectors from contracts/script/Vectors.s.sol (escrow domain). Do not edit by hand.\",\n",
            "  \"chainId\": ",
            vm.toString(block.chainid),
            ",\n  \"chainPePayment\": \"",
            vm.toString(address(pay)),
            "\",\n  \"agentPaymentEscrow\": \"",
            vm.toString(address(esc)),
            "\",\n  \"token\": { \"address\": \"",
            vm.toString(address(token)),
            "\", \"name\": \"tUSD8\", \"version\": \"2\", \"domainSeparator\": \"",
            vm.toString(token.DOMAIN_SEPARATOR()),
            "\" },\n  \"paymentIntentTypehash\": \"",
            vm.toString(ChainPeTypes.PAYMENT_INTENT_TYPEHASH),
            "\",\n  \"vectors\": [\n    ",
            items,
            "\n  ]\n}\n"
        );
        vm.writeFile("../packages/shared/test/vectors.json", json);
    }

    function _vector(uint256 k, ChainPeTypes.PaymentIntent memory i) internal view returns (string memory) {
        bytes32 intentHash = pay.hashIntent(i);
        bytes32 structHash = keccak256(
            abi.encode(RECEIVE_TYPEHASH, i.payer, address(pay), i.amount, i.validAfter, i.validBefore, intentHash)
        );
        bytes32 receiveDigest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        bytes32 clientNonce = keccak256(abi.encode("clientNonce", k));
        bytes32 requestId = keccak256(
            abi.encode(
                "chainpe.request.v1", block.chainid, i.payerAgentId, i.payeeAgentId, i.serviceId, i.payer, clientNonce
            )
        );
        string memory intent = string.concat(
            "{ \"requestId\": \"",
            vm.toString(i.requestId),
            "\", \"payerAgentId\": \"",
            vm.toString(i.payerAgentId),
            "\", \"payeeAgentId\": \"",
            vm.toString(i.payeeAgentId),
            "\", \"serviceId\": \"",
            vm.toString(i.serviceId),
            "\", \"payer\": \"",
            vm.toString(i.payer),
            "\", \"payTo\": \"",
            vm.toString(i.payTo)
        );
        intent = string.concat(
            intent,
            "\", \"amount\": \"",
            vm.toString(i.amount),
            "\", \"mode\": ",
            vm.toString(uint256(uint8(i.mode))),
            ", \"validAfter\": \"",
            vm.toString(uint256(i.validAfter)),
            "\", \"validBefore\": \"",
            vm.toString(uint256(i.validBefore)),
            "\", \"salt\": \"",
            vm.toString(i.salt),
            "\" }"
        );
        return string.concat(
            "{ \"name\": \"v",
            vm.toString(k),
            "\", \"intent\": ",
            intent,
            ", \"intentHash\": \"",
            vm.toString(intentHash),
            "\", \"receiveWithAuthorizationDigest\": \"",
            vm.toString(receiveDigest),
            "\", \"clientNonce\": \"",
            vm.toString(clientNonce),
            "\", \"requestIdFromClientNonce\": \"",
            vm.toString(requestId),
            "\", ",
            _escrowFields(k, i),
            " }"
        );
    }

    /// The escrow domain for the same intent: hash, EIP-3009 digest with to = escrow, and the validation request hash
    /// for evidenceHash = keccak256(abi.encode("evidence", k)).
    function _escrowFields(uint256 k, ChainPeTypes.PaymentIntent memory i) internal view returns (string memory) {
        bytes32 h = esc.hashIntent(i);
        bytes32 structHash =
            keccak256(abi.encode(RECEIVE_TYPEHASH, i.payer, address(esc), i.amount, i.validAfter, i.validBefore, h));
        bytes32 evidenceHash = keccak256(abi.encode("evidence", k));
        return string.concat(
            "\"escrowIntentHash\": \"",
            vm.toString(h),
            "\", \"escrowReceiveWithAuthorizationDigest\": \"",
            vm.toString(keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash))),
            "\", \"evidenceHash\": \"",
            vm.toString(evidenceHash),
            "\", \"validationRequestHash\": \"",
            vm.toString(esc.validationRequestHashFor(h, evidenceHash)),
            "\""
        );
    }

    function _base(uint256 k) internal pure returns (ChainPeTypes.PaymentIntent memory) {
        return ChainPeTypes.PaymentIntent({
            requestId: keccak256(abi.encode("request", k)),
            payerAgentId: 3,
            payeeAgentId: 7,
            serviceId: keccak256(abi.encode(uint256(7), keccak256("research"))),
            payer: address(0x1111111111111111111111111111111111111111),
            payTo: address(0x2222222222222222222222222222222222222222),
            amount: 50_000,
            mode: ChainPeTypes.Mode.DIRECT,
            validAfter: 1_800_000_000,
            validBefore: 1_800_000_600,
            salt: keccak256(abi.encode("salt", k))
        });
    }

    function _intents() internal pure returns (ChainPeTypes.PaymentIntent[20] memory v) {
        for (uint256 k = 0; k < 20; ++k) {
            v[k] = _base(k);
        }
        v[1].mode = ChainPeTypes.Mode.ESCROW;
        v[1].amount = 500_000; // the 0.5 tUSD8 demo job
        v[2].amount = 1; // smallest amount
        v[3].amount = type(uint256).max; // largest amount
        v[4].payerAgentId = 0; // payer without identity
        v[5].payerAgentId = type(uint256).max;
        v[5].payeeAgentId = type(uint256).max;
        v[6].requestId = bytes32(0);
        v[6].salt = bytes32(0);
        v[6].serviceId = bytes32(0);
        v[7].requestId = bytes32(type(uint256).max);
        v[7].salt = bytes32(type(uint256).max);
        v[7].serviceId = bytes32(type(uint256).max);
        v[8].validAfter = 0;
        v[8].validBefore = type(uint64).max; // uint64 extremes
        v[9].validAfter = type(uint64).max - 1;
        v[9].validBefore = type(uint64).max;
        v[10].payer = address(0);
        v[10].payTo = address(0);
        v[11].payer = address(type(uint160).max);
        v[11].payTo = address(type(uint160).max);
        v[12].payer = address(0x000000000000000000000000000000000000dEaD); // mixed-case checksum
        v[12].payTo = address(uint160(uint256(keccak256("mixed-case"))));
        v[13].validBefore = 1_800_000_000 + 7 days; // the maximum on-chain lifetime
        v[14].amount = 2 ** 128;
        v[15].payeeAgentId = 0; // rejected on-chain (ZeroPayeeAgent), but still hashes
        v[16].mode = ChainPeTypes.Mode.ESCROW;
        v[16].payerAgentId = 0;
        v[17].amount = 1_000_000; // 1 tUSD8
        v[17].validAfter = 1;
        v[17].validBefore = 2;
        v[18].amount = 123_456_789;
        v[18].payerAgentId = 2 ** 64;
        v[19].requestId = keccak256("collide-with-v0?"); // only requestId differs from v0's shape
        v[19].salt = v[0].salt;
    }
}
