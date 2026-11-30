// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {Vm} from "forge-std/Vm.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {CapsuleVault} from "../src/CapsuleVault.sol";

contract CapsuleTest is Base {
    CapsuleVault internal v;
    bytes32 internal ID;
    bytes32 internal constant PLAN = keccak256("plan");
    uint64 internal constant ACCESS = 30 days;

    function setUp() public override {
        super.setUp();
        v = new CapsuleVault();
        ID = _capsuleId(alice, "cap-1");
    }

    function _guardians() internal view returns (address[] memory g) {
        g = new address[](3);
        g[0] = bob;
        g[1] = carol;
        g[2] = dave;
    }

    function _aCreate(CapsuleVault.Mode mode, address[] memory g, uint8 t, uint64 releaseAt, uint64 wait, uint64 quiet)
        internal
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256("create"), ID, mode, g, t, releaseAt, wait, quiet, ACCESS, PLAN));
    }

    function _create(CapsuleVault.Mode mode, uint64 releaseAt, uint64 wait, uint64 quiet) internal {
        address[] memory g = _guardians();
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aCreate(mode, g, 2, releaseAt, wait, quiet));
        vm.prank(relayer);
        v.create(alice, ID, mode, g, 2, releaseAt, wait, quiet, ACCESS, PLAN, d, s);
    }

    function _act(bytes32 tag) internal view returns (bytes32) {
        return keccak256(abi.encode(tag, ID));
    }

    function _request(address g) internal {
        uint64 d = _deadline();
        v.request(g, ID, d, _sig(v, g, d, _act(keccak256("request"))));
    }

    function _owner(bytes32 tag) internal returns (uint64 d, bytes memory s) {
        d = _deadline();
        s = _sig(v, alice, d, _act(tag));
    }

    function _status() internal view returns (CapsuleVault.Status) {
        (CapsuleVault.Capsule memory c,) = v.capsule(ID);
        return c.status;
    }

    function _wrong(CapsuleVault.Status st) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(CapsuleVault.WrongState.selector, st);
    }

    function test_create_records_the_whole_plan() public {
        uint64 at = uint64(vm.getBlockTimestamp() + 10 days);
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.CapsuleCreated(ID, alice, CapsuleVault.Mode.AtTime, 2, at, 0, 0);
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.GuardiansSet(ID, _guardians(), 2, PLAN);
        _create(CapsuleVault.Mode.AtTime, at, 0, 0);
        (CapsuleVault.Capsule memory c, address[] memory g) = v.capsule(ID);
        assertEq(c.owner, alice);
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Armed));
        assertEq(c.threshold, 2);
        assertEq(c.releaseAt, at);
        assertEq(c.accessSeconds, ACCESS);
        assertEq(c.createdAt, uint64(vm.getBlockTimestamp()));
        assertEq(c.planHash, PLAN);
        assertEq(g.length, 3);
        assertEq(g[0], bob);
        assertTrue(v.isGuardian(ID, dave));
        assertFalse(v.isGuardian(ID, alice));
    }

    /// Each mode has exactly one time: a plan carrying another mode's time is refused, so what is signed, stored and
    /// logged is one and the same plan (security review, round of 2026-11-30).
    function test_a_plan_with_another_modes_time_is_refused() public {
        address[] memory g = _guardians();
        uint64 at = uint64(vm.getBlockTimestamp() + 10 days);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 2, 999, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 2, 0, 7 days, 5 days, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AtTime, g, 2, at, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AtTime, g, 2, at, 0, 5 days, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.IfQuiet, g, 2, at, 0, 5 days, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.IfQuiet, g, 2, 0, 7 days, 5 days, ACCESS);
        // the logged values are the stored ones
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.CapsuleCreated(ID, alice, CapsuleVault.Mode.AfterWait, 2, 0, 7 days, 0);
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
    }

    function test_at_time_opens_only_after_time() public {
        uint64 at = uint64(vm.getBlockTimestamp() + 10 days);
        _create(CapsuleVault.Mode.AtTime, at, 0, 0);
        assertEq(v.opensAt(ID), at);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, at));
        v.finalize(ID);
        vm.warp(at - 1);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Armed));
        vm.warp(at);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Released));
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.Released(ID, at, "time");
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
        assertEq(v.opensAt(ID), 0);
        vm.expectRevert(_wrong(CapsuleVault.Status.Released));
        v.finalize(ID);
    }

    function test_after_wait_request_reject_cancel() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        assertEq(v.opensAt(ID), 0);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, uint64(0)));
        v.finalize(ID);
        uint64 asked = uint64(vm.getBlockTimestamp());
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.ReleaseRequested(ID, bob, asked, asked + 7 days);
        _request(bob);
        (CapsuleVault.Capsule memory c,) = v.capsule(ID);
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Requested));
        assertEq(c.requestedBy, bob);
        assertEq(v.opensAt(ID), uint64(vm.getBlockTimestamp() + 7 days));
        // a second request while one is pending is refused
        uint64 d = _deadline();
        bytes memory sc = _sig(v, carol, d, _act(keccak256("request")));
        vm.expectRevert(_wrong(CapsuleVault.Status.Requested));
        v.request(carol, ID, d, sc);
        // owner rejects; guardian stays a guardian and may ask again
        (uint64 dr, bytes memory sr) = _owner(keccak256("reject"));
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.RequestRejected(ID, alice, uint64(vm.getBlockTimestamp()));
        v.reject(alice, ID, dr, sr);
        (CapsuleVault.Capsule memory after_,) = v.capsule(ID);
        assertEq(uint8(after_.status), uint8(CapsuleVault.Status.Armed));
        assertEq(after_.requestedAt, 0, "a rejected request leaves no time behind");
        assertEq(after_.requestedBy, address(0), "nor who asked");
        assertTrue(v.isGuardian(ID, bob));
        assertEq(v.opensAt(ID), 0);
        _request(carol);
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, uint64(vm.getBlockTimestamp() + 1)));
        v.finalize(ID);
        vm.warp(vm.getBlockTimestamp() + 1);
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    /// Gaps mutation testing found: each of these could be broken in the contract without another test noticing.
    function test_an_armed_waiting_capsule_with_no_request_is_not_released() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        vm.warp(vm.getBlockTimestamp() + 400 days);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Armed));
        assertEq(v.opensAt(ID), 0);
    }

    function test_a_release_time_in_the_past_is_refused() public {
        address[] memory g = _guardians();
        _expectBadPlan(CapsuleVault.Mode.AtTime, g, 2, uint64(vm.getBlockTimestamp()) - 1 days, 0, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AtTime, g, 2, 0, 0, 0, ACCESS);
    }

    function test_the_longest_wait_and_quiet_times_are_accepted() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 365 days, 0);
        (CapsuleVault.Capsule memory c,) = v.capsule(ID);
        assertEq(c.waitSeconds, 365 days);
        bytes32 id2 = _capsuleId(alice, "cap-2");
        address[] memory g = _guardians();
        uint64 d = _deadline();
        bytes32 a = keccak256(
            abi.encode(
                keccak256("create"),
                id2,
                CapsuleVault.Mode.IfQuiet,
                g,
                uint8(2),
                uint64(0),
                uint64(0),
                uint64(5 * 365 days),
                ACCESS,
                PLAN
            )
        );
        v.create(alice, id2, CapsuleVault.Mode.IfQuiet, g, 2, 0, 0, 5 * 365 days, ACCESS, PLAN, d, _sig(v, alice, d, a));
        (CapsuleVault.Capsule memory q,) = v.capsule(id2);
        assertEq(q.quietSeconds, 5 * 365 days);
    }

    function test_replacing_guardians_with_no_request_pending_refuses_nothing() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address[] memory g = new address[](1);
        g[0] = dave;
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(1), PLAN)));
        vm.recordLogs();
        v.setGuardians(alice, ID, g, 1, PLAN, d, s);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            assertTrue(logs[i].topics[0] != CapsuleVault.RequestRejected.selector, "no request was pending");
        }
        assertEq(logs.length, 1, "only GuardiansSet");
    }

    function test_a_capsule_that_opens_at_a_time_takes_no_request() public {
        _create(CapsuleVault.Mode.AtTime, uint64(vm.getBlockTimestamp() + 10 days), 0, 0);
        uint64 d = _deadline();
        bytes memory s = _sig(v, bob, d, _act(keccak256("request")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotWaitMode.selector, ID));
        v.request(bob, ID, d, s);
    }

    function test_reject_needs_a_pending_request() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        (uint64 d, bytes memory s) = _owner(keccak256("reject"));
        vm.expectRevert(_wrong(CapsuleVault.Status.Armed));
        v.reject(alice, ID, d, s);
    }

    function test_requests_only_for_a_capsule_that_waits() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 180 days);
        uint64 d = _deadline();
        bytes memory s = _sig(v, bob, d, _act(keccak256("request")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotWaitMode.selector, ID));
        v.request(bob, ID, d, s);
    }

    /// An owner who replaces a guardian that asked for a release ends that request: a removed guardian's request
    /// cannot open the capsule (security review, round of 2026-11-30).
    function test_removing_the_guardian_who_asked_ends_the_request() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        _request(bob);
        address[] memory g = new address[](2);
        (g[0], g[1]) = (carol, dave);
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(2), PLAN)));
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.RequestRejected(ID, alice, uint64(vm.getBlockTimestamp()));
        v.setGuardians(alice, ID, g, 2, PLAN, d, s);
        (CapsuleVault.Capsule memory c,) = v.capsule(ID);
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Armed));
        assertEq(c.requestedBy, address(0));
        assertEq(c.requestedAt, 0, "no request time is left behind");
        assertEq(v.opensAt(ID), 0);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, uint64(0)));
        v.finalize(ID);
    }

    function test_keeping_the_guardian_who_asked_keeps_the_request() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        _request(bob);
        uint64 opens = v.opensAt(ID);
        address[] memory g = new address[](2);
        (g[0], g[1]) = (bob, dave);
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(1), PLAN)));
        v.setGuardians(alice, ID, g, 1, PLAN, d, s);
        (CapsuleVault.Capsule memory c,) = v.capsule(ID);
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Requested));
        assertEq(v.opensAt(ID), opens);
    }

    /// If QoreChain's post-quantum precompiles stop answering, owners cannot sign the check-in or cancel that would stop
    /// a release: finalize records the outage and releases nothing, and once they answer again releases still wait a
    /// day after the last outage seen (security review, rounds of 2026-11-30).
    function test_releases_wait_through_a_key_service_outage_and_a_day_after() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 1 days);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        uint64 outage = uint64(vm.getBlockTimestamp());
        vm.expectEmit(false, false, false, true);
        emit CapsuleVault.PqcOutage(outage);
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Armed), "nothing is released in an outage");
        assertEq(v.pqcOutageAt(), outage);
        vm.etch(address(0x0A02), keyService);
        // the views say the same as finalize: nothing opens before the day is over
        assertEq(v.opensAt(ID), outage + 1 days);
        vm.warp(outage + 1 days - 1);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Armed));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, outage + 1 days));
        v.finalize(ID);
        // the owner had the day: a check-in now restarts the quiet clock
        uint64 d = _deadline();
        v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
        assertEq(v.opensAt(ID), uint64(vm.getBlockTimestamp()) + 1 days);
    }

    /// Anyone may record an outage with no capsule due, so it counts even when nobody finalises during it; a call while
    /// both precompiles answer records nothing (security review, round 3).
    function test_anyone_can_record_an_outage_but_only_a_real_one() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 30 days);
        vm.expectRevert(CapsuleVault.PqcAnswering.selector);
        v.noteOutage();
        assertEq(v.pqcOutageAt(), 0);
        uint256 minGas = v.FINALIZE_MIN_GAS();
        bytes memory verify = address(0x0A01).code;
        vm.etch(address(0x0A01), hex"");
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NeedsGas.selector, minGas));
        v.noteOutage{gas: 100_000}();
        uint64 outage = uint64(vm.getBlockTimestamp());
        vm.expectEmit(false, false, false, true);
        emit CapsuleVault.PqcOutage(outage);
        vm.prank(dave);
        v.noteOutage();
        assertEq(v.pqcOutageAt(), outage);
        vm.etch(address(0x0A01), verify);
        // a capsule due during the outage, or just after it, still waits the day
        vm.warp(outage + 30 days - 1 hours);
        assertEq(v.opensAt(ID), uint64(T0) + 30 days);
        vm.warp(T0 + 30 days);
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    function test_an_outage_moves_a_due_time_that_falls_inside_its_grace_day() public {
        _create(CapsuleVault.Mode.AtTime, uint64(vm.getBlockTimestamp() + 2 hours), 0, 0);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        uint64 outage = uint64(vm.getBlockTimestamp());
        vm.etch(address(0x0A02), keyService);
        assertEq(v.opensAt(ID), outage + 1 days, "due in two hours, but not before the grace day ends");
        vm.warp(outage + 3 hours);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, outage + 1 days));
        v.finalize(ID);
        vm.warp(outage + 1 days);
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    function test_a_silent_signature_check_alone_is_an_outage_too() public {
        _create(CapsuleVault.Mode.AtTime, uint64(vm.getBlockTimestamp() + 1 days), 0, 0);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        bytes memory verify = address(0x0A01).code;
        vm.etch(address(0x0A01), hex"");
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Armed));
        assertEq(v.pqcOutageAt(), uint64(vm.getBlockTimestamp()));
        vm.etch(address(0x0A01), verify);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    /// Nobody can fake an outage by giving finalize too little gas for the check: below the minimum it refuses, and
    /// at the minimum the precompiles have plenty and answer.
    function test_an_outage_cannot_be_faked_by_starving_the_check_of_gas() public {
        _create(CapsuleVault.Mode.AtTime, uint64(vm.getBlockTimestamp() + 1 days), 0, 0);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        uint256 minGas = v.FINALIZE_MIN_GAS();
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NeedsGas.selector, minGas));
        v.finalize{gas: 100_000}(ID);
        v.finalize{gas: 400_000}(ID);
        assertEq(v.pqcOutageAt(), 0, "no outage recorded");
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    function test_owner_cancel_stops_release() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        _request(bob);
        (uint64 d, bytes memory s) = _owner(keccak256("cancel"));
        vm.expectEmit(true, true, false, true);
        emit CapsuleVault.Cancelled(ID, alice, uint64(vm.getBlockTimestamp()));
        v.cancel(alice, ID, d, s);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        vm.expectRevert(_wrong(CapsuleVault.Status.Cancelled));
        v.finalize(ID);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Cancelled));
        assertEq(v.opensAt(ID), 0);
    }

    /// The deadline case for capsules: a release the owner signed but the relay never sent cannot open the capsule
    /// days later, after the owner gave up on it (before deadlines, it stayed usable until the owner's next action).
    function test_a_held_back_release_cannot_open_the_capsule_later() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        (uint64 d, bytes memory held) = _owner(keccak256("releaseNow"));
        vm.warp(vm.getBlockTimestamp() + 2 days);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, d));
        v.releaseNow(alice, ID, d, held);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Armed));
    }

    function test_non_guardian_cannot_request() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address eve = makeAddr("eve");
        _key(eve);
        uint64 d = _deadline();
        bytes memory s = _sig(v, eve, d, _act(keccak256("request")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotGuardian.selector, ID, eve));
        v.request(eve, ID, d, s);
        // nor can the owner pose as a guardian
        bytes memory so = _sig(v, alice, d, _act(keccak256("request")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotGuardian.selector, ID, alice));
        v.request(alice, ID, d, so);
    }

    function test_guardian_forged_by_classical_sender_fails() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        uint64 d = _deadline();
        bytes memory forged = _forged(v, bob, d, _act(keccak256("request")), dave);
        vm.prank(bob); // even sent from bob's own EVM account, the PQ signature is what counts
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, bob));
        v.request(bob, ID, d, forged);
    }

    function test_if_quiet_check_in_resets() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 180 days);
        uint64 first = v.opensAt(ID);
        assertEq(first, uint64(vm.getBlockTimestamp() + 180 days));
        vm.warp(vm.getBlockTimestamp() + 100 days);
        uint64 d = _deadline();
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.CheckedIn(alice, uint64(vm.getBlockTimestamp()));
        v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
        assertEq(v.lastCheckIn(alice), uint64(vm.getBlockTimestamp()));
        assertEq(v.opensAt(ID), uint64(vm.getBlockTimestamp() + 180 days));
        vm.warp(vm.getBlockTimestamp() + 179 days);
        vm.expectRevert();
        v.finalize(ID);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.Released(ID, uint64(vm.getBlockTimestamp()), "quiet");
        v.finalize(ID);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Released));
    }

    function test_a_check_in_before_the_capsule_was_made_does_not_shorten_it() public {
        uint64 d = _deadline();
        v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
        vm.warp(vm.getBlockTimestamp() + 50 days);
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 180 days);
        assertEq(v.opensAt(ID), uint64(vm.getBlockTimestamp() + 180 days));
    }

    /// Until a release is finalised the owner keeps control: a late check-in wins even after the time ran out.
    function test_a_late_check_in_still_wins_over_an_unfinalised_release() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 1 days);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Released));
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Armed), "nothing is released until finalised");
        uint64 d = _deadline();
        v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
        assertEq(uint8(v.effectiveStatus(ID)), uint8(CapsuleVault.Status.Armed));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, uint64(vm.getBlockTimestamp() + 1 days)));
        v.finalize(ID);
    }

    function test_check_in_replay_reverts() public {
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn"))));
        v.checkIn(alice, d, s);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.checkIn(alice, d, s);
    }

    function test_someone_else_cannot_check_in_for_the_owner() public {
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, 30 days);
        uint64 d = _deadline();
        bytes memory forged = _forged(v, alice, d, keccak256(abi.encode(keccak256("checkIn"))), bob);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.checkIn(alice, d, forged);
        assertEq(v.lastCheckIn(alice), 0);
    }

    function test_guardian_cannot_cancel_reject_change_or_release() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        _request(bob);
        uint64 d = _deadline();
        bytes memory s = _sig(v, bob, d, _act(keccak256("releaseNow")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotOwner.selector, ID));
        v.releaseNow(bob, ID, d, s);
        bytes memory c = _sig(v, bob, d, _act(keccak256("cancel")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotOwner.selector, ID));
        v.cancel(bob, ID, d, c);
        bytes memory r = _sig(v, bob, d, _act(keccak256("reject")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotOwner.selector, ID));
        v.reject(bob, ID, d, r);
        address[] memory g = new address[](1);
        g[0] = carol;
        bytes memory sg =
            _sig(v, bob, d, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(1), keccak256("p"))));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotOwner.selector, ID));
        v.setGuardians(bob, ID, g, 1, keccak256("p"), d, sg);
    }

    function test_owner_release_now() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        _request(bob);
        (uint64 d, bytes memory s) = _owner(keccak256("releaseNow"));
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.Released(ID, uint64(vm.getBlockTimestamp()), "owner");
        v.releaseNow(alice, ID, d, s);
        (CapsuleVault.Capsule memory cap,) = v.capsule(ID);
        assertEq(uint8(cap.status), uint8(CapsuleVault.Status.Released));
        assertEq(cap.releasedAt, uint64(vm.getBlockTimestamp()));
        (uint64 dc, bytes memory c) = _owner(keccak256("cancel"));
        vm.expectRevert(_wrong(CapsuleVault.Status.Released));
        v.cancel(alice, ID, dc, c);
    }

    function test_nothing_moves_a_finished_capsule() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        (uint64 d, bytes memory s) = _owner(keccak256("cancel"));
        v.cancel(alice, ID, d, s);
        (uint64 d2, bytes memory s2) = _owner(keccak256("releaseNow"));
        vm.expectRevert(_wrong(CapsuleVault.Status.Cancelled));
        v.releaseNow(alice, ID, d2, s2);
        uint64 d3 = _deadline();
        bytes memory s3 = _sig(v, bob, d3, _act(keccak256("request")));
        vm.expectRevert(_wrong(CapsuleVault.Status.Cancelled));
        v.request(bob, ID, d3, s3);
        address[] memory g = _guardians();
        bytes memory s4 = _sig(v, alice, d3, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(2), PLAN)));
        vm.expectRevert(_wrong(CapsuleVault.Status.Cancelled));
        v.setGuardians(alice, ID, g, 2, PLAN, d3, s4);
    }

    function test_actions_on_a_capsule_that_does_not_exist() public {
        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NoCapsule.selector, none));
        v.finalize(none);
        assertEq(uint8(v.effectiveStatus(none)), uint8(CapsuleVault.Status.None));
        assertEq(v.opensAt(none), 0);
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("cancel"), none)));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NoCapsule.selector, none));
        v.cancel(alice, none, d, s);
    }

    function test_replace_guardians() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address[] memory g = new address[](2);
        g[0] = carol;
        g[1] = dave;
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(2), keccak256("plan2")));
        vm.expectEmit(true, false, false, true);
        emit CapsuleVault.GuardiansSet(ID, g, 2, keccak256("plan2"));
        v.setGuardians(alice, ID, g, 2, keccak256("plan2"), d, _sig(v, alice, d, a));
        assertFalse(v.isGuardian(ID, bob));
        assertTrue(v.isGuardian(ID, carol));
        (CapsuleVault.Capsule memory c, address[] memory now_) = v.capsule(ID);
        assertEq(now_.length, 2);
        assertEq(c.planHash, keccak256("plan2"));
        bytes memory s = _sig(v, bob, d, _act(keccak256("request")));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotGuardian.selector, ID, bob));
        v.request(bob, ID, d, s);
    }

    function test_guardians_signed_in_one_order_cannot_be_sent_in_another() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address[] memory g = new address[](2);
        g[0] = carol;
        g[1] = dave;
        address[] memory swapped = new address[](2);
        swapped[0] = dave;
        swapped[1] = carol;
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, keccak256(abi.encode(keccak256("setGuardians"), ID, g, uint8(1), PLAN)));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setGuardians(alice, ID, swapped, 1, PLAN, d, s);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setGuardians(alice, ID, g, 2, PLAN, d, s);
    }

    function test_bad_plans_rejected() public {
        address[] memory g = _guardians();
        address[] memory dup = new address[](2);
        dup[0] = bob;
        dup[1] = bob;
        address[] memory self = new address[](1);
        self[0] = alice;
        address[] memory zero = new address[](1);
        address[] memory none = new address[](0);
        address[] memory many = new address[](17);
        for (uint256 i = 0; i < many.length; i++) {
            many[i] = address(uint160(0x1000 + i));
        }
        _expectBadPlan(CapsuleVault.Mode.AtTime, g, 2, uint64(vm.getBlockTimestamp()), 0, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 2, 0, 1 hours - 1, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 2, 0, 365 days + 1, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.IfQuiet, g, 2, 0, 0, 1 days - 1, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.IfQuiet, g, 2, 0, 0, 5 * 365 days + 1, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 4, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 0, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, dup, 1, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, self, 1, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, zero, 1, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, none, 1, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, many, 1, 0, 7 days, 0, ACCESS);
        _expectBadPlan(CapsuleVault.Mode.AfterWait, g, 2, 0, 7 days, 0, 0);
    }

    /// Replacing guardians follows the same rules as choosing them (mutation testing: nothing checked this before).
    function test_replacing_guardians_follows_the_same_rules() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address[] memory dup = new address[](2);
        (dup[0], dup[1]) = (carol, carol);
        address[] memory self = new address[](1);
        self[0] = alice;
        address[] memory zero = new address[](1);
        address[] memory none = new address[](0);
        address[] memory many = new address[](17);
        for (uint256 i = 0; i < many.length; i++) {
            many[i] = address(uint160(0x2000 + i));
        }
        address[] memory two = new address[](2);
        (two[0], two[1]) = (carol, dave);
        _expectBadGuardians(dup, 1);
        _expectBadGuardians(self, 1);
        _expectBadGuardians(zero, 1);
        _expectBadGuardians(none, 1);
        _expectBadGuardians(many, 1);
        _expectBadGuardians(two, 0);
        _expectBadGuardians(two, 3);
        assertTrue(v.isGuardian(ID, bob), "nothing changed");
    }

    function _expectBadGuardians(address[] memory g, uint8 t) internal {
        vm.expectRevert(CapsuleVault.BadPlan.selector);
        v.setGuardians(alice, ID, g, t, PLAN, _deadline(), hex"00");
    }

    function test_the_limits_themselves_are_accepted() public {
        address[] memory many = new address[](16);
        for (uint256 i = 0; i < many.length; i++) {
            many[i] = address(uint160(0x1000 + i));
        }
        uint64 d = _deadline();
        bytes32 a = keccak256(
            abi.encode(
                keccak256("create"),
                ID,
                CapsuleVault.Mode.AfterWait,
                many,
                uint8(16),
                uint64(0),
                uint64(1 hours),
                uint64(0),
                ACCESS,
                PLAN
            )
        );
        v.create(alice, ID, CapsuleVault.Mode.AfterWait, many, 16, 0, 1 hours, 0, ACCESS, PLAN, d, _sig(v, alice, d, a));
        (CapsuleVault.Capsule memory c, address[] memory g) = v.capsule(ID);
        assertEq(g.length, 16);
        assertEq(c.threshold, 16);
    }

    function _expectBadPlan(
        CapsuleVault.Mode m,
        address[] memory g,
        uint8 t,
        uint64 at,
        uint64 w,
        uint64 q,
        uint64 access
    ) internal {
        vm.expectRevert(CapsuleVault.BadPlan.selector);
        v.create(alice, ID, m, g, t, at, w, q, access, PLAN, _deadline(), hex"00");
    }

    /// Someone who learns a capsule's id before it is on chain (the relay sending its create, the server holding its
    /// guardian invites) cannot create a capsule under that id first: the id starts with the owner's address.
    function test_a_capsule_id_starts_with_its_owners_address() public {
        address[] memory g = new address[](1);
        g[0] = carol;
        uint64 d = _deadline();
        bytes32 a = keccak256(
            abi.encode(
                keccak256("create"),
                ID,
                CapsuleVault.Mode.AfterWait,
                g,
                uint8(1),
                uint64(0),
                uint64(7 days),
                uint64(0),
                ACCESS,
                PLAN
            )
        );
        bytes memory theirs = _sig(v, bob, d, a);
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.BadId.selector, ID));
        v.create(bob, ID, CapsuleVault.Mode.AfterWait, g, 1, 0, 7 days, 0, ACCESS, PLAN, d, theirs);
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0); // the owner's own create still lands
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.Armed));
    }

    function test_create_twice_reverts() public {
        _create(CapsuleVault.Mode.AfterWait, 0, 7 days, 0);
        address[] memory g = _guardians();
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.CapsuleExists.selector, ID));
        v.create(alice, ID, CapsuleVault.Mode.AfterWait, g, 2, 0, 7 days, 0, ACCESS, PLAN, d, hex"00");
    }

    function test_a_forged_create_is_refused() public {
        address[] memory g = _guardians();
        uint64 d = _deadline();
        bytes memory forged = _forged(v, alice, d, _aCreate(CapsuleVault.Mode.AfterWait, g, 2, 0, 7 days, 0), bob);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.create(alice, ID, CapsuleVault.Mode.AfterWait, g, 2, 0, 7 days, 0, ACCESS, PLAN, d, forged);
        assertEq(uint8(_status()), uint8(CapsuleVault.Status.None));
    }
}
