// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPePayment} from "../src/ChainPePayment.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import {PaymentPolicy} from "../src/PaymentPolicy.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {TokenSigs} from "./utils/TokenSigs.sol";
import {PolicyFixture} from "./utils/PolicyFixture.sol";

/// Random actors on PaymentPolicy (SC-POL-46): owners depositing and withdrawing, session keys paying DIRECT and ESCROW (with owner
/// approval when needed), providers submitting/cancelling/refunding, the vault confirming and disputing, the arbiter ruling, keepers
/// refunding/timing out, anyone claiming refunds, owners freezing and revoking, the pauser pausing, and time passing.
contract PolicyHandler is TokenSigs {
    struct Wiring {
        PaymentPolicy pol;
        ChainPePayment pay;
        AgentPaymentEscrow esc;
        MockFiatToken token;
        ServiceRegistry sr;
        bytes32 svc;
        bytes32 big;
        uint256 payeeAgent;
        address payTo;
        address arbiter;
        address admin;
    }

    struct Sess {
        address key;
        uint256 pk;
        address owner;
        uint256 ownerPk;
        uint256 agentId;
    }

    Wiring internal w;
    Sess[] internal sess;
    address[] public owners;
    bytes32[] public pids;
    uint256[] public daysTouched;
    mapping(uint256 => bool) internal dayKnown;
    bool public exitBlockedByPause; // I-10 ghost
    uint256 public pays;
    uint256 public claims;

    constructor(Wiring memory w_, Sess[] memory s, address[] memory o) {
        w = w_;
        for (uint256 k = 0; k < s.length; ++k) {
            sess.push(s[k]);
        }
        owners = o;
    }

    // ------------------------------------------------------------------ views for the invariants

    function sessionCount() external view returns (uint256) {
        return sess.length;
    }

    function sessionKeyAt(uint256 k) external view returns (address) {
        return sess[k].key;
    }

    function ownerCount() external view returns (uint256) {
        return owners.length;
    }

    function pidCount() external view returns (uint256) {
        return pids.length;
    }

    function dayCount() external view returns (uint256) {
        return daysTouched.length;
    }

    // ------------------------------------------------------------------ helpers

    function _pid(uint256 seed) internal view returns (bytes32) {
        if (pids.length == 0) return bytes32(0);
        return pids[pids.length - 1 - (seed % (pids.length < 4 ? pids.length : 4))];
    }

    /// Calls the vault (or a target) as `as_`; records whether an exit was refused because of the pause.
    function _exit(address target, address as_, bytes memory data) internal returns (bool ok) {
        vm.prank(as_);
        bytes memory ret;
        (ok, ret) = target.call(data);
        if (!ok && w.pol.paused() && ret.length >= 4 && bytes4(ret) == Pausable.EnforcedPause.selector) {
            exitBlockedByPause = true;
        }
    }

    // ------------------------------------------------------------------ owner actions

    function deposit(uint256 o, uint256 amount) external {
        address who = owners[o % owners.length];
        amount = bound(amount, 1, 2_000_000);
        vm.prank(w.admin);
        w.token.mint(who, amount);
        vm.startPrank(who);
        w.token.approve(address(w.pol), amount);
        try w.pol.deposit(amount) {} catch {}
        w.token.approve(address(w.pol), 0);
        vm.stopPrank();
    }

    function withdraw(uint256 o, uint256 amount) external {
        address who = owners[o % owners.length];
        uint256 bal = w.pol.balanceOf(who);
        if (bal == 0) return;
        _exit(address(w.pol), who, abi.encodeCall(PaymentPolicy.withdraw, (bound(amount, 1, bal))));
    }

    function freeze(uint256 o, bool on) external {
        address who = owners[o % owners.length];
        vm.prank(who);
        if (on) w.pol.freeze();
        else w.pol.unfreeze();
    }

    function revoke(uint256 k) external {
        // rare: a revoked session never comes back
        if (k % 8 != 0) return;
        Sess memory s = sess[k % sess.length];
        _exit(address(w.pol), s.owner, abi.encodeCall(PaymentPolicy.revokeSession, (s.key)));
    }

    function togglePause(bool on) external {
        bool paused = w.pol.paused();
        if (on == paused) return;
        vm.prank(w.admin);
        if (on) w.pol.pause();
        else w.pol.unpause();
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 days));
    }

    // ------------------------------------------------------------------ spending

    function pay(uint256 k, uint256 seed, bool escrowMode, bool useBig) external {
        Sess memory s = sess[k % sess.length];
        bytes32 svc = useBig ? w.big : w.svc;
        ChainPeTypes.PaymentIntent memory i = ChainPeTypes.PaymentIntent({
            requestId: keccak256(abi.encode("rid", seed, pays, block.timestamp)),
            payerAgentId: s.agentId,
            payeeAgentId: w.payeeAgent,
            serviceId: svc,
            payer: address(w.pol),
            payTo: w.payTo,
            amount: w.sr.getService(svc).price,
            mode: escrowMode ? ChainPeTypes.Mode.ESCROW : ChainPeTypes.Mode.DIRECT,
            validAfter: uint64(block.timestamp - 1),
            validBefore: uint64(block.timestamp + 600),
            salt: keccak256(abi.encode("salt", seed))
        });
        address target = escrowMode ? address(w.esc) : address(w.pay);
        bytes32 ih = escrowMode ? w.esc.hashIntent(i) : w.pay.hashIntent(i);
        uint256 d = block.timestamp + 300;
        bytes memory ss = _sign(s.pk, w.pol.hashSpend(s.key, ih, target, d));
        bytes memory os = _sign(s.ownerPk, w.pol.hashOwnerApproval(s.owner, s.key, ih, d));
        try w.pol.pay(i, s.key, d, ss, os) returns (bytes32 pid) {
            pids.push(pid);
            pays++;
            uint256 day = block.timestamp / 1 days;
            if (!dayKnown[day]) {
                dayKnown[day] = true;
                daysTouched.push(day);
            }
        } catch {}
    }

    // ------------------------------------------------------------------ provider, keeper, arbiter

    function submit(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        vm.prank(w.payTo);
        try w.esc.submitCompletion(pid, keccak256("ev"), "", bytes32(0)) {} catch {}
    }

    function cancel(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        vm.prank(w.payTo);
        try w.esc.cancelByProvider(pid) {} catch {}
    }

    function refundExpired(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        try w.esc.refundExpired(pid) {} catch {}
    }

    function directRefund(uint256 seed, uint256 amount) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        ChainPePayment.Receipt memory r = w.pay.getReceipt(pid);
        if (r.status == ChainPePayment.ReceiptStatus.NONE || r.refunded == r.amount) return;
        amount = bound(amount, 1, r.amount - r.refunded);
        vm.prank(w.admin);
        w.token.mint(w.payTo, amount);
        vm.startPrank(w.payTo);
        w.token.approve(address(w.pay), amount);
        try w.pay.refund(pid, amount) {} catch {}
        vm.stopPrank();
    }

    function resolve(uint256 seed, uint16 bps) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        vm.prank(w.arbiter);
        try w.esc.resolveDispute(pid, uint16(bound(bps, 0, 10_000)), keccak256("ruling")) {} catch {}
    }

    function resolveTimeout(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        try w.esc.resolveDisputeTimeout(pid) {} catch {}
    }

    // ------------------------------------------------------------------ vault exits and consumer actions

    function claim(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        if (_exit(address(w.pol), address(this), abi.encodeCall(PaymentPolicy.claimRefund, (pid)))) claims++;
    }

    function disputeViaVault(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        (, address key,,,) = w.pol.spends(pid);
        uint256 pk;
        for (uint256 k = 0; k < sess.length; ++k) {
            if (sess[k].key == key) pk = sess[k].pk;
        }
        uint256 d = block.timestamp + 300;
        bytes32 dataHash = keccak256(abi.encode(keccak256("r"), keccak256(bytes(""))));
        bytes memory s = _sign(pk, w.pol.hashConsumerAction(key, pid, 2, dataHash, d));
        _exit(
            address(w.pol), address(this), abi.encodeCall(PaymentPolicy.disputeEscrow, (pid, keccak256("r"), "", d, s))
        );
    }

    function confirmViaVault(uint256 seed) external {
        bytes32 pid = _pid(seed);
        if (pid == bytes32(0)) return;
        (, address key,,,) = w.pol.spends(pid);
        uint256 pk;
        for (uint256 k = 0; k < sess.length; ++k) {
            if (sess[k].key == key) pk = sess[k].pk;
        }
        uint256 d = block.timestamp + 300;
        bytes memory s = _sign(pk, w.pol.hashConsumerAction(key, pid, 1, bytes32(0), d));
        try w.pol.confirmEscrow(pid, d, s) {} catch {}
    }
}

/// SC-POL-46: I-3, I-4 and I-10 over random handler sequences.
contract PaymentPolicyInvariantTest is PolicyFixture {
    PolicyHandler internal h;

    function setUp() public virtual override {
        super.setUp();
        // a second owner with its own agent and session
        uint256 ownerBPk = 0xB0B;
        address ownerB = vm.addr(ownerBPk);
        uint256 agentB = id.register(ownerB, "https://b.example/agent.json");
        _deposit(ownerB, 3_000_000);

        PolicyHandler.Sess[] memory s = new PolicyHandler.Sess[](3);
        // owner A: the fixture session (tight caps), plus a second session that needs approval above 0.1
        PaymentPolicy.SessionConfig memory c = _cfg();
        c.dailyCap = 900_000;
        c.totalCap = 2_000_000;
        _update(c);
        s[0] = PolicyHandler.Sess(sessionKey, sessionPk, owner, payerPk, payerAgent);
        address keyA2 = vm.addr(0xA2);
        c = _cfg();
        c.approvalThreshold = 100_000;
        c.dailyCap = 1_200_000;
        c.totalCap = 3_000_000;
        _createSession(keyA2, c);
        s[1] = PolicyHandler.Sess(keyA2, 0xA2, owner, payerPk, payerAgent);
        address keyB = vm.addr(0xB1);
        c = _cfg();
        c.agentId = agentB;
        c.maxPerTx = uint128(BIG_PRICE);
        c.dailyCap = uint128(BIG_PRICE * 2);
        c.totalCap = uint128(BIG_PRICE * 5);
        c.expiry = uint64(block.timestamp + 365 days);
        vm.prank(ownerB);
        pol.createSession(keyB, c);
        s[2] = PolicyHandler.Sess(keyB, 0xB1, ownerB, ownerBPk, agentB);

        address[] memory o = new address[](2);
        o[0] = owner;
        o[1] = ownerB;
        h = new PolicyHandler(
            PolicyHandler.Wiring(
                pol, pay, esc, token, sr, serviceId, big, providerAgent, payTo, arbiter, address(this)
            ),
            s,
            o
        );
        targetContract(address(h));
    }

    /// I-3: the vault's tokens = Σ owner balances + refunds that arrived and are not credited yet.
    function invariant_I3_vaultBalanceAccountsForEverything() public view {
        uint256 owed;
        for (uint256 k = 0; k < h.ownerCount(); ++k) {
            owed += pol.balanceOf(h.owners(k));
        }
        for (uint256 k = 0; k < h.pidCount(); ++k) {
            bytes32 pid = h.pids(k);
            (,, address target,, uint128 credited) = pol.spends(pid);
            uint256 refunded = target == address(esc) ? esc.payerRefunded(pid) : pay.payerRefunded(pid);
            assertGe(refunded, credited, "credited more than refunded");
            owed += refunded - credited;
        }
        assertEq(token.balanceOf(address(pol)), owed, "I-3");
    }

    /// I-4: per session spentTotal <= totalCap; per touched day dailySpent <= dailyCap.
    function invariant_I4_capsHold() public view {
        for (uint256 k = 0; k < h.sessionCount(); ++k) {
            address key = h.sessionKeyAt(k);
            PaymentPolicy.Session memory s = pol.getSession(key);
            assertLe(s.spentTotal, s.cfg.totalCap, "I-4 total");
            for (uint256 d = 0; d < h.dayCount(); ++d) {
                assertLe(pol.dailySpent(key, h.daysTouched(d)), s.cfg.dailyCap, "I-4 daily");
            }
        }
    }

    /// I-10: the pause never blocked withdraw, claimRefund, disputeEscrow or revokeSession.
    function invariant_I10_exitsNeverPaused() public view {
        assertFalse(h.exitBlockedByPause(), "I-10");
    }

    /// A scripted handler run through every state the invariants talk about (refunds waiting to be claimed included), so the
    /// handler is known to reach them; the fuzzed runs above explore the orderings.
    function test_SCPOL46_handlerReachesRefundStates() public {
        h.pay(0, 1, true, false); // escrow by session 0
        h.pay(2, 2, true, true); // escrow by owner B
        h.pay(1, 3, false, true); // direct 0.4 by session 1 (needs and gets owner approval)
        h.pay(0, 4, true, false);
        assertEq(h.pays(), 4);
        for (uint256 k = 0; k < 4; ++k) {
            h.submit(k);
        }
        h.directRefund(1, 123); // the direct payment, partially
        h.disputeViaVault(0);
        h.togglePause(true);
        h.cancel(2); // provider cancel while the vault is paused
        h.resolve(0, 2_500);
        invariant_I3_vaultBalanceAccountsForEverything(); // refunds arrived, none credited yet
        for (uint256 k = 0; k < 4; ++k) {
            h.claim(k);
        }
        assertGt(h.claims(), 0);
        h.withdraw(0, 1);
        h.revoke(0);
        h.togglePause(false);
        h.warp(2 days);
        h.refundExpired(0);
        h.claim(0);
        invariant_I3_vaultBalanceAccountsForEverything();
        invariant_I4_capsHold();
        invariant_I10_exitsNeverPaused();
    }

    /// Vault payments always go through a ChainPe target: the vault never holds an allowance afterwards.
    function invariant_noStandingAllowance() public view {
        assertEq(token.allowance(address(pol), address(pay)), 0);
        assertEq(token.allowance(address(pol), address(esc)), 0);
    }
}
