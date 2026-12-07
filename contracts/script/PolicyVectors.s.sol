// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {PaymentPolicy} from "../src/PaymentPolicy.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {TrustScoreRegistry} from "../src/TrustScoreRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IValidationRegistry} from "../src/interfaces/IValidationRegistry.sol";
import {MockFiatToken} from "../test/mocks/MockFiatToken.sol";
import {MockIdentityRegistry} from "../test/mocks/MockIdentityRegistry.sol";
import {MockValidationRegistry} from "../test/mocks/MockValidationRegistry.sol";

/// Golden vectors for the PaymentPolicy EIP-712 types: Spend, OwnerApproval and ConsumerAction digests from the real
/// PaymentPolicy (domain {name "ChainPePaymentPolicy", version "1", chainId, verifyingContract}), with edge values, and the
/// ConsumerAction dataHash rules. packages/shared/test/policy.test.ts recomputes every hash.
/// Local only, nothing is broadcast:
///   forge script script/PolicyVectors.s.sol      (writes ../packages/shared/test/policy-vectors.json)
contract PolicyVectors is Script {
    PaymentPolicy internal pol;

    function run() external {
        vm.chainId(31337);
        MockFiatToken token = new MockFiatToken();
        MockIdentityRegistry id = new MockIdentityRegistry();
        ServiceRegistry sr = new ServiceRegistry(IIdentityRegistry(address(id)), address(token));
        ChainPePayment pay = new ChainPePayment(IERC20(address(token)), sr, IIdentityRegistry(address(id)));
        AgentPaymentEscrow esc = new AgentPaymentEscrow(
            IERC20(address(token)),
            sr,
            IIdentityRegistry(address(id)),
            IValidationRegistry(address(new MockValidationRegistry()))
        );
        TrustScoreRegistry tsr = new TrustScoreRegistry();
        pol = new PaymentPolicy(IERC20(address(token)), pay, esc, sr, tsr, IIdentityRegistry(address(id)));

        string memory items;
        for (uint256 k = 0; k < 12; ++k) {
            items = string.concat(items, k == 0 ? "" : ",\n    ", _vector(k, k % 2 == 0 ? address(pay) : address(esc)));
        }
        (, string memory name, string memory version,,,,) = pol.eip712Domain();
        string memory json = string.concat(
            "{\n \"description\": \"Golden vectors from contracts/script/PolicyVectors.s.sol. Do not edit by hand.\",\n",
            "  \"chainId\": ",
            vm.toString(block.chainid),
            ",\n  \"paymentPolicy\": \"",
            vm.toString(address(pol)),
            "\",\n  \"chainPePayment\": \"",
            vm.toString(address(pay)),
            "\",\n  \"agentPaymentEscrow\": \"",
            vm.toString(address(esc)),
            "\",\n  \"domain\": { \"name\": \"",
            name,
            "\", \"version\": \"",
            version,
            "\" },\n  \"typehashes\": { \"spend\": \"",
            vm.toString(pol.SPEND_TYPEHASH()),
            "\", \"ownerApproval\": \"",
            vm.toString(pol.APPROVAL_TYPEHASH()),
            "\", \"consumerAction\": \"",
            vm.toString(pol.CONSUMER_ACTION_TYPEHASH()),
            "\" },\n  \"vectors\": [\n    ",
            items,
            "\n  ]\n}\n"
        );
        vm.writeFile("../packages/shared/test/policy-vectors.json", json);
    }

    function _addr(uint256 k, string memory tag) internal pure returns (address) {
        if (k == 1) return address(0);
        if (k == 3) return address(type(uint160).max);
        return address(uint160(uint256(keccak256(abi.encode(tag, k)))));
    }

    struct V {
        address sessionKey;
        address owner;
        bytes32 intentHash;
        address target;
        uint256 deadline;
    }

    function _vector(uint256 k, address target) internal view returns (string memory) {
        V memory v;
        v.sessionKey = _addr(k, "session");
        v.owner = _addr(k + 1, "owner");
        v.intentHash = k == 5 ? bytes32(0) : k == 7 ? bytes32(type(uint256).max) : keccak256(abi.encode("intent", k));
        v.target = target;
        v.deadline = k == 1 ? 0 : k == 9 ? type(uint256).max : 1_800_000_000 + k * 300;
        return string.concat(_head(k, v), _actions(k, v), " }");
    }

    function _head(uint256 k, V memory v) internal view returns (string memory) {
        return string.concat(
            string.concat(
                "{ \"name\": \"p",
                vm.toString(k),
                "\", \"sessionKey\": \"",
                vm.toString(v.sessionKey),
                "\", \"owner\": \"",
                vm.toString(v.owner),
                "\", \"intentHash\": \"",
                vm.toString(v.intentHash)
            ),
            "\", \"target\": \"",
            vm.toString(v.target),
            "\", \"deadline\": \"",
            vm.toString(v.deadline),
            "\", \"spendDigest\": \"",
            vm.toString(pol.hashSpend(v.sessionKey, v.intentHash, v.target, v.deadline)),
            "\", \"ownerApprovalDigest\": \"",
            vm.toString(pol.hashOwnerApproval(v.owner, v.sessionKey, v.intentHash, v.deadline)),
            "\""
        );
    }

    /// The three ConsumerActions for paymentId = intentHash, with the B.6 dataHash rules.
    function _actions(uint256 k, V memory v) internal view returns (string memory out) {
        string memory reasonURI = k == 4 ? "" : string.concat("ipfs://reason-", vm.toString(k));
        bytes32 reasonHash = keccak256(abi.encode("reason", k));
        bytes32 disputeData = keccak256(abi.encode(reasonHash, keccak256(bytes(reasonURI))));
        out = _kv(
            ", ", "confirmEscrowDigest", pol.hashConsumerAction(v.sessionKey, v.intentHash, 1, bytes32(0), v.deadline)
        );
        out = string.concat(out, _kv(", ", "reasonHash", reasonHash), ", \"reasonURI\": \"", reasonURI, "\"");
        out = string.concat(out, _kv(", ", "disputeDataHash", disputeData));
        out = string.concat(
            out,
            _kv(
                ", ",
                "disputeEscrowDigest",
                pol.hashConsumerAction(v.sessionKey, v.intentHash, 2, disputeData, v.deadline)
            )
        );
        out = string.concat(out, _direct(k, v));
    }

    function _direct(uint256 k, V memory v) internal view returns (string memory) {
        uint8 outcome = uint8(1 + (k % 2)); // SATISFIED / UNSATISFIED
        bytes32 d = pol.hashConsumerAction(v.sessionKey, v.intentHash, 3, bytes32(uint256(outcome)), v.deadline);
        return string.concat(", \"outcome\": ", vm.toString(uint256(outcome)), _kv(", ", "confirmDirectDigest", d));
    }

    function _kv(string memory sep, string memory key, bytes32 value) internal pure returns (string memory) {
        return string.concat(sep, "\"", key, "\": \"", vm.toString(value), "\"");
    }
}
