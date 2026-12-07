// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import "../src/ChainPeErrors.sol" as E;

contract TypesHarness {
    function structHash(ChainPeTypes.PaymentIntent calldata i) external pure returns (bytes32) {
        return ChainPeTypes.structHash(i);
    }
}

/// types, constants and shared error selectors.
contract ChainPeTypesTest is Test {
    function test_TypehashEqualsSpecString() public pure {
        // The exact string, typed here independently.
        bytes32 expected = keccak256(
            bytes(
                "PaymentIntent(bytes32 requestId,uint256 payerAgentId,uint256 payeeAgentId,bytes32 serviceId,address payer,address payTo,uint256 amount,uint8 mode,uint64 validAfter,uint64 validBefore,bytes32 salt)"
            )
        );
        assertEq(ChainPeTypes.PAYMENT_INTENT_TYPEHASH, expected);
        // pinned value (cast keccak of the same string); packages/shared asserts the same constant
        assertEq(expected, 0x5030b8610204b1f4eb457f89739d389fd6ec3be6256f634a49fc6394d642d4c5);
    }

    function test_Constants() public pure {
        assertEq(ChainPeTypes.MAX_INTENT_LIFETIME, 7 days);
        assertEq(uint8(ChainPeTypes.Mode.DIRECT), 0);
        assertEq(uint8(ChainPeTypes.Mode.ESCROW), 1);
    }

    function test_StructHashEncodesEveryField() public {
        TypesHarness h = new TypesHarness();
        ChainPeTypes.PaymentIntent memory i = ChainPeTypes.PaymentIntent({
            requestId: bytes32(uint256(1)),
            payerAgentId: 2,
            payeeAgentId: 3,
            serviceId: bytes32(uint256(4)),
            payer: address(5),
            payTo: address(6),
            amount: 7,
            mode: ChainPeTypes.Mode.ESCROW,
            validAfter: 8,
            validBefore: 9,
            salt: bytes32(uint256(10))
        });
        bytes32 manual = keccak256(
            abi.encode(
                ChainPeTypes.PAYMENT_INTENT_TYPEHASH,
                i.requestId,
                i.payerAgentId,
                i.payeeAgentId,
                i.serviceId,
                i.payer,
                i.payTo,
                i.amount,
                uint8(1),
                i.validAfter,
                i.validBefore,
                i.salt
            )
        );
        assertEq(h.structHash(i), manual);
    }

    function test_SharedErrorSelectors() public pure {
        assertEq(E.WrongMode.selector, bytes4(keccak256("WrongMode()")));
        assertEq(E.IntentNotYetValid.selector, bytes4(keccak256("IntentNotYetValid(uint64)")));
        assertEq(E.RequestAlreadyPaid.selector, bytes4(keccak256("RequestAlreadyPaid(address,uint256,bytes32,bytes32)")));
        assertEq(E.ServiceModeNotAccepted.selector, bytes4(keccak256("ServiceModeNotAccepted(bytes32,uint8)")));
        assertEq(E.ArbiterOnly.selector, bytes4(keccak256("ArbiterOnly()")));
    }
}
