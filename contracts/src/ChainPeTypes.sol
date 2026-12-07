// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title ChainPeTypes
/// @notice Shared payment-intent types (CONTRACT_SPECIFICATION.md §1).
library ChainPeTypes {
    enum Mode {
        DIRECT, // 0 -> ChainPePayment
        ESCROW // 1 -> AgentPaymentEscrow
    }

    /// Signed by the payer (indirectly, via the EIP-3009 nonce or a PaymentPolicy session signature).
    struct PaymentIntent {
        bytes32 requestId; // unique service-request id (spec §1.2)
        uint256 payerAgentId; // ERC-8004 id of the paying agent; 0 = payer has no identity
        uint256 payeeAgentId; // ERC-8004 id of the provider agent (required, != 0)
        bytes32 serviceId; // ServiceRegistry id
        address payer; // token holder: EOA or the PaymentPolicy contract
        address payTo; // must equal ServiceRegistry.getService(serviceId).payTo
        uint256 amount; // atomic token units; must equal the service price
        Mode mode; // DIRECT or ESCROW
        uint64 validAfter; // unix seconds
        uint64 validBefore; // unix seconds; intent expiry
        bytes32 salt; // random 32 bytes
    }

    bytes32 internal constant PAYMENT_INTENT_TYPEHASH = keccak256(
        "PaymentIntent(bytes32 requestId,uint256 payerAgentId,uint256 payeeAgentId,bytes32 serviceId,address payer,address payTo,uint256 amount,uint8 mode,uint64 validAfter,uint64 validBefore,bytes32 salt)"
    );

    /// On-chain upper bound of validBefore - validAfter (the SDK uses 10 min, max 1 h off-chain).
    uint256 internal constant MAX_INTENT_LIFETIME = 7 days;

    /// Duplicate-payment key (T-210): a requestId is unique per (payer, payerAgentId), not globally, so nobody can burn another
    /// payer's quoted requestId by paying it first. payerAgentId is part of the key because every PaymentPolicy payment has
    /// payer = the policy contract; its sessions are bound to an agent only that agent's owner/operators can bind.
    function requestKey(address payer, uint256 payerAgentId, bytes32 requestId) internal pure returns (bytes32) {
        return keccak256(abi.encode(payer, payerAgentId, requestId));
    }

    /// EIP-712 struct hash of an intent (the domain is applied by the receiving contract).
    function structHash(PaymentIntent calldata i) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                PAYMENT_INTENT_TYPEHASH,
                i.requestId,
                i.payerAgentId,
                i.payeeAgentId,
                i.serviceId,
                i.payer,
                i.payTo,
                i.amount,
                uint8(i.mode),
                i.validAfter,
                i.validBefore,
                i.salt
            )
        );
    }
}
