// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {MizuhikiRegistry} from "../src/MizuhikiRegistry.sol";

contract RegistryTest is Base {
    MizuhikiRegistry internal reg;
    bytes32 internal constant CARD = keccak256("card");
    bytes32 internal constant SECRET = keccak256("s");
    bytes32 internal ROOM;

    function setUp() public override {
        super.setUp();
        ROOM = _roomId(alice, "room-1");
        reg = new MizuhikiRegistry();
    }

    // ---- helpers ----------------------------------------------------------------------------

    function _c(string memory name, address owner) internal pure returns (bytes32) {
        return keccak256(abi.encode(name, owner, SECRET));
    }

    function _age() internal {
        vm.warp(vm.getBlockTimestamp() + reg.MIN_COMMIT_AGE());
        vm.roll(vm.getBlockNumber() + 46);
    }

    function _commit(string memory name, address owner) internal {
        reg.commit(_c(name, owner));
        _age();
    }

    function _aRegister(string memory name) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("register"), keccak256(bytes(name)), CARD));
    }

    function _register(address owner, string memory name) internal {
        _commit(name, owner);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, owner, d, _aRegister(name));
        vm.prank(relayer);
        reg.register(owner, name, CARD, SECRET, d, s);
    }

    function _bad(address who) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(PqAuth.BadSignature.selector, who);
    }

    // ---- names ------------------------------------------------------------------------------

    function test_register_relayed() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes memory sig = _sig(reg, alice, d, _aRegister("aria"));
        vm.expectEmit(true, true, false, true);
        emit MizuhikiRegistry.NameClaimed(keccak256("aria"), alice, "aria", true);
        vm.prank(relayer);
        reg.register(alice, "aria", CARD, SECRET, d, sig);
        (address o, bytes32 c) = reg.resolve("aria");
        assertEq(o, alice);
        assertEq(c, CARD);
        assertEq(reg.cardHashOf(alice), CARD);
        assertEq(reg.primaryName(alice), keccak256("aria"));
        assertEq(reg.nonceOf(alice), 1);
        assertEq(reg.nonceOf(relayer), 0, "the relayer gains nothing and spends no nonce");
        assertEq(reg.commitTime(_c("aria", alice)), 0, "a used commitment is gone");
    }

    function test_names_rules() public view {
        assertTrue(reg.isValidName("aria"));
        assertTrue(reg.isValidName("abc"));
        assertTrue(reg.isValidName("north.studio"));
        assertTrue(reg.isValidName("a_b-c"));
        assertTrue(reg.isValidName("0x1"));
        assertTrue(reg.isValidName("abcdefghijabcdefghijabcdefghij")); // 30
        assertFalse(reg.isValidName(""));
        assertFalse(reg.isValidName("ab"));
        assertFalse(reg.isValidName("Aria"));
        assertFalse(reg.isValidName(".aria"));
        assertFalse(reg.isValidName("aria-"));
        assertFalse(reg.isValidName("_ar"));
        assertFalse(reg.isValidName("ar ia"));
        assertFalse(reg.isValidName("ari@"));
        assertFalse(reg.isValidName(unicode"arïa"));
        assertFalse(reg.isValidName("abcdefghijabcdefghijabcdefghija")); // 31
    }

    function test_register_needs_a_commitment_at_least_the_minimum_age_old() public {
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRegister("aria"));
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.register(alice, "aria", CARD, SECRET, d, s);
        reg.commit(_c("aria", alice));
        uint64 usableAt = uint64(vm.getBlockTimestamp()) + reg.MIN_COMMIT_AGE();
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.CommitmentTooNew.selector, usableAt));
        reg.register(alice, "aria", CARD, SECRET, d, s);
        vm.warp(usableAt - 1);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.CommitmentTooNew.selector, usableAt));
        reg.register(alice, "aria", CARD, SECRET, d, s);
        vm.warp(usableAt);
        reg.register(alice, "aria", CARD, SECRET, d, s);
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
    }

    function test_a_commitment_older_than_a_day_is_no_longer_usable() public {
        reg.commit(_c("aria", alice));
        vm.warp(vm.getBlockTimestamp() + reg.MAX_COMMIT_AGE() + 1);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRegister("aria"));
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.register(alice, "aria", CARD, SECRET, d, s);
    }

    function test_a_commitment_exactly_a_day_old_still_works() public {
        reg.commit(_c("aria", alice));
        vm.warp(vm.getBlockTimestamp() + reg.MAX_COMMIT_AGE());
        uint64 d = _deadline();
        reg.register(alice, "aria", CARD, SECRET, d, _sig(reg, alice, d, _aRegister("aria")));
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
    }

    function test_frontrunner_cannot_take_name() public {
        _commit("aria", alice);
        // bob saw the reveal and tries at once with his own fresh commitment
        reg.commit(_c("aria", bob));
        uint64 d = _deadline();
        bytes memory sb = _sig(reg, bob, d, _aRegister("aria"));
        uint64 bobUsableAt = uint64(vm.getBlockTimestamp()) + reg.MIN_COMMIT_AGE();
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.CommitmentTooNew.selector, bobUsableAt));
        reg.register(bob, "aria", CARD, SECRET, d, sb);
        reg.register(alice, "aria", CARD, SECRET, d, _sig(reg, alice, d, _aRegister("aria")));
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
    }

    /// A relay that holds the owner's reveal back learns the name from it. To claim it for itself it must commit now
    /// and wait MIN_COMMIT_AGE; the owner's own copy of the same signed reveal, sent within that time, lands first.
    function test_a_relay_that_holds_the_reveal_back_cannot_claim_the_name_first() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes memory held = _sig(reg, alice, d, _aRegister("aria")); // the relay keeps this and does not send it
        reg.commit(_c("aria", relayer)); // the relay's own commitment, made the moment it saw the name
        _key(relayer);
        bytes memory own = _sig(reg, relayer, d, _aRegister("aria"));
        uint64 relayUsableAt = uint64(vm.getBlockTimestamp()) + reg.MIN_COMMIT_AGE();
        vm.warp(relayUsableAt - 1);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.CommitmentTooNew.selector, relayUsableAt));
        reg.register(relayer, "aria", CARD, SECRET, d, own);
        // A second before the relay could claim it, the owner sends the same signed step themselves: it lands.
        vm.prank(alice);
        reg.register(alice, "aria", CARD, SECRET, d, held);
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NameTaken.selector, keccak256("aria")));
        reg.register(relayer, "aria", CARD, SECRET, d, own);
    }

    /// Security review (2026-11-21): re-submitting someone's live commitment just before their reveal used to reset
    /// its age and make the reveal fail. A live commitment keeps its time.
    function test_recommitting_a_live_commitment_cannot_block_the_reveal() public {
        bytes32 c = _c("aria", alice);
        reg.commit(c);
        uint64 first = uint64(vm.getBlockTimestamp());
        _age();
        vm.prank(bob);
        reg.commit(c); // the griefer, just before the reveal
        assertEq(reg.commitTime(c), first);
        uint64 d = _deadline();
        reg.register(alice, "aria", CARD, SECRET, d, _sig(reg, alice, d, _aRegister("aria")));
        (address o,) = reg.resolve("aria");
        assertEq(o, alice);
    }

    function test_an_expired_commitment_can_be_made_again() public {
        bytes32 c = _c("aria", alice);
        reg.commit(c);
        vm.warp(vm.getBlockTimestamp() + reg.MAX_COMMIT_AGE() + 1);
        vm.expectEmit(true, false, false, true);
        emit MizuhikiRegistry.Committed(c, uint64(vm.getBlockTimestamp()));
        reg.commit(c);
        assertEq(reg.commitTime(c), uint64(vm.getBlockTimestamp()));
        _age();
        uint64 d = _deadline();
        reg.register(alice, "aria", CARD, SECRET, d, _sig(reg, alice, d, _aRegister("aria")));
    }

    function test_a_commitment_binds_the_name_the_owner_and_the_secret() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes memory sMila = _sig(reg, alice, d, _aRegister("mila"));
        bytes memory sAria = _sig(reg, alice, d, _aRegister("aria"));
        bytes memory sBob = _sig(reg, bob, d, _aRegister("aria"));
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.register(alice, "mila", CARD, SECRET, d, sMila); // another name
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.register(alice, "aria", CARD, keccak256("other"), d, sAria); // another secret
        vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        reg.register(bob, "aria", CARD, SECRET, d, sBob); // another owner
        reg.register(alice, "aria", CARD, SECRET, d, sAria);
    }

    function test_invalid_names_are_refused_before_anything_else() public {
        uint64 d = _deadline();
        vm.expectRevert(MizuhikiRegistry.InvalidName.selector);
        reg.register(alice, "Aria", CARD, SECRET, d, hex"");
        vm.expectRevert(MizuhikiRegistry.InvalidName.selector);
        reg.claimName(alice, "a", false, SECRET, d, hex"");
    }

    function test_bad_signature_reverts() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes memory bad = _forged(reg, alice, d, _aRegister("aria"), bob);
        vm.expectRevert(_bad(alice));
        reg.register(alice, "aria", CARD, SECRET, d, bad);
        assertEq(reg.nonceOf(alice), 0);
        assertEq(reg.commitTime(_c("aria", alice)) != 0, true, "a refused reveal leaves the commitment usable");
    }

    function test_signature_for_other_action_reverts() public {
        _commit("aria", alice);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRegister("mila"));
        vm.expectRevert(_bad(alice));
        reg.register(alice, "aria", CARD, SECRET, d, s);
    }

    function test_a_signature_of_any_other_length_is_refused() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        bytes memory longer = bytes.concat(s, hex"00");
        bytes memory shorter = new bytes(s.length - 1);
        for (uint256 i = 0; i < shorter.length; i++) {
            shorter[i] = s[i];
        }
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, longer);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, shorter);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, hex"");
        reg.setCard(alice, CARD, d, s);
    }

    function test_one_changed_byte_in_the_signature_is_refused() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        s[2000] = s[2000] ^ 0x01;
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, s);
    }

    function test_replay_reverts() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        reg.setCard(alice, CARD, d, s);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, s);
    }

    function test_cross_contract_replay_reverts() public {
        MizuhikiRegistry other = new MizuhikiRegistry();
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.expectRevert(_bad(alice));
        other.setCard(alice, CARD, d, s);
    }

    function test_cross_chain_replay_reverts() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.chainId(9801);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, s);
    }

    // ---- deadlines --------------------------------------------------------------------------

    function test_a_signed_action_is_usable_until_its_deadline_and_not_after() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.warp(d + 1);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, d));
        reg.setCard(alice, CARD, d, s);
        vm.warp(d);
        reg.setCard(alice, CARD, d, s);
        assertEq(reg.cardHashOf(alice), CARD);
    }

    /// The case the deadline is for: a signed step that was held back stays unusable once its time is up, even though
    /// the owner never used that nonce for anything else.
    function test_a_held_back_action_dies_at_its_deadline_without_the_owner_doing_anything() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory held = _sig(reg, alice, d, a);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        assertEq(reg.nonceOf(alice), 0, "the nonce never moved");
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, d));
        reg.setCard(alice, CARD, d, held);
    }

    function test_no_deadline_may_be_more_than_an_hour_ahead() public {
        uint64 latest = uint64(vm.getBlockTimestamp()) + reg.MAX_VALIDITY();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory far = _sig(reg, alice, latest + 1, a);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, latest + 1, latest));
        reg.setCard(alice, CARD, latest + 1, far);
        reg.setCard(alice, CARD, latest, _sig(reg, alice, latest, a));
        assertEq(reg.nonceOf(alice), 1);
    }

    function test_the_deadline_is_part_of_what_is_signed() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d + 1, s); // a relay cannot stretch it
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d - 1, s); // or change it at all
    }

    // ---- keys -------------------------------------------------------------------------------

    function test_unregistered_or_unproven_key_reverts() public {
        address eve = makeAddr("eve");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, eve));
        reg.setCard(eve, CARD, d, hex"00");
        status.set(eve, keyOf[alice], true, false);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.PossessionNotProven.selector, eve));
        reg.setCard(eve, CARD, d, hex"00");
        status.set(eve, keyOf[alice], false, true);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, eve));
        reg.setCard(eve, CARD, d, hex"00");
    }

    function test_a_key_of_another_algorithm_or_size_is_refused() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        status.setAlgorithm(alice, 2);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, alice));
        reg.setCard(alice, CARD, d, s);
        status.set(alice, bytes.concat(keyOf[alice], hex"00"), true, true);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, alice));
        reg.setCard(alice, CARD, d, s);
        status.set(alice, keyOf[alice], true, true);
        reg.setCard(alice, CARD, d, s);
    }

    /// Someone else's real key registered for alice's address (a key swap) does not verify alice's signature.
    function test_a_signature_only_verifies_under_the_key_registered_for_that_account() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        status.set(alice, keyOf[bob], true, true);
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, s);
    }

    function test_inactive_precompile_reverts() public {
        vm.etch(address(0x0A02), hex"");
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, alice));
        reg.setCard(alice, CARD, _deadline(), hex"00");
    }

    function test_an_inactive_verify_precompile_refuses_everything() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        bytes memory s = _sig(reg, alice, d, a);
        vm.etch(address(0x0A01), hex"");
        vm.expectRevert(_bad(alice));
        reg.setCard(alice, CARD, d, s);
    }

    // ---- name life ----------------------------------------------------------------------------

    function test_name_taken_and_release() public {
        _register(alice, "aria");
        _commit("aria", bob);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, bob, d, _aRegister("aria"));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NameTaken.selector, keccak256("aria")));
        reg.register(bob, "aria", CARD, SECRET, d, s);
        // bob cannot release alice's name even with his own valid signature
        bytes32 r = keccak256(abi.encode(keccak256("releaseName"), keccak256("aria")));
        bytes memory sr = _sig(reg, bob, d, r);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotNameOwner.selector, keccak256("aria")));
        reg.releaseName(bob, "aria", d, sr);
        vm.expectEmit(true, true, false, true);
        emit MizuhikiRegistry.NameReleased(keccak256("aria"), alice, "aria");
        reg.releaseName(alice, "aria", d, _sig(reg, alice, d, r));
        (address o,) = reg.resolve("aria");
        assertEq(o, address(0));
        assertEq(reg.primaryName(alice), bytes32(0));
        // once released, the name is free for bob, through his own commitment (still live)
        reg.register(bob, "aria", CARD, SECRET, d, _sig(reg, bob, d, _aRegister("aria")));
        (o,) = reg.resolve("aria");
        assertEq(o, bob);
    }

    function test_releasing_a_second_name_keeps_the_primary() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("claimName"), keccak256("aria.studio"), false));
        reg.claimName(alice, "aria.studio", false, SECRET, d, _sig(reg, alice, d, a));
        bytes32 r = keccak256(abi.encode(keccak256("releaseName"), keccak256("aria.studio")));
        reg.releaseName(alice, "aria.studio", d, _sig(reg, alice, d, r));
        assertEq(reg.primaryName(alice), keccak256("aria"));
    }

    function test_second_name_and_primary() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("claimName"), keccak256("aria.studio"), false));
        reg.claimName(alice, "aria.studio", false, SECRET, d, _sig(reg, alice, d, a));
        assertEq(reg.primaryName(alice), keccak256("aria"));
        bytes32 p = keccak256(abi.encode(keccak256("setPrimaryName"), keccak256("aria.studio")));
        reg.setPrimaryName(alice, "aria.studio", d, _sig(reg, alice, d, p));
        assertEq(reg.primaryName(alice), keccak256("aria.studio"));
        // someone else's name cannot be made primary
        bytes32 q = keccak256(abi.encode(keccak256("setPrimaryName"), keccak256("aria")));
        bytes memory sq = _sig(reg, bob, d, q);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotNameOwner.selector, keccak256("aria")));
        reg.setPrimaryName(bob, "aria", d, sq);
    }

    function test_a_first_name_claimed_with_claimName_becomes_primary() public {
        _commit("mila", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("claimName"), keccak256("mila"), false));
        reg.claimName(alice, "mila", false, SECRET, d, _sig(reg, alice, d, a));
        assertEq(reg.primaryName(alice), keccak256("mila"));
        _commit("mila.cpa", alice);
        bytes32 b = keccak256(abi.encode(keccak256("claimName"), keccak256("mila.cpa"), true));
        reg.claimName(alice, "mila.cpa", true, SECRET, d, _sig(reg, alice, d, b));
        assertEq(reg.primaryName(alice), keccak256("mila.cpa"));
    }

    function test_claimName_signed_as_not_primary_cannot_be_sent_as_primary() public {
        _register(alice, "aria");
        _commit("aria.studio", alice);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("claimName"), keccak256("aria.studio"), false));
        bytes memory s = _sig(reg, alice, d, a);
        vm.expectRevert(_bad(alice));
        reg.claimName(alice, "aria.studio", true, SECRET, d, s);
    }

    function test_register_a_second_name_with_register_keeps_the_primary_and_updates_the_card() public {
        _register(alice, "aria");
        _commit("aria2", alice);
        uint64 d = _deadline();
        bytes32 card2 = keccak256("card2");
        bytes32 a = keccak256(abi.encode(keccak256("register"), keccak256("aria2"), card2));
        reg.register(alice, "aria2", card2, SECRET, d, _sig(reg, alice, d, a));
        assertEq(reg.primaryName(alice), keccak256("aria"));
        assertEq(reg.cardHashOf(alice), card2);
    }

    function test_set_card_needs_no_name() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), CARD));
        vm.expectEmit(true, false, false, true);
        emit MizuhikiRegistry.CardSet(alice, CARD);
        reg.setCard(alice, CARD, d, _sig(reg, alice, d, a));
        (address o, bytes32 c) = reg.resolve("nobody");
        assertEq(o, address(0));
        assertEq(c, bytes32(0));
    }

    // ---- rooms ------------------------------------------------------------------------------

    function _createRoom() internal {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m1"), bytes32("d1")));
        reg.createRoom(alice, ROOM, "m1", "d1", d, _sig(reg, alice, d, a));
    }

    function _aRotate(uint64 epoch, bytes32 m) internal view returns (bytes32) {
        return keccak256(abi.encode(keccak256("rotateRoom"), ROOM, epoch, m, bytes32("d"), bytes32("removed")));
    }

    function _rotate(address actor, uint64 epoch, bytes32 m) internal {
        uint64 d = _deadline();
        reg.rotateRoom(actor, ROOM, epoch, m, "d", "removed", d, _sig(reg, actor, d, _aRotate(epoch, m)));
    }

    function _aRole(address member, uint8 role) internal view returns (bytes32) {
        return keccak256(abi.encode(keccak256("setRole"), ROOM, member, role));
    }

    function _role(address actor, address member, uint8 role) internal {
        uint64 d = _deadline();
        reg.setRole(actor, ROOM, member, role, d, _sig(reg, actor, d, _aRole(member, role)));
    }

    function test_create_room() public {
        vm.expectEmit(true, true, true, true);
        emit MizuhikiRegistry.RoomEpoch(ROOM, 1, alice, "m1", "d1", "created");
        _createRoom();
        (address owner, uint64 e, bytes32 m, bytes32 dist, bool closed) = reg.rooms(ROOM);
        assertEq(owner, alice);
        assertEq(e, 1);
        assertEq(m, bytes32("m1"));
        assertEq(dist, bytes32("d1"));
        assertFalse(closed);
        assertEq(reg.roleOf(ROOM, alice), 3);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m9"), bytes32("d9")));
        bytes memory again = _sig(reg, alice, d, a);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.RoomExists.selector, ROOM));
        reg.createRoom(alice, ROOM, "m9", "d9", d, again);
        // someone who saw the id first cannot take it: it starts with its creator's address
        bytes32 fresh = _roomId(alice, "room-2");
        bytes32 b = keccak256(abi.encode(keccak256("createRoom"), fresh, bytes32("m9"), bytes32("d9")));
        bytes memory s = _sig(reg, bob, d, b);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.BadId.selector, fresh));
        reg.createRoom(bob, fresh, "m9", "d9", d, s);
    }

    function test_room_rotation_by_owner_and_admin() public {
        _createRoom();
        _rotate(alice, 2, "m2");
        _role(alice, bob, 2);
        _rotate(bob, 3, "m3");
        (, uint64 e3, bytes32 m3,,) = reg.rooms(ROOM);
        assertEq(e3, 3);
        assertEq(m3, bytes32("m3"));
    }

    function test_room_member_cannot_rotate_or_promote() public {
        _createRoom();
        _role(alice, bob, 1);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, bob, d, _aRotate(2, "m"));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, bob));
        reg.rotateRoom(bob, ROOM, 2, "m", "d", "removed", d, s);
        bytes memory sr = _sig(reg, bob, d, _aRole(carol, 1));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, bob));
        reg.setRole(bob, ROOM, carol, 1, d, sr);
    }

    function test_admin_cannot_make_or_remove_admins() public {
        _createRoom();
        _role(alice, bob, 2);
        _role(alice, dave, 2);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, bob, d, _aRole(carol, 2));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, bob));
        reg.setRole(bob, ROOM, carol, 2, d, s);
        bytes memory s2 = _sig(reg, bob, d, _aRole(dave, 1));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, bob));
        reg.setRole(bob, ROOM, dave, 1, d, s2); // demote another admin
        // admin may add and remove plain members
        _role(bob, carol, 1);
        _role(bob, carol, 0);
        assertEq(reg.roleOf(ROOM, carol), 0);
    }

    function test_the_owner_role_is_never_set_or_taken_by_setRole() public {
        _createRoom();
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRole(bob, 3));
        vm.expectRevert(MizuhikiRegistry.BadRole.selector);
        reg.setRole(alice, ROOM, bob, 3, d, s);
        bytes memory s2 = _sig(reg, alice, d, _aRole(alice, 1));
        vm.expectRevert(MizuhikiRegistry.BadRole.selector);
        reg.setRole(alice, ROOM, alice, 1, d, s2);
        assertEq(reg.roleOf(ROOM, alice), 3);
    }

    function test_stale_epoch_reverts() public {
        _createRoom();
        _rotate(alice, 2, "m2");
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRotate(2, "m"));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.StaleEpoch.selector, uint64(3), uint64(2)));
        reg.rotateRoom(alice, ROOM, 2, "m", "d", "removed", d, s);
        bytes memory s4 = _sig(reg, alice, d, _aRotate(4, "m"));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.StaleEpoch.selector, uint64(3), uint64(4)));
        reg.rotateRoom(alice, ROOM, 4, "m", "d", "removed", d, s4);
    }

    function test_two_admins_racing_only_one_rotation_lands() public {
        _createRoom();
        _role(alice, bob, 2);
        uint64 d = _deadline();
        bytes memory sa = _sig(reg, alice, d, _aRotate(2, "ma"));
        bytes memory sb = _sig(reg, bob, d, _aRotate(2, "mb"));
        reg.rotateRoom(bob, ROOM, 2, "mb", "d", "removed", d, sb);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.StaleEpoch.selector, uint64(3), uint64(2)));
        reg.rotateRoom(alice, ROOM, 2, "ma", "d", "removed", d, sa);
        (, uint64 e, bytes32 m,,) = reg.rooms(ROOM);
        assertEq(e, 2);
        assertEq(m, bytes32("mb"));
    }

    function test_transfer_and_close_room() public {
        _createRoom();
        uint64 d = _deadline();
        bytes32 t = keccak256(abi.encode(keccak256("transferRoom"), ROOM, bob));
        reg.transferRoom(alice, ROOM, bob, d, _sig(reg, alice, d, t));
        assertEq(reg.roleOf(ROOM, bob), 3);
        assertEq(reg.roleOf(ROOM, alice), 2);
        (address owner,,,,) = reg.rooms(ROOM);
        assertEq(owner, bob);
        bytes32 c = keccak256(abi.encode(keccak256("closeRoom"), ROOM));
        bytes memory sa = _sig(reg, alice, d, c);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, alice));
        reg.closeRoom(alice, ROOM, d, sa);
        vm.expectEmit(true, true, false, false);
        emit MizuhikiRegistry.RoomClosed(ROOM, bob);
        reg.closeRoom(bob, ROOM, d, _sig(reg, bob, d, c));
        bytes memory sr = _sig(reg, bob, d, _aRotate(2, "m"));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NoRoom.selector, ROOM));
        reg.rotateRoom(bob, ROOM, 2, "m", "d", "removed", d, sr);
        bytes memory sc = _sig(reg, bob, d, c);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NoRoom.selector, ROOM));
        reg.closeRoom(bob, ROOM, d, sc);
        bytes32 t2 = keccak256(abi.encode(keccak256("transferRoom"), ROOM, carol));
        bytes memory st = _sig(reg, bob, d, t2);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NoRoom.selector, ROOM));
        reg.transferRoom(bob, ROOM, carol, d, st);
        bytes memory sro = _sig(reg, bob, d, _aRole(carol, 1));
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NoRoom.selector, ROOM));
        reg.setRole(bob, ROOM, carol, 1, d, sro);
    }

    /// A room handed to an account with no post-quantum key (a typo, say) could never be used again, so it is refused.
    function test_a_room_is_only_handed_to_an_account_that_can_sign() public {
        _createRoom();
        address nobody = makeAddr("no key");
        uint64 d = _deadline();
        bytes32 t = keccak256(abi.encode(keccak256("transferRoom"), ROOM, nobody));
        bytes memory s = _sig(reg, alice, d, t);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, nobody));
        reg.transferRoom(alice, ROOM, nobody, d, s);
        assertEq(reg.roleOf(ROOM, alice), 3);
    }

    function test_the_signed_prefix_is_the_one_the_app_signs() public view {
        assertEq(reg.SIGNED_PREFIX(), PREFIX);
        assertEq(string(reg.SIGNED_PREFIX()), "Mizuhiki signed action v2\n");
    }

    function test_only_the_owner_transfers_and_never_to_nobody_or_themselves() public {
        _createRoom();
        _role(alice, bob, 2);
        uint64 d = _deadline();
        bytes32 t = keccak256(abi.encode(keccak256("transferRoom"), ROOM, carol));
        bytes memory sb = _sig(reg, bob, d, t);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, bob));
        reg.transferRoom(bob, ROOM, carol, d, sb);
        bytes32 t0 = keccak256(abi.encode(keccak256("transferRoom"), ROOM, address(0)));
        bytes memory s0 = _sig(reg, alice, d, t0);
        vm.expectRevert(MizuhikiRegistry.BadRole.selector);
        reg.transferRoom(alice, ROOM, address(0), d, s0);
        bytes32 ts = keccak256(abi.encode(keccak256("transferRoom"), ROOM, alice));
        bytes memory ss = _sig(reg, alice, d, ts);
        vm.expectRevert(MizuhikiRegistry.BadRole.selector);
        reg.transferRoom(alice, ROOM, alice, d, ss);
        bytes32 c = keccak256(abi.encode(keccak256("closeRoom"), keccak256("no-room")));
        bytes memory sc = _sig(reg, alice, d, c);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NoRoom.selector, keccak256("no-room")));
        reg.closeRoom(alice, keccak256("no-room"), d, sc);
    }

    function test_publish_emits() public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("publish"), bytes32("form"), bytes32("f1"), bytes32("h"), true));
        vm.expectEmit(true, true, true, true);
        emit MizuhikiRegistry.Published(alice, "form", "f1", "h", true);
        reg.publish(alice, "form", "f1", "h", true, d, _sig(reg, alice, d, a));
        bytes memory forged = _forged(reg, alice, d, a, bob);
        vm.expectRevert(_bad(alice));
        reg.publish(alice, "form", "f1", "h", true, d, forged);
    }
}
