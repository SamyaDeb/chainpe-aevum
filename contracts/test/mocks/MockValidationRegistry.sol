// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IValidationRegistry} from "../../src/interfaces/IValidationRegistry.sol";

/// @notice TEST ONLY. Stand-in for the ERC-8004 ValidationRegistry view ChainPe reads. Mirrors the upstream behaviour found in
/// an unknown requestHash reverts "unknown". The real registry is used in test/erc8004/EscrowRealRegistries.t.sol.
contract MockValidationRegistry is IValidationRegistry {
    struct Status {
        address validator;
        uint256 agentId;
        uint8 response;
        bytes32 responseHash;
        string tag;
        uint256 lastUpdate;
        bool exists;
    }

    mapping(bytes32 => Status) internal _s;

    function set(bytes32 h, address validator, uint256 agentId, uint8 response, bytes32 responseHash, uint256 lastUpdate)
        external
    {
        _s[h] = Status(validator, agentId, response, responseHash, "chainpe.research.v1", lastUpdate, true);
    }

    function getValidationStatus(bytes32 h)
        external
        view
        returns (address, uint256, uint8, bytes32, string memory, uint256)
    {
        Status storage s = _s[h];
        require(s.exists, "unknown");
        return (s.validator, s.agentId, s.response, s.responseHash, s.tag, s.lastUpdate);
    }
}
