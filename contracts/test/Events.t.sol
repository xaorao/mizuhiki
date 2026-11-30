// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {MizuhikiRegistry} from "../src/MizuhikiRegistry.sol";
import {AnchorBook} from "../src/AnchorBook.sol";
import {CapsuleVault} from "../src/CapsuleVault.sol";

/// A pqcVerify that says yes to everything: what is left to refuse a signature is the contract's own checks.
contract YesVerify {
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(true);
    }
}

/// The exact events every registry write emits, and nothing more. The indexer rebuilds names, cards and rooms from
/// these logs alone (services/indexer), so a missing, extra or wrong event is a wrong page for everyone. Also the
/// fixed numbers the app and the threat model rely on, and the second-name rules.
contract EventsTest is Base {
    MizuhikiRegistry internal reg;
    bytes32 internal constant CARD = keccak256("card");
    bytes32 internal constant CARD2 = keccak256("card-2");
    bytes32 internal constant SECRET = keccak256("s");
    bytes32 internal constant MH = keccak256("members");
    bytes32 internal constant DH = keccak256("distribution");
    bytes32 internal ROOM;

    function setUp() public override {
        super.setUp();
        reg = new MizuhikiRegistry();
        ROOM = _roomId(alice, "room-1");
    }

    // ---- helpers ----------------------------------------------------------------------------

    function _commit(string memory name, address owner) internal {
        reg.commit(keccak256(abi.encode(name, owner, SECRET)));
        vm.warp(vm.getBlockTimestamp() + reg.MIN_COMMIT_AGE());
    }

    function _register(address owner, string memory name) internal {
        _commit(name, owner);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("register"), keccak256(bytes(name)), CARD));
        reg.register(owner, name, CARD, SECRET, d, _sig(reg, owner, d, a));
    }

    function _claimSig(address owner, string memory name, bool primary, uint64 d) internal returns (bytes memory) {
        return _sig(reg, owner, d, keccak256(abi.encode(keccak256("claimName"), keccak256(bytes(name)), primary)));
    }

    function _createRoom() internal {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), ROOM, MH, DH));
        reg.createRoom(alice, ROOM, MH, DH, d, _sig(reg, alice, d, a));
    }

    struct Want {
        bytes32[] topics;
        bytes data;
    }

    function _t(bytes32 a) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](1);
        t[0] = a;
    }

    function _t(bytes32 a, bytes32 b) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](2);
        (t[0], t[1]) = (a, b);
    }

    function _t(bytes32 a, bytes32 b, bytes32 c) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](3);
        (t[0], t[1], t[2]) = (a, b, c);
    }

    function _t(bytes32 a, bytes32 b, bytes32 c, bytes32 e) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](4);
        (t[0], t[1], t[2], t[3]) = (a, b, c, e);
    }

    function _a(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// The logs since the last recordLogs are exactly `want`, in order, all from `emitter`.
    function _exactly(address emitter, Want[] memory want) internal {
        Vm.Log[] memory got = vm.getRecordedLogs();
        assertEq(got.length, want.length, "number of events");
        for (uint256 i = 0; i < want.length; i++) {
            assertEq(got[i].emitter, emitter, "emitter");
            assertEq(got[i].topics.length, want[i].topics.length, "topic count");
            for (uint256 j = 0; j < want[i].topics.length; j++) {
                assertEq(got[i].topics[j], want[i].topics[j], "topic");
            }
            assertEq(got[i].data, want[i].data, "data");
        }
    }

    function _nameClaimed(string memory name, address owner, bool primary) internal pure returns (Want memory) {
        return
            Want(
                _t(MizuhikiRegistry.NameClaimed.selector, keccak256(bytes(name)), _a(owner)), abi.encode(name, primary)
            );
    }

    function _primarySet(address owner, bytes32 h) internal pure returns (Want memory) {
        return Want(_t(MizuhikiRegistry.PrimaryNameSet.selector, _a(owner), h), "");
    }

    function _cardSet(address owner, bytes32 card) internal pure returns (Want memory) {
        return Want(_t(MizuhikiRegistry.CardSet.selector, _a(owner)), abi.encode(card));
    }

    function _role(address member, uint8 role, address by) internal view returns (Want memory) {
        return Want(_t(MizuhikiRegistry.RoomRole.selector, ROOM, _a(member)), abi.encode(role, by));
    }

    function _epoch(uint64 epoch, address by, bytes32 mh, bytes32 dh, bytes32 reason)
        internal
        view
        returns (Want memory)
    {
        return Want(
            _t(MizuhikiRegistry.RoomEpoch.selector, ROOM, bytes32(uint256(epoch)), _a(by)), abi.encode(mh, dh, reason)
        );
    }

    // ---- names ------------------------------------------------------------------------------

    function test_commit_emits_its_time() public {
        bytes32 c = keccak256(abi.encode("aria", alice, SECRET));
        vm.recordLogs();
        reg.commit(c);
        Want[] memory w = new Want[](1);
        w[0] = Want(_t(MizuhikiRegistry.Committed.selector, c), abi.encode(uint64(vm.getBlockTimestamp())));
        _exactly(address(reg), w);
    }

    /// A reservation still usable keeps its time when sent again, up to and including its last second; one second later
    /// it has expired and is recorded afresh.
    function test_commit_again_at_the_last_usable_second_keeps_its_time() public {
        bytes32 c = keccak256(abi.encode("aria", alice, SECRET));
        reg.commit(c);
        uint64 first = uint64(vm.getBlockTimestamp());
        vm.warp(first + reg.MAX_COMMIT_AGE());
        vm.recordLogs();
        reg.commit(c);
        assertEq(vm.getRecordedLogs().length, 0, "no new reservation at the last usable second");
        assertEq(reg.commitTime(c), first);
        vm.warp(first + reg.MAX_COMMIT_AGE() + 1);
        reg.commit(c);
        assertEq(reg.commitTime(c), first + reg.MAX_COMMIT_AGE() + 1);
    }

    function test_register_emits_card_name_and_primary() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("register"), keccak256("aria"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.recordLogs();
        reg.register(alice, "aria", CARD, SECRET, d, s);
        Want[] memory w = new Want[](3);
        w[0] = _cardSet(alice, CARD);
        w[1] = _nameClaimed("aria", alice, true);
        w[2] = _primarySet(alice, keccak256("aria"));
        _exactly(address(reg), w);
    }

    function test_register_again_keeps_the_first_primary() public {
        _register(alice, "aria");
        _commit("aria.two", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("register"), keccak256("aria.two"), CARD2));
        bytes memory s = _sig(reg, alice, d, a);
        vm.recordLogs();
        reg.register(alice, "aria.two", CARD2, SECRET, d, s);
        Want[] memory w = new Want[](2);
        w[0] = _cardSet(alice, CARD2);
        w[1] = _nameClaimed("aria.two", alice, false);
        _exactly(address(reg), w);
        assertEq(reg.primaryName(alice), keccak256("aria"));
        assertEq(reg.cardHashOf(alice), CARD2);
    }

    function test_claimName_first_name_is_primary_with_its_event() public {
        _commit("mila", alice);
        uint64 d = _deadline();
        bytes memory s = _claimSig(alice, "mila", false, d);
        vm.recordLogs();
        reg.claimName(alice, "mila", false, SECRET, d, s);
        Want[] memory w = new Want[](2);
        w[0] = _nameClaimed("mila", alice, true);
        w[1] = _primarySet(alice, keccak256("mila"));
        _exactly(address(reg), w);
    }

    function test_claimName_second_name_not_primary_emits_no_primary_change() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        bytes memory s = _claimSig(alice, "aria.studio", false, d);
        vm.recordLogs();
        reg.claimName(alice, "aria.studio", false, SECRET, d, s);
        Want[] memory w = new Want[](1);
        w[0] = _nameClaimed("aria.studio", alice, false);
        _exactly(address(reg), w);
        assertEq(reg.primaryName(alice), keccak256("aria"));
    }

    function test_claimName_second_name_as_primary_moves_it() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        bytes memory s = _claimSig(alice, "aria.studio", true, d);
        vm.recordLogs();
        reg.claimName(alice, "aria.studio", true, SECRET, d, s);
        Want[] memory w = new Want[](2);
        w[0] = _nameClaimed("aria.studio", alice, true);
        w[1] = _primarySet(alice, keccak256("aria.studio"));
        _exactly(address(reg), w);
        assertEq(reg.primaryName(alice), keccak256("aria.studio"));
    }

    function test_claimName_cannot_take_a_held_name() public {
        _register(alice, "aria");
        _commit("aria", bob);
        uint64 d = _deadline();
        bytes memory s = _claimSig(bob, "aria", false, d);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NameTaken.selector, keccak256("aria")));
        reg.claimName(bob, "aria", false, SECRET, d, s);
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
    }

    function test_claimName_needs_a_reservation() public {
        _register(alice, "aria");
        uint64 d = _deadline();
        bytes memory s = _claimSig(alice, "aria.studio", false, d);
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.claimName(alice, "aria.studio", false, SECRET, d, s);
        // A reservation for someone else, or with another secret, is not hers either.
        reg.commit(keccak256(abi.encode("aria.studio", bob, SECRET)));
        reg.commit(keccak256(abi.encode("aria.studio", alice, keccak256("other"))));
        vm.warp(vm.getBlockTimestamp() + reg.MIN_COMMIT_AGE());
        d = _deadline();
        s = _claimSig(alice, "aria.studio", false, d);
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.claimName(alice, "aria.studio", false, SECRET, d, s);
    }

    function test_claimName_uses_up_its_reservation() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        reg.claimName(alice, "aria.studio", false, SECRET, d, _claimSig(alice, "aria.studio", false, d));
        bytes32 r = keccak256(abi.encode(keccak256("releaseName"), keccak256("aria.studio")));
        reg.releaseName(alice, "aria.studio", d, _sig(reg, alice, d, r));
        // Released, but the reservation is gone: claiming it again needs a new one.
        bytes memory s = _claimSig(alice, "aria.studio", false, d);
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.claimName(alice, "aria.studio", false, SECRET, d, s);
    }

    function test_release_emits_primary_cleared_then_released() public {
        _register(alice, "aria");
        uint64 d = _deadline();
        bytes32 r = keccak256(abi.encode(keccak256("releaseName"), keccak256("aria")));
        bytes memory s = _sig(reg, alice, d, r);
        vm.recordLogs();
        reg.releaseName(alice, "aria", d, s);
        Want[] memory w = new Want[](2);
        w[0] = _primarySet(alice, bytes32(0));
        w[1] = Want(_t(MizuhikiRegistry.NameReleased.selector, keccak256("aria"), _a(alice)), abi.encode("aria"));
        _exactly(address(reg), w);
    }

    /// Releasing a name that is not the primary leaves the primary alone, whichever way the two hashes compare.
    function test_release_of_another_name_keeps_the_primary_either_side() public {
        _register(alice, "aria");
        bytes32 p = keccak256("aria");
        string[2] memory picks;
        string[8] memory cand = ["aria.1", "aria.2", "aria.3", "aria.4", "aria.5", "aria.6", "aria.7", "aria.8"];
        for (uint256 i = 0; i < cand.length; i++) {
            bool above = uint256(keccak256(bytes(cand[i]))) > uint256(p);
            uint256 slot = above ? 0 : 1;
            if (bytes(picks[slot]).length == 0) picks[slot] = cand[i];
        }
        for (uint256 k = 0; k < 2; k++) {
            string memory n = picks[k];
            assertGt(bytes(n).length, 0, "a candidate on each side of the primary's hash");
            _commit(n, alice);
            uint64 d = _deadline();
            reg.claimName(alice, n, false, SECRET, d, _claimSig(alice, n, false, d));
            bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("releaseName"), keccak256(bytes(n)))));
            vm.recordLogs();
            reg.releaseName(alice, n, d, s);
            Want[] memory w = new Want[](1);
            w[0] = Want(_t(MizuhikiRegistry.NameReleased.selector, keccak256(bytes(n)), _a(alice)), abi.encode(n));
            _exactly(address(reg), w);
            assertEq(reg.primaryName(alice), p);
        }
    }

    function test_set_primary_and_card_emit_one_event_each() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        reg.claimName(alice, "aria.studio", false, SECRET, d, _claimSig(alice, "aria.studio", false, d));
        bytes memory sp =
            _sig(reg, alice, d, keccak256(abi.encode(keccak256("setPrimaryName"), keccak256("aria.studio"))));
        vm.recordLogs();
        reg.setPrimaryName(alice, "aria.studio", d, sp);
        Want[] memory w = new Want[](1);
        w[0] = _primarySet(alice, keccak256("aria.studio"));
        _exactly(address(reg), w);
        bytes memory sc = _sig(reg, alice, d, keccak256(abi.encode(keccak256("setCard"), CARD2)));
        vm.recordLogs();
        reg.setCard(alice, CARD2, d, sc);
        w[0] = _cardSet(alice, CARD2);
        _exactly(address(reg), w);
        assertEq(reg.cardHashOf(alice), CARD2);
    }

    // ---- rooms ------------------------------------------------------------------------------

    function test_createRoom_emits_created_owner_and_first_epoch() public {
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("createRoom"), ROOM, MH, DH)));
        vm.recordLogs();
        reg.createRoom(alice, ROOM, MH, DH, d, s);
        Want[] memory w = new Want[](3);
        w[0] = Want(_t(MizuhikiRegistry.RoomCreated.selector, ROOM, _a(alice)), abi.encode(MH, DH));
        w[1] = _role(alice, reg.ROLE_OWNER(), alice);
        w[2] = _epoch(1, alice, MH, DH, "created");
        _exactly(address(reg), w);
    }

    function test_rotateRoom_stores_and_emits_the_new_epoch() public {
        _createRoom();
        bytes32 mh2 = keccak256("members-2");
        bytes32 dh2 = keccak256("distribution-2");
        uint64 d = _deadline();
        bytes memory s = _sig(
            reg, alice, d, keccak256(abi.encode(keccak256("rotateRoom"), ROOM, uint64(2), mh2, dh2, bytes32("removed")))
        );
        vm.recordLogs();
        reg.rotateRoom(alice, ROOM, 2, mh2, dh2, "removed", d, s);
        Want[] memory w = new Want[](1);
        w[0] = _epoch(2, alice, mh2, dh2, "removed");
        _exactly(address(reg), w);
        (address owner, uint64 epoch, bytes32 mh, bytes32 dh, bool closed) = reg.rooms(ROOM);
        assertEq(owner, alice);
        assertEq(epoch, 2);
        assertEq(mh, mh2);
        assertEq(dh, dh2);
        assertFalse(closed);
    }

    function test_setRole_emits_the_role_and_who_set_it() public {
        _createRoom();
        uint64 d = _deadline();
        uint8 admin = reg.ROLE_ADMIN();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("setRole"), ROOM, bob, admin)));
        vm.recordLogs();
        reg.setRole(alice, ROOM, bob, admin, d, s);
        Want[] memory w = new Want[](1);
        w[0] = _role(bob, admin, alice);
        _exactly(address(reg), w);
        assertEq(reg.roleOf(ROOM, bob), admin);
    }

    function test_transferRoom_emits_both_roles() public {
        _createRoom();
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("transferRoom"), ROOM, bob)));
        vm.recordLogs();
        reg.transferRoom(alice, ROOM, bob, d, s);
        Want[] memory w = new Want[](2);
        w[0] = _role(bob, reg.ROLE_OWNER(), alice);
        w[1] = _role(alice, reg.ROLE_ADMIN(), alice);
        _exactly(address(reg), w);
    }

    function test_closeRoom_emits_closed() public {
        _createRoom();
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("closeRoom"), ROOM)));
        vm.recordLogs();
        reg.closeRoom(alice, ROOM, d, s);
        Want[] memory w = new Want[](1);
        w[0] = Want(_t(MizuhikiRegistry.RoomClosed.selector, ROOM, _a(alice)), "");
        _exactly(address(reg), w);
    }

    function test_publish_emits_exactly_what_was_signed() public {
        uint64 d = _deadline();
        bytes32 kind = "form";
        bytes32 id = keccak256("form-1");
        bytes32 h = keccak256("content");
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("publish"), kind, id, h, true)));
        vm.recordLogs();
        reg.publish(alice, kind, id, h, true, d, s);
        Want[] memory w = new Want[](1);
        w[0] = Want(_t(MizuhikiRegistry.Published.selector, _a(alice), kind, id), abi.encode(h, true));
        _exactly(address(reg), w);
    }

    // ---- the fixed numbers ------------------------------------------------------------------

    /// The numbers the app, the threat model and the README state, pinned here so that changing one is a decision
    /// and not an accident: tests that read them from the contract would follow a wrong value.
    function test_the_fixed_numbers_are_the_documented_ones() public {
        CapsuleVault v = new CapsuleVault();
        AnchorBook b = new AnchorBook();
        assertEq(reg.MAX_VALIDITY(), 1 hours);
        assertEq(v.MAX_VALIDITY(), 1 hours);
        assertEq(b.MAX_VALIDITY(), 1 hours);
        assertEq(reg.MIN_COMMIT_AGE(), 2 minutes);
        assertEq(reg.MAX_COMMIT_AGE(), 1 days);
        assertEq(v.OUTAGE_GRACE(), 1 days);
        assertEq(v.FINALIZE_MIN_GAS(), 120_000);
        assertEq(reg.DOMAIN(), keccak256("MIZUHIKI_PQ_AUTH_V2"));
        assertEq(reg.ROLE_NONE(), 0);
        assertEq(reg.ROLE_MEMBER(), 1);
        assertEq(reg.ROLE_ADMIN(), 2);
        assertEq(reg.ROLE_OWNER(), 3);
    }

    function test_a_deadline_an_hour_and_a_second_ahead_is_refused() public {
        uint64 t = uint64(vm.getBlockTimestamp());
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory far = _sig(reg, alice, t + 3601, a);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, t + 3601, t + 3600));
        reg.setCard(alice, CARD, t + 3601, far);
        reg.setCard(alice, CARD, t + 3600, _sig(reg, alice, t + 3600, a));
        assertEq(reg.cardHashOf(alice), CARD);
    }

    /// A signature of the wrong length is refused by the contract itself, even if the precompile would say yes.
    function test_a_wrong_length_signature_is_refused_before_the_precompile_is_trusted() public {
        vm.etch(address(0x0A01), type(YesVerify).runtimeCode);
        uint64 d = _deadline();
        bytes memory short = new bytes(4626);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        reg.setCard(alice, CARD, d, short);
        bytes memory long = new bytes(4628);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        reg.setCard(alice, CARD, d, long);
        // The same yes, with the right length, is accepted: only the length check refused the others.
        reg.setCard(alice, CARD, d, new bytes(4627));
        assertEq(reg.cardHashOf(alice), CARD);
    }
}
