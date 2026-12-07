// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AgentPaymentEscrow} from "../src/AgentPaymentEscrow.sol";
import {ChainPeTypes} from "../src/ChainPeTypes.sol";
import {ServiceRegistry} from "../src/ServiceRegistry.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {MockValidationRegistry} from "./mocks/MockValidationRegistry.sol";
import {TokenSigs} from "./utils/TokenSigs.sol";
import {EscrowFixture} from "./utils/EscrowFixture.sol";

/// Random actors on AgentPaymentEscrow: payers funding by signature or allowance (incl. request reuse and replays), providers
/// submitting and cancelling, consumers confirming and disputing, keepers releasing/refunding/timing out, the validator answering,
/// the arbiter ruling with any bps, the pauser toggling the pause, and time passing.
contract EscrowHandler is TokenSigs {
    AgentPaymentEscrow internal esc;
    MockFiatToken internal token;
    ServiceRegistry internal sr;
    MockValidationRegistry internal vr;
    bytes32[2] internal services; // [no validator, validator required]
    uint256 internal payerAgent;
    uint256 internal providerAgent;
    address internal payTo;
    address internal validator;
    address internal arbiter;
    address internal pauser;
    uint256 internal constant PAYER_PK = 0xA11CE;
    address public payer;

    bytes32[] public paymentIds;
    mapping(bytes32 => uint256) public fundsPerRequest; // I-5 ghost, by requestKey(payer, payerAgentId, requestId)
    mapping(bytes32 => uint8) public terminalSeen; // I-6 ghost: first terminal status observed
    mapping(bytes32 => uint256) public ghostToPayer; // I-7/I-8 ghosts, measured from token balances
    mapping(bytes32 => uint256) public ghostToPayTo;
    bool public exitBlockedByPause; // I-10 ghost
    bool public terminalLeft; // I-6 ghost
    uint256 public calls;
    uint256 public moves; // successful state transitions

    constructor(
        AgentPaymentEscrow e,
        MockFiatToken t,
        ServiceRegistry s,
        MockValidationRegistry v,
        bytes32[2] memory svc,
        uint256 pa,
        uint256 pv,
        address pt,
        address val,
        address arb,
        address paus
    ) {
        esc = e;
        token = t;
        sr = s;
        vr = v;
        services = svc;
        payerAgent = pa;
        providerAgent = pv;
        payTo = pt;
        validator = val;
        arbiter = arb;
        pauser = paus;
        payer = vm.addr(PAYER_PK);
    }

    function count() external view returns (uint256) {
        return paymentIds.length;
    }

    /// Mostly one of the three newest escrows, so multi-step paths (fund -> submit -> dispute -> resolve) chain up often.
    function _pid(uint256 idx) internal view returns (bytes32) {
        uint256 n = paymentIds.length;
        if (n == 0) return bytes32(0);
        if (idx % 4 == 0) return paymentIds[idx % n];
        uint256 back = (idx / 4) % (n < 3 ? n : 3);
        return paymentIds[n - 1 - back];
    }

    function _intent(uint256 seed, bool reuseRequest) internal view returns (ChainPeTypes.PaymentIntent memory i) {
        bytes32 svc = services[seed % 2];
        bytes32 rid = reuseRequest && paymentIds.length > 0
            ? esc.getEscrow(paymentIds[seed % paymentIds.length]).requestId
            : keccak256(abi.encode("rid", seed));
        i = ChainPeTypes.PaymentIntent({
            requestId: rid,
            payerAgentId: seed % 3 == 0 ? 0 : payerAgent,
            payeeAgentId: providerAgent,
            serviceId: svc,
            payer: payer,
            payTo: payTo,
            amount: sr.getService(svc).price,
            mode: ChainPeTypes.Mode.ESCROW,
            validAfter: uint64(block.timestamp - 1),
            validBefore: uint64(block.timestamp + 600),
            salt: keccak256(abi.encode("salt", seed))
        });
    }

    function _funded(bytes32 pid, ChainPeTypes.PaymentIntent memory i) internal {
        paymentIds.push(pid);
        fundsPerRequest[ChainPeTypes.requestKey(i.payer, i.payerAgentId, i.requestId)] += 1;
        moves++;
    }

    /// Records balance deltas of the two parties for one call, and the I-6 / I-10 ghosts.
    function _act(bytes32 pid, address as_, bytes memory data, bool isExit) internal {
        calls++;
        uint256 payerBefore = token.balanceOf(payer);
        uint256 payToBefore = token.balanceOf(payTo);
        vm.prank(as_);
        (bool ok, bytes memory ret) = address(esc).call(data);
        if (ok) {
            moves++;
            ghostToPayer[pid] += token.balanceOf(payer) - payerBefore;
            ghostToPayTo[pid] += token.balanceOf(payTo) - payToBefore;
        } else if (isExit && esc.paused() && ret.length >= 4 && bytes4(ret) == Pausable.EnforcedPause.selector) {
            exitBlockedByPause = true;
        }
        uint8 afterStatus = uint8(esc.getEscrow(pid).status);
        if (terminalSeen[pid] != 0 && afterStatus != terminalSeen[pid]) terminalLeft = true;
        if (afterStatus >= 3 && afterStatus != 5 && terminalSeen[pid] == 0) terminalSeen[pid] = afterStatus;
    }

    // ---------------------------------------------------------------- actions

    function fundWithAuthorization(uint256 seed, bool reuseRequest) external {
        ChainPeTypes.PaymentIntent memory i = _intent(seed, reuseRequest);
        bytes32 pid = esc.hashIntent(i);
        bytes memory s =
            _signReceive(token, PAYER_PK, Auth(i.payer, address(esc), i.amount, i.validAfter, i.validBefore, pid));
        calls++;
        try esc.fundWithAuthorization(i, s) returns (bytes32 got) {
            _funded(got, i);
        } catch {}
    }

    function fundWithAllowance(uint256 seed, bool reuseRequest) external {
        ChainPeTypes.PaymentIntent memory i = _intent(seed, reuseRequest);
        vm.startPrank(payer);
        token.approve(address(esc), i.amount);
        calls++;
        try esc.fundWithAllowance(i) returns (bytes32 got) {
            _funded(got, i);
        } catch {}
        vm.stopPrank();
    }

    function submit(uint256 idx, bool goodValidationHash) external {
        bytes32 pid = _pid(idx);
        bytes32 ev = keccak256(abi.encode("ev", idx));
        bytes32 vh = goodValidationHash ? esc.validationRequestHashFor(pid, ev) : keccak256("wrong");
        _act(pid, payTo, abi.encodeCall(AgentPaymentEscrow.submitCompletion, (pid, ev, "ipfs://ev", vh)), false);
    }

    function confirm(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, payer, abi.encodeCall(AgentPaymentEscrow.confirmCompletion, (pid)), false);
    }

    function dispute(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, payer, abi.encodeCall(AgentPaymentEscrow.dispute, (pid, keccak256("why"), "ipfs://why")), true);
    }

    function cancel(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, payTo, abi.encodeCall(AgentPaymentEscrow.cancelByProvider, (pid)), true);
    }

    function releaseAfterReview(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, address(0xBEEF), abi.encodeCall(AgentPaymentEscrow.releaseAfterReview, (pid)), true);
    }

    function validatorAnswers(uint256 idx, uint8 score, bool stale) external {
        bytes32 pid = _pid(idx);
        AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
        if (e.validationRequestHash == bytes32(0)) return;
        uint256 at = stale && e.fundedAt > 0 ? e.fundedAt - 1 : block.timestamp;
        vr.set(e.validationRequestHash, validator, providerAgent, uint8(score % 101), keccak256("report"), at);
    }

    function releaseWithValidation(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, address(0xBEEF), abi.encodeCall(AgentPaymentEscrow.releaseWithValidation, (pid)), true);
    }

    function refundExpired(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, address(0xBEEF), abi.encodeCall(AgentPaymentEscrow.refundExpired, (pid)), true);
    }

    function resolve(uint256 idx, uint16 bps) external {
        bytes32 pid = _pid(idx);
        _act(pid, arbiter, abi.encodeCall(AgentPaymentEscrow.resolveDispute, (pid, uint16(bps % 10_001), bytes32(0))), true);
    }

    function resolveTimeout(uint256 idx) external {
        bytes32 pid = _pid(idx);
        _act(pid, address(0xBEEF), abi.encodeCall(AgentPaymentEscrow.resolveDisputeTimeout, (pid)), true);
    }

    function setPaused(bool on) external {
        vm.prank(pauser);
        if (on && !esc.paused()) esc.pause();
        else if (!on && esc.paused()) esc.unpause();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + (dt % 3 days));
    }
}

/// Invariants I-2, I-5, I-6, I-7, I-8, I-10 for AgentPaymentEscrow.
contract AgentPaymentEscrowInvariantTest is StdInvariant, EscrowFixture {
    EscrowHandler internal handler;
    uint256 internal payerStart;

    function setUp() public override {
        super.setUp();
        address pauser = makeAddr("pauser");
        esc.grantRole(esc.PAUSER_ROLE(), pauser);
        handler = new EscrowHandler(
            esc,
            token,
            sr,
            vr,
            [serviceId, validShort],
            payerAgent,
            providerAgent,
            payTo,
            validator,
            arbiter,
            pauser
        );
        token.mint(handler.payer(), 1_000_000_000);
        payerStart = token.balanceOf(handler.payer());
        // Fund one escrow through the handler before fuzzing : the ghosts count it, and every run has
        // money in the escrow even when the random sequence never funds one itself (e.g. the pause is switched on first).
        handler.fundWithAuthorization(1, false);
        require(handler.count() == 1, "setUp: seed escrow not funded");
        targetContract(address(handler));
    }

    /// I-2: the escrow holds exactly the open escrows (FUNDED, SUBMITTED, DISPUTED).
    function invariant_I2_BalanceEqualsOpenEscrows() public view {
        uint256 open;
        uint256 n = handler.count();
        for (uint256 k = 0; k < n; ++k) {
            AgentPaymentEscrow.Escrow memory e = esc.getEscrow(handler.paymentIds(k));
            if (
                e.status == AgentPaymentEscrow.Status.FUNDED || e.status == AgentPaymentEscrow.Status.SUBMITTED
                    || e.status == AgentPaymentEscrow.Status.DISPUTED
            ) open += e.amount;
        }
        assertEq(token.balanceOf(address(esc)), open);
    }

    /// I-5: a (payer, payerAgentId, requestId) maps to at most one paymentId; a paymentId is funded at most once.
    function invariant_I5_OneEscrowPerRequest() public view {
        uint256 n = handler.count();
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
            bytes32 rid = e.requestId;
            assertEq(handler.fundsPerRequest(ChainPeTypes.requestKey(e.payer, e.payerAgentId, rid)), 1);
            assertEq(esc.paymentOf(e.payer, e.payerAgentId, rid), pid);
        }
    }

    /// I-6: RELEASED, REFUNDED and RESOLVED are absorbing.
    function invariant_I6_TerminalStatesAbsorbing() public view {
        assertFalse(handler.terminalLeft());
        uint256 n = handler.count();
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            uint8 seen = handler.terminalSeen(pid);
            if (seen != 0) assertEq(uint8(esc.getEscrow(pid).status), seen);
        }
    }

    /// I-7 + I-8: per escrow, what the payer and payTo received matches the status; resolved splits sum to the amount.
    function invariant_I7_I8_PayoutsGoToTheRightParty() public view {
        uint256 n = handler.count();
        uint256 funded;
        uint256 toPayer;
        uint256 toPayTo;
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            AgentPaymentEscrow.Escrow memory e = esc.getEscrow(pid);
            uint256 p = handler.ghostToPayer(pid);
            uint256 t = handler.ghostToPayTo(pid);
            funded += e.amount;
            toPayer += p;
            toPayTo += t;
            assertEq(p, esc.payerRefunded(pid), "payer received exactly payerRefunded");
            if (e.status == AgentPaymentEscrow.Status.RELEASED) assertEq(t, e.amount);
            else if (e.status == AgentPaymentEscrow.Status.REFUNDED) assertEq(t, 0);
            else if (e.status == AgentPaymentEscrow.Status.RESOLVED) assertEq(p + t, e.amount); // I-7
            else assertEq(p + t, 0);
        }
        // nobody else is paid: the payer and payTo balances are explained by the escrows alone
        assertEq(token.balanceOf(handler.payer()), payerStart - funded + toPayer);
        assertEq(token.balanceOf(payTo), toPayTo);
        assertEq(token.balanceOf(address(0xBEEF)), 0);
        assertEq(token.balanceOf(arbiter), 0);
    }

    /// a pause delays refundExpired by at most MAX_PAUSE_CREDIT for every escrow.
    function invariant_T212_PauseCreditBounded() public view {
        uint256 n = handler.count();
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            uint64 d = esc.getEscrow(pid).completionDeadline;
            uint64 eff = esc.effectiveCompletionDeadline(pid);
            assertGe(eff, d);
            assertLe(eff - d, esc.MAX_PAUSE_CREDIT());
        }
    }

    /// I-10: a pause never blocked an exit.
    function invariant_I10_PauseNeverBlocksExits() public view {
        assertFalse(handler.exitBlockedByPause());
    }

    /// Money really moved in every run: the seed escrow from setUp (plus anything the run funded) left the payer and is
    /// fully accounted for by the escrow balance and the payouts. Independent of the random seed (setUp always funds one).
    function afterInvariant() public view {
        assertGt(handler.moves(), 0, "no successful state transition");
        uint256 n = handler.count();
        assertGt(n, 0, "no escrow funded");
        uint256 funded;
        uint256 toPayer;
        uint256 paidOut;
        for (uint256 k = 0; k < n; ++k) {
            bytes32 pid = handler.paymentIds(k);
            funded += esc.getEscrow(pid).amount;
            toPayer += handler.ghostToPayer(pid);
            paidOut += handler.ghostToPayer(pid) + handler.ghostToPayTo(pid);
        }
        assertGt(funded, 0, "funded volume is zero");
        assertEq(payerStart - token.balanceOf(handler.payer()) + toPayer, funded, "payer paid exactly the funded volume");
        assertEq(token.balanceOf(address(esc)) + paidOut, funded, "escrow balance + payouts = funded volume");
    }
}
