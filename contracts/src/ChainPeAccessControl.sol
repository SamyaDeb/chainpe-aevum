// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title ChainPeAccessControl
/// @notice AccessControl with the ChainPe rules (CONTRACT_SPECIFICATION.md §0): the deployer gets DEFAULT_ADMIN_ROLE and
///         PAUSER_ROLE, and DEFAULT_ADMIN_ROLE can never be renounced (an admin can only be replaced by grant + revoke).
abstract contract ChainPeAccessControl is AccessControl {
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    error CannotRenounceAdmin();

    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    function renounceRole(bytes32 role, address callerConfirmation) public virtual override {
        if (role == DEFAULT_ADMIN_ROLE) revert CannotRenounceAdmin();
        super.renounceRole(role, callerConfirmation);
    }
}
