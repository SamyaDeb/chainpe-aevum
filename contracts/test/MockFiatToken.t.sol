// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockFiatToken, MockHookToken} from "./mocks/MockFiatToken.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {TokenSigs} from "./utils/TokenSigs.sol";

/// Unit tests for the test-only tUSD8 stand-in: every function, both signature overloads, every revert string.
contract MockFiatTokenTest is TokenSigs {
    MockFiatToken internal t;
    uint256 internal alicePk = 0xA11CE;
    address internal alice;
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce);
    event Blacklisted(address indexed account);
    event UnBlacklisted(address indexed account);
    event Pause();
    event Unpause();

    function setUp() public {
        vm.warp(1_800_000_000);
        alice = vm.addr(alicePk);
        t = new MockFiatToken();
        t.mint(alice, 10_000_000);
    }

    function _auth(address to, uint256 value, bytes32 nonce) internal view returns (Auth memory) {
        return Auth(alice, to, value, block.timestamp - 1, block.timestamp + 600, nonce);
    }

    // ------------------------------------------------------------ metadata + domain

    function test_Metadata() public view {
        assertEq(t.name(), "tUSD8");
        assertEq(t.symbol(), "tUSD8");
        assertEq(t.decimals(), 6);
        assertEq(t.version(), "2");
        assertEq(t.currency(), "USD");
        assertEq(t.totalSupply(), 10_000_000);
        assertEq(t.admin(), address(this));
        assertEq(
            t.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
            0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267
        );
        assertEq(
            t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
            0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8
        );
        assertEq(t.CANCEL_AUTHORIZATION_TYPEHASH(), 0x158b0a9edf7a828aad02f63cd515c68ef2f50ba807396f6d12842833a1597429);
        assertEq(t.PERMIT_TYPEHASH(), 0x6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9);
    }

    function test_DomainSeparator_MatchesEip712AndFollowsChainId() public {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("tUSD8"),
                keccak256("2"),
                block.chainid,
                address(t)
            )
        );
        assertEq(t.DOMAIN_SEPARATOR(), expected);
        bytes32 before = t.DOMAIN_SEPARATOR();
        vm.chainId(44005);
        assertTrue(t.DOMAIN_SEPARATOR() != before);
    }

    // ------------------------------------------------------------ admin: mint, blacklist, pause

    function test_Mint() public {
        vm.expectEmit(address(t));
        emit Transfer(address(0), bob, 5);
        t.mint(bob, 5);
        assertEq(t.balanceOf(bob), 5);
        assertEq(t.totalSupply(), 10_000_005);
    }

    function test_Mint_Reverts() public {
        vm.prank(bob);
        vm.expectRevert("MockFiatToken: caller is not the admin");
        t.mint(bob, 1);
        vm.expectRevert("FiatToken: mint to the zero address");
        t.mint(address(0), 1);
        t.blacklist(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.mint(bob, 1);
        t.pause();
        vm.expectRevert("Pausable: paused");
        t.mint(carol, 1);
    }

    function test_Blacklist() public {
        vm.expectEmit(address(t));
        emit Blacklisted(bob);
        t.blacklist(bob);
        assertTrue(t.isBlacklisted(bob));
        vm.expectEmit(address(t));
        emit UnBlacklisted(bob);
        t.unBlacklist(bob);
        assertFalse(t.isBlacklisted(bob));
        vm.startPrank(bob);
        vm.expectRevert("MockFiatToken: caller is not the admin");
        t.blacklist(carol);
        vm.expectRevert("MockFiatToken: caller is not the admin");
        t.unBlacklist(carol);
        vm.stopPrank();
    }

    function test_Pause() public {
        vm.expectEmit(address(t));
        emit Pause();
        t.pause();
        assertTrue(t.paused());
        vm.expectEmit(address(t));
        emit Unpause();
        t.unpause();
        assertFalse(t.paused());
        vm.startPrank(bob);
        vm.expectRevert("MockFiatToken: caller is not the admin");
        t.pause();
        vm.expectRevert("MockFiatToken: caller is not the admin");
        t.unpause();
        vm.stopPrank();
    }

    // ------------------------------------------------------------ ERC-20

    function test_Transfer() public {
        vm.expectEmit(address(t));
        emit Transfer(alice, bob, 3);
        vm.prank(alice);
        assertTrue(t.transfer(bob, 3));
        assertEq(t.balanceOf(bob), 3);
        assertEq(t.balanceOf(alice), 9_999_997);
    }

    function test_Transfer_Reverts() public {
        vm.startPrank(alice);
        vm.expectRevert("ERC20: transfer amount exceeds balance");
        t.transfer(bob, 10_000_001);
        vm.expectRevert("ERC20: transfer to the zero address");
        t.transfer(address(0), 1);
        vm.stopPrank();
        t.blacklist(bob);
        vm.prank(alice);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transfer(bob, 1);
        vm.prank(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transfer(alice, 0);
        t.pause();
        vm.prank(alice);
        vm.expectRevert("Pausable: paused");
        t.transfer(carol, 1);
    }

    function test_ZeroValueTransfer() public {
        vm.prank(carol); // empty account
        assertTrue(t.transfer(bob, 0));
    }

    function test_ApproveTransferFrom() public {
        vm.expectEmit(address(t));
        emit Approval(alice, bob, 100);
        vm.prank(alice);
        assertTrue(t.approve(bob, 100));
        assertEq(t.allowance(alice, bob), 100);
        vm.prank(bob);
        assertTrue(t.transferFrom(alice, carol, 60));
        assertEq(t.allowance(alice, bob), 40);
        assertEq(t.balanceOf(carol), 60);
    }

    function test_Approve_Reverts() public {
        vm.prank(alice);
        vm.expectRevert("ERC20: approve to the zero address");
        t.approve(address(0), 1);
        t.blacklist(bob);
        vm.prank(alice);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.approve(bob, 1);
        t.pause();
        vm.prank(alice);
        vm.expectRevert("Pausable: paused");
        t.approve(carol, 1);
    }

    function test_TransferFrom_Reverts() public {
        vm.prank(alice);
        t.approve(bob, 50);
        vm.prank(bob);
        vm.expectRevert("ERC20: transfer amount exceeds allowance");
        t.transferFrom(alice, carol, 51);
        vm.prank(carol); // owes nothing, allowance 0
        vm.expectRevert("ERC20: transfer amount exceeds allowance");
        t.transferFrom(alice, carol, 1);
        t.blacklist(carol);
        vm.prank(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transferFrom(alice, carol, 1);
        t.unBlacklist(carol);
        t.blacklist(bob);
        vm.prank(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transferFrom(alice, carol, 1);
        t.unBlacklist(bob);
        t.pause();
        vm.prank(bob);
        vm.expectRevert("Pausable: paused");
        t.transferFrom(alice, carol, 1);
    }

    // ------------------------------------------------------------ EIP-3009 transferWithAuthorization

    function test_TransferWithAuthorization_Bytes_AnyoneSubmits() public {
        Auth memory a = _auth(bob, 1_000, keccak256("n1"));
        bytes memory sig = _signTransfer(t, alicePk, a);
        vm.expectEmit(address(t));
        emit AuthorizationUsed(alice, a.nonce);
        vm.expectEmit(address(t));
        emit Transfer(alice, bob, 1_000);
        vm.prank(carol);
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        assertEq(t.balanceOf(bob), 1_000);
        assertTrue(t.authorizationState(alice, a.nonce));
    }

    function test_TransferWithAuthorization_Vrs() public {
        Auth memory a = _auth(bob, 7, keccak256("n2"));
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(alicePk, _authHash(t, t.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), a));
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, v, r, s);
        assertEq(t.balanceOf(bob), 7);
    }

    function test_TransferWithAuthorization_TimeWindow() public {
        Auth memory a = _auth(bob, 1, keccak256("n3"));
        a.validAfter = block.timestamp; // must be strictly after
        bytes memory sig = _signTransfer(t, alicePk, a);
        vm.expectRevert("FiatTokenV2: authorization is not yet valid");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        a = _auth(bob, 1, keccak256("n4"));
        a.validBefore = block.timestamp; // must be strictly before
        sig = _signTransfer(t, alicePk, a);
        vm.expectRevert("FiatTokenV2: authorization is expired");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
    }

    function test_TransferWithAuthorization_ReplayAndBadSig() public {
        Auth memory a = _auth(bob, 1, keccak256("n5"));
        bytes memory sig = _signTransfer(t, alicePk, a);
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        Auth memory b = _auth(bob, 1, keccak256("n6"));
        sig = _signTransfer(t, alicePk, b);
        vm.expectRevert("FiatTokenV2: invalid signature");
        t.transferWithAuthorization(b.from, b.to, 2, b.validAfter, b.validBefore, b.nonce, sig); // value changed
        vm.expectRevert("FiatTokenV2: invalid signature");
        t.transferWithAuthorization(b.from, b.to, b.value, b.validAfter, b.validBefore, b.nonce, hex"1234");
    }

    function test_TransferWithAuthorization_BlacklistPauseBalance() public {
        Auth memory a = _auth(bob, 1, keccak256("n7"));
        bytes memory sig = _signTransfer(t, alicePk, a);
        t.blacklist(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        t.unBlacklist(bob);
        t.blacklist(alice);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        t.unBlacklist(alice);
        t.pause();
        vm.expectRevert("Pausable: paused");
        t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        t.unpause();
        Auth memory big = _auth(bob, 10_000_001, keccak256("n8"));
        sig = _signTransfer(t, alicePk, big);
        vm.expectRevert("ERC20: transfer amount exceeds balance");
        t.transferWithAuthorization(big.from, big.to, big.value, big.validAfter, big.validBefore, big.nonce, sig);
    }

    // ------------------------------------------------------------ EIP-3009 receiveWithAuthorization

    function test_ReceiveWithAuthorization_Bytes() public {
        Auth memory a = _auth(bob, 500, keccak256("r1"));
        bytes memory sig = _signReceive(t, alicePk, a);
        vm.expectEmit(address(t));
        emit AuthorizationUsed(alice, a.nonce);
        vm.prank(bob);
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        assertEq(t.balanceOf(bob), 500);
    }

    function test_ReceiveWithAuthorization_Vrs() public {
        Auth memory a = _auth(bob, 9, keccak256("r2"));
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(alicePk, _authHash(t, t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), a));
        vm.prank(bob);
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, v, r, s);
        assertEq(t.balanceOf(bob), 9);
    }

    function test_ReceiveWithAuthorization_CallerMustBePayee() public {
        Auth memory a = _auth(bob, 1, keccak256("r3"));
        bytes memory sig = _signReceive(t, alicePk, a);
        vm.prank(carol); // a front-runner copying the signature
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(alicePk, _authHash(t, t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), a));
        vm.prank(carol);
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, v, r, s);
    }

    function test_ReceiveWithAuthorization_TypehashIsBound() public {
        Auth memory a = _auth(bob, 1, keccak256("r4"));
        bytes memory transferSig = _signTransfer(t, alicePk, a); // signed for the other typehash
        vm.prank(bob);
        vm.expectRevert("FiatTokenV2: invalid signature");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, transferSig);
    }

    function test_ReceiveWithAuthorization_BlacklistPause() public {
        Auth memory a = _auth(bob, 1, keccak256("r5"));
        bytes memory sig = _signReceive(t, alicePk, a);
        t.blacklist(alice);
        vm.prank(bob);
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        t.unBlacklist(alice);
        t.pause();
        vm.prank(bob);
        vm.expectRevert("Pausable: paused");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
    }

    // ------------------------------------------------------------ ERC-1271 signer (bytes overloads)

    function test_Erc1271Signer() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet(alice);
        t.mint(address(wallet), 100);
        Auth memory a = Auth(address(wallet), bob, 40, block.timestamp - 1, block.timestamp + 60, keccak256("w1"));
        bytes memory sig = _sign(alicePk, _authHash(t, t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), a));
        vm.prank(bob);
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, sig);
        assertEq(t.balanceOf(bob), 40);
        Auth memory b = Auth(address(wallet), bob, 1, block.timestamp - 1, block.timestamp + 60, keccak256("w2"));
        bytes memory wrong = _sign(0xBAD, _authHash(t, t.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), b));
        vm.prank(bob);
        vm.expectRevert("FiatTokenV2: invalid signature");
        t.receiveWithAuthorization(b.from, b.to, b.value, b.validAfter, b.validBefore, b.nonce, wrong);
    }

    // ------------------------------------------------------------ EIP-3009 cancelAuthorization

    function test_CancelAuthorization_Bytes() public {
        bytes32 nonce = keccak256("c1");
        bytes memory sig = _sign(alicePk, _cancelDigest(t, alice, nonce));
        vm.expectEmit(address(t));
        emit AuthorizationCanceled(alice, nonce);
        vm.prank(carol);
        t.cancelAuthorization(alice, nonce, sig);
        assertTrue(t.authorizationState(alice, nonce));
        // the canceled authorization can no longer be used
        Auth memory a = _auth(bob, 1, nonce);
        bytes memory rsig = _signReceive(t, alicePk, a);
        vm.prank(bob);
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        t.receiveWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, rsig);
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        t.cancelAuthorization(alice, nonce, sig);
    }

    function test_CancelAuthorization_Vrs_BadSig_Paused() public {
        bytes32 nonce = keccak256("c2");
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(0xBAD, _cancelDigest(t, alice, nonce));
        vm.expectRevert("FiatTokenV2: invalid signature");
        t.cancelAuthorization(alice, nonce, v, r, s);
        (v, r, s) = _signVrs(alicePk, _cancelDigest(t, alice, nonce));
        t.pause();
        vm.expectRevert("Pausable: paused");
        t.cancelAuthorization(alice, nonce, v, r, s);
        vm.expectRevert("Pausable: paused");
        t.cancelAuthorization(alice, nonce, abi.encodePacked(r, s, v));
        t.unpause();
        t.cancelAuthorization(alice, nonce, v, r, s);
        assertTrue(t.authorizationState(alice, nonce));
    }

    // ------------------------------------------------------------ EIP-2612 permit

    function test_Permit_VrsAndBytes() public {
        uint256 deadline = block.timestamp + 60;
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(alicePk, _permitDigest(t, alice, bob, 77, 0, deadline));
        vm.expectEmit(address(t));
        emit Approval(alice, bob, 77);
        vm.prank(carol);
        t.permit(alice, bob, 77, deadline, v, r, s);
        assertEq(t.allowance(alice, bob), 77);
        assertEq(t.nonces(alice), 1);
        // replay fails: the nonce moved
        vm.expectRevert("EIP2612: invalid signature");
        t.permit(alice, bob, 77, deadline, v, r, s);
        bytes memory sig = _sign(alicePk, _permitDigest(t, alice, bob, 5, 1, type(uint256).max));
        t.permit(alice, bob, 5, type(uint256).max, sig);
        assertEq(t.allowance(alice, bob), 5);
        assertEq(t.nonces(alice), 2);
    }

    function test_Permit_Reverts() public {
        uint256 deadline = block.timestamp - 1;
        bytes memory sig = _sign(alicePk, _permitDigest(t, alice, bob, 1, 0, deadline));
        vm.expectRevert("FiatTokenV2: permit is expired");
        t.permit(alice, bob, 1, deadline, sig);
        t.blacklist(bob);
        sig = _sign(alicePk, _permitDigest(t, alice, bob, 1, 0, block.timestamp));
        vm.expectRevert("Blacklistable: account is blacklisted");
        t.permit(alice, bob, 1, block.timestamp, sig);
        t.unBlacklist(bob);
        t.pause();
        vm.expectRevert("Pausable: paused");
        t.permit(alice, bob, 1, block.timestamp, sig);
        (uint8 v, bytes32 r, bytes32 s) = _signVrs(alicePk, _permitDigest(t, alice, bob, 1, 0, block.timestamp));
        vm.expectRevert("Pausable: paused");
        t.permit(alice, bob, 1, block.timestamp, v, r, s);
        t.unpause();
        t.permit(alice, bob, 1, block.timestamp, sig); // deadline == now is still valid
        assertEq(t.allowance(alice, bob), 1);
    }

    // ------------------------------------------------------------ hook variant

    function test_HookToken_CallsTargetAndBubblesReverts() public {
        MockHookToken h = new MockHookToken();
        h.mint(alice, 10);
        Reverter rv = new Reverter();
        h.setHook(address(rv), abi.encodeCall(Reverter.ping, ()));
        vm.prank(alice);
        h.transfer(bob, 1);
        assertEq(h.hookCalls(), 1);
        assertEq(rv.pings(), 1);
        h.setHook(address(rv), abi.encodeCall(Reverter.boom, ()));
        vm.prank(alice);
        vm.expectRevert(Reverter.Boom.selector);
        h.transfer(bob, 1);
        h.setHook(address(0), "");
        vm.prank(alice);
        h.transfer(bob, 1);
        assertEq(h.hookCalls(), 1); // reverted call rolled back; no hook when unset
    }
}

contract Reverter {
    error Boom();

    uint256 public pings;

    function ping() external {
        pings += 1;
    }

    function boom() external pure {
        revert Boom();
    }
}
