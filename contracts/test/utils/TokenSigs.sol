// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockFiatToken} from "../mocks/MockFiatToken.sol";

/// @notice EIP-3009 / EIP-2612 signing helpers for tests.
abstract contract TokenSigs is Test {
    struct Auth {
        address from;
        address to;
        uint256 value;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
    }

    function _digest(MockFiatToken t, bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
    }

    function _authHash(MockFiatToken t, bytes32 typehash, Auth memory a) internal view returns (bytes32) {
        return _digest(t, keccak256(abi.encode(typehash, a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signVrs(uint256 pk, bytes32 digest) internal pure returns (uint8 v, bytes32 r, bytes32 s) {
        return vm.sign(pk, digest);
    }

    function _signReceive(MockFiatToken t, uint256 pk, Auth memory a) internal view returns (bytes memory) {
        return _sign(pk, _authHash(t, t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), a));
    }

    function _signTransfer(MockFiatToken t, uint256 pk, Auth memory a) internal view returns (bytes memory) {
        return _sign(pk, _authHash(t, t.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), a));
    }

    function _cancelDigest(MockFiatToken t, address authorizer, bytes32 nonce) internal view returns (bytes32) {
        return _digest(t, keccak256(abi.encode(t.CANCEL_AUTHORIZATION_TYPEHASH(), authorizer, nonce)));
    }

    function _permitDigest(MockFiatToken t, address owner, address spender, uint256 value, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return _digest(t, keccak256(abi.encode(t.PERMIT_TYPEHASH(), owner, spender, value, nonce, deadline)));
    }
}
