// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Errors shared by ChainPePayment and AgentPaymentEscrow (CONTRACT_SPECIFICATION.md §3). File-level so both contracts
// (and the generated ABIs) use the same selectors.

error WrongMode();
error IntentNotYetValid(uint64 validAfter);
error IntentExpired(uint64 validBefore);
error IntentLifetimeTooLong();
error ZeroAmount();
error ZeroPayeeAgent();
error PayerMismatch(address expected, address actual);
error ServiceInactive(bytes32 serviceId);
error ServiceModeNotAccepted(bytes32 serviceId, uint8 mode);
error PayToMismatch(address expected, address actual);
error PayeeAgentMismatch(uint256 expected, uint256 actual);
error PriceMismatch(uint256 expected, uint256 actual);
error RequestAlreadyPaid(address payer, uint256 payerAgentId, bytes32 requestId, bytes32 paymentId);
error PaymentAlreadyExists(bytes32 paymentId);
error PayerAgentMismatch(address payer, uint256 payerAgentId); // T-211
error PolicyContractAlreadySet(address policy); // T-211
error PaymentNotFound(bytes32 paymentId);
error NotConsumer(address caller);
error NotProvider(address caller);
error RefundExceedsPayment(uint256 remaining);
error AlreadyConfirmed();
error InvalidState(uint8 current);
error TooEarly(uint64 at);
error TooLate(uint64 at);
error ValidationNotSatisfied(bytes32 requestHash);
error InvalidBps(uint16 bps);
error ArbiterOnly();
