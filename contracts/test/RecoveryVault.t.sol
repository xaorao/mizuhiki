// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {RecoveryVault} from "../src/RecoveryVault.sol";
import {ExactLogs} from "./ExactLogs.sol";
import {ShortAnswer, ShortAnswer31, RevertingPrecompile} from "./EscrowMocks.sol";

/// What every RecoveryVault test shares: alice is the owner, bob, carol and dave are the contacts (all with
/// ML-DSA-87 keys), eve is an outsider with a key of her own, and the helpers sign each party's action.
abstract contract RecoveryBase is ExactLogs {
    RecoveryVault internal v;
    address internal eve = makeAddr("eve");
    address internal nobody = makeAddr("nobody"); // no key at all

    bytes32 internal constant KEY = keccak256("one-time key of the new device");
    bytes32 internal constant KEY2 = keccak256("one-time key of another device");

    function setUp() public virtual override {
        super.setUp();
        v = new RecoveryVault();
        _key(eve);
    }

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    function _list(address a, address b, address c) internal pure returns (address[] memory l) {
        l = new address[](3);
        (l[0], l[1], l[2]) = (a, b, c);
    }

    function _list(address a, address b) internal pure returns (address[] memory l) {
        l = new address[](2);
        (l[0], l[1]) = (a, b);
    }

    function _list(address a) internal pure returns (address[] memory l) {
        l = new address[](1);
        l[0] = a;
    }

    function _three() internal view returns (address[] memory) {
        return _list(bob, carol, dave);
    }

    // ---- the signed actions --------------------------------------------------------------------

    function _aSet(uint32 version, address[] memory c, uint8 t) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("setContacts"), version, c, t));
    }

    function _aApprove(bytes32 id, bytes32 keyHash) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("approve"), id, keyHash));
    }

    function _aVeto(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("veto"), id));
    }

    /// The owner names contacts and a threshold as `version`, sent by a relay.
    function _splitAs(address owner, uint32 version, address[] memory c, uint8 t) internal {
        uint64 d = _deadline();
        bytes memory s = _sig(v, owner, d, _aSet(version, c, t));
        vm.prank(relayer);
        v.setContacts(owner, version, c, t, d, s);
    }

    function _split(uint32 version, address[] memory c, uint8 t) internal {
        _splitAs(alice, version, c, t);
    }

    /// Version 1: bob, carol and dave, two of them rebuild.
    function _setup() internal {
        _split(1, _three(), 2);
    }

    function _open() internal returns (bytes32 id) {
        id = v.open(alice, KEY);
    }

    function _approve(bytes32 id, address who) internal {
        uint64 d = _deadline();
        bytes32 keyHash = v.attempt(id).keyHash;
        bytes memory s = _sig(v, who, d, _aApprove(id, keyHash));
        vm.prank(relayer);
        v.approve(id, who, d, s);
    }

    function _veto(bytes32 id) internal {
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aVeto(id));
        vm.prank(relayer);
        v.veto(id, alice, d, s);
    }

    /// Version 1 set, an attempt opened, bob and carol approved: the wait is running.
    function _waiting() internal returns (bytes32 id) {
        _setup();
        id = _open();
        _approve(id, bob);
        _approve(id, carol);
    }

    function _st(bytes32 id) internal view returns (RecoveryVault.Status) {
        return v.attempt(id).status;
    }

    function _wrong(RecoveryVault.Status s) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(RecoveryVault.WrongState.selector, s);
    }

    function _bad() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(RecoveryVault.BadSetup.selector);
    }
}

contract RecoveryVaultTest is RecoveryBase {
    // =======================================================================================
    // the fixed numbers
    // =======================================================================================

    function test_the_fixed_numbers() public view {
        assertEq(v.WAIT(), 48 hours);
        assertEq(v.ATTEMPT_LIFE(), 7 days);
        assertEq(v.MAX_CONTACTS(), 10);
        assertEq(v.FINALIZE_MIN_GAS(), 120_000);
        assertEq(v.OUTAGE_GRACE(), 1 days);
        assertEq(v.pqcOutageAt(), 0);
    }

    // =======================================================================================
    // setContacts
    // =======================================================================================

    function test_the_owner_names_the_contacts_and_a_threshold() public {
        uint256 nonce = v.nonceOf(alice);
        _setup();
        RecoveryVault.Setup memory s = v.setupOf(alice);
        assertEq(s.version, 1);
        assertEq(s.threshold, 2);
        assertEq(s.contacts.length, 3);
        assertEq(s.contacts[0], bob);
        assertEq(s.contacts[1], carol);
        assertEq(s.contacts[2], dave);
        assertTrue(v.isContact(alice, 1, bob));
        assertTrue(v.isContact(alice, 1, carol));
        assertTrue(v.isContact(alice, 1, dave));
        assertFalse(v.isContact(alice, 1, alice), "the owner is not a contact");
        assertFalse(v.isContact(alice, 1, eve));
        assertFalse(v.isContact(alice, 2, bob), "contacts belong to a version");
        assertFalse(v.isContact(bob, 1, carol), "and to an owner");
        assertEq(v.nonceOf(alice), nonce + 1);
        assertEq(v.nonceOf(relayer), 0, "the relay has no nonce");
    }

    function test_an_owner_with_no_setup_reads_as_empty() public view {
        RecoveryVault.Setup memory s = v.setupOf(alice);
        assertEq(s.version, 0);
        assertEq(s.threshold, 0);
        assertEq(s.contacts.length, 0);
    }

    function test_the_version_must_increase() public {
        address[] memory c = _three();
        // version 0 is "no setup"
        vm.expectRevert(_bad());
        v.setContacts(alice, 0, c, 2, _deadline(), hex"00");
        _split(1, c, 2);
        uint256 nonce = v.nonceOf(alice);
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, c, 2, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 0, c, 2, _deadline(), hex"00");
        _split(2, c, 2);
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, c, 2, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 2, c, 2, _deadline(), hex"00");
        // a version may jump
        _split(7, c, 2);
        vm.expectRevert(_bad());
        v.setContacts(alice, 5, c, 2, _deadline(), hex"00");
        assertEq(v.setupOf(alice).version, 7);
        assertEq(v.nonceOf(alice), nonce + 2, "refused calls burned no nonce");
    }

    /// A correctly signed call for an old version is still refused: the version rule comes before the signature.
    function test_a_correctly_signed_old_version_is_refused() public {
        address[] memory c = _three();
        _split(3, c, 2);
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aSet(2, c, 2));
        vm.expectRevert(_bad());
        v.setContacts(alice, 2, c, 2, d, s);
        assertEq(v.setupOf(alice).version, 3);
        assertEq(v.nonceOf(alice), 1);
    }

    function test_the_biggest_version_is_accepted_and_nothing_follows_it() public {
        address[] memory c = _three();
        _split(type(uint32).max, c, 2);
        assertEq(v.setupOf(alice).version, type(uint32).max);
        vm.expectRevert(_bad());
        v.setContacts(alice, type(uint32).max, c, 2, _deadline(), hex"00");
    }

    function test_bounds_on_the_number_of_contacts_and_the_threshold() public {
        address[] memory none = new address[](0);
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, none, 1, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, none, 0, _deadline(), hex"00");

        address[] memory eleven = new address[](11);
        for (uint256 i = 0; i < 11; i++) {
            eleven[i] = address(uint160(0x1000 + i));
        }
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, eleven, 1, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, eleven, 11, _deadline(), hex"00");

        address[] memory c = _three();
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, c, 0, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, c, 4, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, c, 255, _deadline(), hex"00");
        assertEq(v.setupOf(alice).version, 0, "nothing was recorded");

        // the limits themselves are accepted
        address[] memory ten = new address[](10);
        for (uint256 i = 0; i < 10; i++) {
            ten[i] = address(uint160(0x1000 + i));
        }
        _split(1, ten, 10);
        assertEq(v.setupOf(alice).contacts.length, 10);
        assertEq(v.setupOf(alice).threshold, 10);
        _split(2, ten, 1);
        assertEq(v.setupOf(alice).threshold, 1);
        _split(3, _list(bob), 1); // one contact, one piece
        assertEq(v.setupOf(alice).contacts.length, 1);
        _split(4, c, 3); // all of them
        assertEq(v.setupOf(alice).threshold, 3);
    }

    function test_duplicates_the_owner_and_the_zero_address_are_refused() public {
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, bob, carol), 2, _deadline(), hex"00"); // neighbours
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, carol, bob), 2, _deadline(), hex"00"); // first and last
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, carol, carol), 2, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(alice), 1, _deadline(), hex"00"); // the owner alone
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(alice, bob, carol), 1, _deadline(), hex"00"); // the owner first
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, carol, alice), 1, _deadline(), hex"00"); // the owner last
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(address(0)), 1, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, address(0), carol), 1, _deadline(), hex"00");
        vm.expectRevert(_bad());
        v.setContacts(alice, 1, _list(bob, carol, address(0)), 1, _deadline(), hex"00");
        assertEq(v.setupOf(alice).version, 0);
        // another owner may name alice as a contact
        _splitAs(bob, 1, _list(alice, carol), 1);
        assertTrue(v.isContact(bob, 1, alice));
    }

    function test_a_forged_set_contacts_is_refused() public {
        address[] memory c = _three();
        uint64 d = _deadline();
        bytes memory forged = _forged(v, alice, d, _aSet(1, c, 2), bob);
        vm.prank(alice); // even from the owner's own EVM account
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setContacts(alice, 1, c, 2, d, forged);
        bytes memory byEve = _forged(v, alice, d, _aSet(1, c, 2), eve);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setContacts(alice, 1, c, 2, d, byEve);
        assertEq(v.setupOf(alice).version, 0);
        assertEq(v.nonceOf(alice), 0);
        // a contact cannot name herself: her own valid signature is over her own digest, not the owner's
        bytes memory herOwn = _sig(v, bob, d, _aSet(1, c, 2));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setContacts(alice, 1, c, 2, d, herOwn);
    }

    function test_the_signature_binds_the_version_the_contacts_their_order_and_the_threshold() public {
        address[] memory c = _three();
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aSet(1, c, 2));
        bytes memory err = abi.encodeWithSelector(PqAuth.BadSignature.selector, alice);
        vm.expectRevert(err);
        v.setContacts(alice, 2, c, 2, d, s);
        vm.expectRevert(err);
        v.setContacts(alice, 1, _list(carol, bob, dave), 2, d, s);
        vm.expectRevert(err);
        v.setContacts(alice, 1, _list(bob, carol), 2, d, s);
        vm.expectRevert(err);
        v.setContacts(alice, 1, _list(bob, carol, eve), 2, d, s);
        vm.expectRevert(err);
        v.setContacts(alice, 1, c, 1, d, s);
        vm.expectRevert(err);
        v.setContacts(alice, 1, c, 3, d, s);
        // another owner's digest is not alice's
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, eve));
        v.setContacts(eve, 1, c, 2, d, s);
        // and the untouched call lands
        v.setContacts(alice, 1, c, 2, d, s);
        assertEq(v.setupOf(alice).version, 1);
    }

    function test_an_expired_or_distant_or_stale_set_contacts_is_refused() public {
        address[] memory c = _three();
        uint64 past = _now() - 1;
        bytes memory expired = _sig(v, alice, past, _aSet(1, c, 2));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, past));
        v.setContacts(alice, 1, c, 2, past, expired);
        uint64 far = _now() + 1 hours + 1;
        bytes memory tooFar = _sig(v, alice, far, _aSet(1, c, 2));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, far, _now() + 1 hours));
        v.setContacts(alice, 1, c, 2, far, tooFar);
        // signed for nonce 0 and held back while the owner's next action went first
        uint64 d = _deadline();
        bytes memory held = _sig(v, alice, d, _aSet(5, c, 2));
        _split(2, c, 2);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.setContacts(alice, 5, c, 2, d, held);
        assertEq(v.setupOf(alice).version, 2);
    }

    function test_two_owners_are_independent() public {
        _setup();
        _splitAs(bob, 1, _list(alice, carol), 2);
        assertEq(v.setupOf(alice).contacts.length, 3);
        assertEq(v.setupOf(bob).contacts.length, 2);
        assertEq(v.setupOf(bob).threshold, 2);
        assertEq(v.nonceOf(alice), 1);
        assertEq(v.nonceOf(bob), 1);
        _split(2, _list(dave), 1);
        assertEq(v.setupOf(bob).version, 1, "bob's setup did not move");
    }

    function test_a_new_split_replaces_the_contacts_and_keeps_the_old_flags_with_the_old_version() public {
        _setup();
        _split(2, _list(carol, dave), 1);
        RecoveryVault.Setup memory s = v.setupOf(alice);
        assertEq(s.version, 2);
        assertEq(s.threshold, 1);
        assertEq(s.contacts.length, 2);
        assertEq(s.contacts[0], carol);
        assertEq(s.contacts[1], dave);
        assertTrue(v.isContact(alice, 2, carol));
        assertFalse(v.isContact(alice, 2, bob), "bob is no contact of version 2");
        assertTrue(v.isContact(alice, 1, bob), "version 1 still says what it said");
        // a longer list after a shorter one leaves no stale entries
        _split(3, _list(bob, carol, dave), 3);
        assertEq(v.setupOf(alice).contacts.length, 3);
        _split(4, _list(eve), 1);
        assertEq(v.setupOf(alice).contacts.length, 1);
        assertEq(v.setupOf(alice).contacts[0], eve);
    }

    // =======================================================================================
    // open
    // =======================================================================================

    function test_open_needs_contacts_to_exist() public {
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoContacts.selector, alice));
        v.open(alice, KEY);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoContacts.selector, alice));
        v.open(alice, bytes32(0)); // the contacts are asked about first
        _splitAs(bob, 1, _list(carol), 1); // someone else's setup does not count
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoContacts.selector, alice));
        v.open(alice, KEY);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoContacts.selector, stranger()));
        v.open(stranger(), KEY);
    }

    function stranger() internal pure returns (address) {
        return address(0x5757);
    }

    function test_open_refuses_a_zero_key_hash() public {
        _setup();
        vm.expectRevert(_bad());
        v.open(alice, bytes32(0));
    }

    function test_open_records_the_attempt() public {
        _setup();
        vm.warp(_now() + 1 hours);
        vm.prank(eve); // no signature, anyone may open one
        bytes32 id = v.open(alice, KEY);
        assertEq(id, keccak256(abi.encode(alice, KEY)));
        assertEq(id, v.idOf(alice, KEY));
        RecoveryVault.Attempt memory a = v.attempt(id);
        assertEq(a.owner, alice);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Open));
        assertEq(a.version, 1);
        assertEq(a.approvals, 0);
        assertEq(a.openedAt, _now());
        assertEq(a.waitFrom, 0);
        assertEq(a.releasedAt, 0);
        assertEq(a.keyHash, KEY);
        assertEq(v.releasesAt(id), 0, "no wait is running");
        assertEq(v.nonceOf(alice), 1, "open moves no nonce");
        assertEq(v.nonceOf(eve), 0);
    }

    function test_the_id_is_bound_to_the_owner_and_the_key() public view {
        assertTrue(v.idOf(alice, KEY) != v.idOf(bob, KEY));
        assertTrue(v.idOf(alice, KEY) != v.idOf(alice, KEY2));
    }

    function test_the_same_attempt_cannot_be_opened_twice() public {
        _setup();
        bytes32 id = _open();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptExists.selector, id));
        v.open(alice, KEY);
        // a second device is another attempt, and so is the same key for another owner
        bytes32 id2 = v.open(alice, KEY2);
        assertTrue(id2 != id);
        _splitAs(bob, 1, _list(carol), 1);
        bytes32 id3 = v.open(bob, KEY);
        assertTrue(id3 != id);
    }

    function test_an_attempt_records_the_version_it_was_opened_under() public {
        _setup();
        bytes32 first = _open();
        _split(2, _list(carol, dave), 2);
        bytes32 second = v.open(alice, KEY2);
        assertEq(v.attempt(first).version, 1);
        assertEq(v.attempt(second).version, 2);
    }

    /// An attempt that ended (re-split, veto, release) keeps its key hash: that device makes a new one-time key.
    function test_a_key_hash_is_used_up_by_its_attempt_whatever_became_of_it() public {
        _setup();
        bytes32 id = _open();
        _split(2, _three(), 2);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptExists.selector, id));
        v.open(alice, KEY);
        bytes32 vetoed = v.open(alice, KEY2);
        _veto(vetoed);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptExists.selector, vetoed));
        v.open(alice, KEY2);
        assertTrue(v.open(alice, keccak256("a fresh key")) != bytes32(0));
    }

    // =======================================================================================
    // approve
    // =======================================================================================

    function test_threshold_counting_two_of_three() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        RecoveryVault.Attempt memory a = v.attempt(id);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Open), "one of two is not enough");
        assertEq(a.approvals, 1);
        assertEq(a.waitFrom, 0);
        assertTrue(v.approved(id, bob));
        assertFalse(v.approved(id, carol));
        assertEq(v.releasesAt(id), 0);
        vm.warp(_now() + 10 minutes);
        _approve(id, carol);
        a = v.attempt(id);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Waiting), "the threshold starts the wait");
        assertEq(a.approvals, 2);
        assertEq(a.waitFrom, _now(), "the wait starts at the approval that reached it");
        assertEq(v.releasesAt(id), _now() + 48 hours);
        assertTrue(v.approved(id, carol));
        // the third contact is too late: the wait is already running
        uint64 d = _deadline();
        bytes memory s = _sig(v, dave, d, _aApprove(id, KEY));
        vm.expectRevert(_wrong(RecoveryVault.Status.Waiting));
        v.approve(id, dave, d, s);
        assertEq(v.attempt(id).approvals, 2);
        assertFalse(v.approved(id, dave));
    }

    function test_threshold_one_starts_the_wait_at_the_first_approval() public {
        _split(1, _three(), 1);
        bytes32 id = _open();
        _approve(id, dave);
        RecoveryVault.Attempt memory a = v.attempt(id);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Waiting));
        assertEq(a.approvals, 1);
    }

    function test_every_contact_may_be_required() public {
        _split(1, _three(), 3);
        bytes32 id = _open();
        _approve(id, bob);
        _approve(id, dave);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Open), "two of three, three are needed");
        _approve(id, carol);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
    }

    function test_only_a_contact_may_approve() public {
        _setup();
        bytes32 id = _open();
        uint64 d = _deadline();
        // eve has a key and signs correctly for herself
        bytes memory byEve = _sig(v, eve, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, eve));
        v.approve(id, eve, d, byEve);
        // the owner may not approve her own recovery
        bytes memory byOwner = _sig(v, alice, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, alice));
        v.approve(id, alice, d, byOwner);
        // a contact of another owner is no contact here
        _splitAs(bob, 1, _list(eve), 1);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, eve));
        v.approve(id, eve, d, byEve);
        // an address with no key at all, and the zero address
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, nobody));
        v.approve(id, nobody, d, hex"00");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, address(0)));
        v.approve(id, address(0), d, hex"00");
        assertEq(v.attempt(id).approvals, 0);
        assertEq(v.nonceOf(eve), 0, "a refused approval burns no nonce");
    }

    function test_a_contact_cannot_approve_twice() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        uint64 d = _deadline();
        bytes memory again = _sig(v, bob, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AlreadyApproved.selector, bob));
        v.approve(id, bob, d, again);
        // not even with a bad signature: the repeat is what is refused
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AlreadyApproved.selector, bob));
        v.approve(id, bob, d, hex"00");
        assertEq(v.attempt(id).approvals, 1, "still one");
        assertEq(v.nonceOf(bob), 1);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Open));
    }

    function test_a_re_split_ends_the_attempts_made_under_the_old_contacts() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        _split(2, _three(), 2); // the same people, a new version
        uint64 d = _deadline();
        bytes memory carols = _sig(v, carol, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(2)));
        v.approve(id, carol, d, carols);
        // so is a contact who was removed, and one who approved before
        _split(3, _list(carol, dave), 1);
        bytes memory bobs = _sig(v, bob, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(3)));
        v.approve(id, bob, d, bobs);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(3)));
        v.approve(id, carol, d, carols);
        assertEq(v.attempt(id).approvals, 1, "nothing was added");
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Open));
        // the attempt of the new device under the new contacts works
        bytes32 id2 = v.open(alice, KEY2);
        _approve(id2, carol);
        assertEq(uint8(_st(id2)), uint8(RecoveryVault.Status.Waiting), "threshold one of two under version 3");
    }

    /// A contact who was removed before the attempt was opened is not a contact of it.
    function test_a_removed_contact_cannot_approve_a_new_attempt() public {
        _setup();
        _split(2, _list(carol, dave), 2);
        bytes32 id = _open();
        uint64 d = _deadline();
        bytes memory byBob = _sig(v, bob, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, bob));
        v.approve(id, bob, d, byBob);
        _approve(id, carol);
        _approve(id, dave);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
    }

    function test_an_attempt_that_has_not_gathered_its_approvals_in_seven_days_is_over() public {
        _setup();
        bytes32 id = _open();
        uint64 opened = _now();
        _approve(id, bob);
        vm.warp(opened + 7 days);
        _approve(id, carol); // the last second still counts
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));

        bytes32 id2 = v.open(alice, KEY2);
        uint64 opened2 = _now();
        vm.warp(opened2 + 7 days + 1);
        uint64 d = _deadline();
        bytes memory s = _sig(v, bob, d, _aApprove(id2, KEY2));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptOver.selector, opened2 + 7 days));
        v.approve(id2, bob, d, s);
        assertEq(uint8(_st(id2)), uint8(RecoveryVault.Status.Open));
        assertEq(v.attempt(id2).approvals, 0);
    }

    /// A first approval that lands before the seven days are up can still be the one that completes it later.
    function test_the_life_limit_applies_to_each_approval() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        vm.warp(_now() + 7 days + 1);
        uint64 d = _deadline();
        bytes memory s = _sig(v, carol, d, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptOver.selector, v.attempt(id).openedAt + 7 days));
        v.approve(id, carol, d, s);
    }

    function test_a_forged_approval_is_refused() public {
        _setup();
        bytes32 id = _open();
        uint64 d = _deadline();
        bytes memory err = abi.encodeWithSelector(PqAuth.BadSignature.selector, bob);
        bytes memory byEve = _forged(v, bob, d, _aApprove(id, KEY), eve);
        vm.expectRevert(err);
        v.approve(id, bob, d, byEve);
        bytes memory byCarol = _forged(v, bob, d, _aApprove(id, KEY), carol);
        vm.prank(bob); // from bob's own EVM account
        vm.expectRevert(err);
        v.approve(id, bob, d, byCarol);
        bytes memory byOwner = _forged(v, bob, d, _aApprove(id, KEY), alice);
        vm.expectRevert(err);
        v.approve(id, bob, d, byOwner);
        assertEq(v.attempt(id).approvals, 0);
        assertFalse(v.approved(id, bob));
        assertEq(v.nonceOf(bob), 0);
    }

    function test_an_approval_signature_binds_the_attempt_and_the_action() public {
        _setup();
        bytes32 a = _open();
        bytes32 b = v.open(alice, KEY2);
        uint64 d = _deadline();
        bytes memory err = abi.encodeWithSelector(PqAuth.BadSignature.selector, bob);
        bytes memory forA = _sig(v, bob, d, _aApprove(a, KEY));
        vm.expectRevert(err);
        v.approve(b, bob, d, forA); // not for the other attempt
        bytes memory wrongKey = _sig(v, bob, d, _aApprove(a, KEY2));
        vm.expectRevert(err);
        v.approve(a, bob, d, wrongKey); // not for another device's key
        bytes memory aVeto = _sig(v, bob, d, _aVeto(a));
        vm.expectRevert(err);
        v.approve(a, bob, d, aVeto); // nor a different action
        v.approve(a, bob, d, forA);
        assertTrue(v.approved(a, bob));
        assertFalse(v.approved(b, bob), "approvals are per attempt");
    }

    function test_an_expired_distant_or_stale_approval_is_refused() public {
        _setup();
        bytes32 id = _open();
        uint64 past = _now() - 1;
        bytes memory expired = _sig(v, bob, past, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, past));
        v.approve(id, bob, past, expired);
        uint64 far = _now() + 1 hours + 1;
        bytes memory tooFar = _sig(v, bob, far, _aApprove(id, KEY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, far, _now() + 1 hours));
        v.approve(id, bob, far, tooFar);
        // signed at nonce 0, held back, while bob's next action (another attempt) went first
        bytes32 other = v.open(alice, KEY2);
        uint64 d = _deadline();
        bytes memory held = _sig(v, bob, d, _aApprove(id, KEY));
        _approve(other, bob);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, bob));
        v.approve(id, bob, d, held);
        assertFalse(v.approved(id, bob));
    }

    function test_an_approval_in_the_wrong_state_is_refused() public {
        bytes32 none = keccak256("none");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoAttempt.selector, none));
        v.approve(none, bob, d, hex"00");

        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        _approve(id, carol);
        bytes memory s = _sig(v, dave, d, _aApprove(id, KEY));
        vm.expectRevert(_wrong(RecoveryVault.Status.Waiting));
        v.approve(id, dave, d, s);
        vm.warp(_now() + 48 hours);
        v.finalize(id);
        vm.expectRevert(_wrong(RecoveryVault.Status.Released));
        v.approve(id, dave, d, s);

        bytes32 id2 = v.open(alice, KEY2);
        _veto(id2);
        bytes memory s2 = _sig(v, dave, d, _aApprove(id2, KEY2));
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.approve(id2, dave, d, s2);
    }

    // =======================================================================================
    // veto
    // =======================================================================================

    function test_the_owner_vetoes_before_the_threshold() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        uint256 nonce = v.nonceOf(alice);
        _veto(id);
        RecoveryVault.Attempt memory a = v.attempt(id);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Vetoed));
        assertEq(a.approvals, 1, "what was approved stays on record");
        assertEq(v.nonceOf(alice), nonce + 1);
    }

    function test_the_owner_vetoes_after_the_threshold_and_after_the_wait_has_run_out() public {
        bytes32 id = _waiting();
        _veto(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Vetoed));
        assertEq(v.releasesAt(id), 0, "a vetoed attempt has no release time");

        // the wait has run out but nobody has finalised yet: the owner still can
        bytes32 id2 = v.open(alice, KEY2);
        _approve(id2, bob);
        _approve(id2, dave);
        vm.warp(_now() + 48 hours + 5 hours);
        _veto(id2);
        assertEq(uint8(_st(id2)), uint8(RecoveryVault.Status.Vetoed));
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.finalize(id2);
    }

    function test_only_the_owner_may_veto() public {
        bytes32 id = _waiting();
        uint64 d = _deadline();
        bytes memory err = abi.encodeWithSelector(PqAuth.BadSignature.selector, alice);
        // a contact, an outsider and the owner's own EVM account with someone else's key
        bytes memory byBob = _forged(v, alice, d, _aVeto(id), bob);
        vm.prank(bob);
        vm.expectRevert(err);
        v.veto(id, alice, d, byBob);
        bytes memory byEve = _forged(v, alice, d, _aVeto(id), eve);
        vm.expectRevert(err);
        v.veto(id, alice, d, byEve);
        vm.prank(alice);
        vm.expectRevert(err);
        v.veto(id, alice, d, byEve);
        // a contact's veto signed as her own action is not the owner's
        bytes memory bobsOwn = _sig(v, bob, d, _aVeto(id));
        vm.expectRevert(err);
        v.veto(id, alice, d, bobsOwn);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
        assertEq(v.nonceOf(alice), 1, "only the setup moved the owner's nonce");
    }

    /// The relay names the signer in the calldata: naming anyone but the attempt's owner is refused, whether the
    /// good owner's signature or the other account's own is sent, and nothing changes.
    function test_a_veto_naming_another_owner_is_refused_and_changes_nothing() public {
        bytes32 id = _waiting();
        uint64 d = _deadline();
        bytes memory byOwner = _sig(v, alice, d, _aVeto(id));
        // a contact signs the veto as herself and names herself; a stranger does the same
        bytes memory byBob = _sig(v, bob, d, _aVeto(id));
        bytes memory byEve = _sig(v, eve, d, _aVeto(id));
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, bob));
        v.veto(id, bob, d, byBob);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(id, eve, d, byEve);
        // the owner's own good signature, with someone else named: a contact, a stranger, the key-less, zero
        address[4] memory named = [carol, eve, nobody, address(0)];
        for (uint256 i = 0; i < named.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, named[i]));
            v.veto(id, named[i], d, byOwner);
            vm.prank(named[i]);
            vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, named[i]));
            v.veto(id, named[i], d, byOwner);
        }
        // another owner who has an attempt of her own cannot veto this one
        _splitAs(bob, 1, _list(alice, carol), 1);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, bob));
        v.veto(id, bob, d, byOwner);
        // nothing moved
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
        assertEq(v.nonceOf(alice), 1, "only the setup moved the owner's nonce");
        assertEq(v.nonceOf(bob), 2, "bob moved his own nonce twice: his approval and his own setup, nothing else");
        assertEq(v.nonceOf(eve), 0);
        assertTrue(v.releasesAt(id) != 0, "the wait still runs");
        // the same signature then lands with the right owner named
        v.veto(id, alice, d, byOwner);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Vetoed));
    }

    /// The order of the checks in veto: the attempt (NoAttempt), then who is named (NotOwner), then its state, then
    /// the deadline and the signature.
    function test_the_order_of_the_checks_in_veto() public {
        bytes32 none = keccak256("none");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoAttempt.selector, none));
        v.veto(none, eve, d, hex"00"); // no attempt: NoAttempt, whoever is named

        bytes32 id = _waiting();
        // a wrong owner beats the signature and the deadline
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(id, eve, d, hex"00");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(id, eve, _now() - 1, hex"00");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(id, eve, _now() + 1 days, hex"00");
        // the right owner: the deadline, then the signature
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, _now() - 1));
        v.veto(id, alice, _now() - 1, hex"00");
        bytes memory forged = _forged(v, alice, d, _aVeto(id), eve);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.veto(id, alice, d, forged);
        // a wrong owner beats the state: a vetoed and a released attempt both say NotOwner to a stranger
        bytes32 released = id;
        vm.warp(_now() + 48 hours);
        v.finalize(released);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(released, eve, d, hex"00");
        bytes32 vetoed = v.open(alice, KEY2);
        _veto(vetoed);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, eve));
        v.veto(vetoed, eve, d, hex"00");
        // and the right owner then gets the state
        vm.expectRevert(_wrong(RecoveryVault.Status.Released));
        v.veto(released, alice, d, hex"00");
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.veto(vetoed, alice, d, hex"00");
    }

    function test_a_veto_after_release_or_twice_is_refused() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 48 hours);
        v.finalize(id);
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aVeto(id));
        vm.expectRevert(_wrong(RecoveryVault.Status.Released));
        v.veto(id, alice, d, s);

        bytes32 id2 = v.open(alice, KEY2);
        _veto(id2);
        bytes memory s2 = _sig(v, alice, d, _aVeto(id2));
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.veto(id2, alice, d, s2);

        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoAttempt.selector, none));
        v.veto(none, alice, d, s2);
    }

    function test_a_veto_signature_binds_the_attempt_the_deadline_and_the_nonce() public {
        _setup();
        bytes32 a = _open();
        bytes32 b = v.open(alice, KEY2);
        uint64 d = _deadline();
        bytes memory err = abi.encodeWithSelector(PqAuth.BadSignature.selector, alice);
        bytes memory forA = _sig(v, alice, d, _aVeto(a));
        vm.expectRevert(err);
        v.veto(b, alice, d, forA);
        bytes memory approveSig = _sig(v, alice, d, _aApprove(a, KEY));
        vm.expectRevert(err);
        v.veto(a, alice, d, approveSig);
        uint64 past = _now() - 1;
        bytes memory expired = _sig(v, alice, past, _aVeto(a));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, past));
        v.veto(a, alice, past, expired);
        uint64 far = _now() + 1 hours + 1;
        bytes memory tooFar = _sig(v, alice, far, _aVeto(a));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, far, _now() + 1 hours));
        v.veto(a, alice, far, tooFar);
        // a veto held back is stale once the owner's nonce moved
        v.veto(a, alice, d, forA);
        vm.expectRevert(err);
        v.veto(b, alice, d, forA); // the replay, even for the matching id it would fail on the signature first
        assertEq(uint8(_st(b)), uint8(RecoveryVault.Status.Open));
    }

    function test_a_vetoed_attempt_is_dead() public {
        bytes32 id = _waiting();
        _veto(id);
        uint64 d = _deadline();
        bytes memory s = _sig(v, dave, d, _aApprove(id, KEY));
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.approve(id, dave, d, s);
        vm.warp(_now() + 365 days);
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.finalize(id);
        assertEq(v.releasesAt(id), 0);
    }

    function test_the_owner_may_veto_an_attempt_the_re_split_ended_and_one_past_its_life() public {
        bytes32 id = _waiting();
        _split(2, _three(), 2);
        _veto(id); // the attempt is stuck in Waiting after the re-split: the owner can still close it
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Vetoed));

        bytes32 old = v.open(alice, KEY2);
        vm.warp(_now() + 30 days);
        _veto(old);
        assertEq(uint8(_st(old)), uint8(RecoveryVault.Status.Vetoed));
    }

    function test_a_veto_needs_the_owners_key_service_to_answer() public {
        bytes32 id = _waiting();
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aVeto(id));
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, alice));
        v.veto(id, alice, d, s);
        vm.etch(address(0x0A02), keyService);
        v.veto(id, alice, d, s);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Vetoed));
    }

    // =======================================================================================
    // finalize
    // =======================================================================================

    function test_finalize_before_and_at_the_end_of_the_wait() public {
        bytes32 id = _waiting();
        uint64 from = v.attempt(id).waitFrom;
        uint64 at = from + 48 hours;
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, at));
        v.finalize(id);
        vm.warp(at - 1);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, at));
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
        vm.warp(at);
        vm.prank(eve); // anyone may record it
        v.finalize(id);
        RecoveryVault.Attempt memory a = v.attempt(id);
        assertEq(uint8(a.status), uint8(RecoveryVault.Status.Released));
        assertEq(a.releasedAt, at);
        assertEq(a.waitFrom, from);
        assertEq(v.releasesAt(id), 0, "a released attempt has no time running");
        assertEq(v.pqcOutageAt(), 0);
        vm.expectRevert(_wrong(RecoveryVault.Status.Released));
        v.finalize(id);
    }

    function test_finalize_long_after_the_wait_still_releases() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 400 days);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
        assertEq(v.attempt(id).releasedAt, _now());
    }

    function test_finalize_in_the_wrong_state_is_refused() public {
        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NoAttempt.selector, none));
        v.finalize(none);
        _setup();
        bytes32 open_ = _open();
        vm.warp(_now() + 100 days);
        vm.expectRevert(_wrong(RecoveryVault.Status.Open));
        v.finalize(open_); // never approved enough: no wait ever started
        bytes32 id = v.open(alice, KEY2);
        _veto(id);
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.finalize(id);
    }

    function test_a_re_split_during_the_wait_stops_the_release() public {
        bytes32 id = _waiting();
        uint64 at = v.attempt(id).waitFrom + 48 hours;
        _split(2, _three(), 2);
        // refused for the new contacts before the time is even looked at
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(2)));
        v.finalize(id);
        vm.warp(at + 10 days);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(2)));
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting), "it stays Waiting and is never Released");
        // nobody can add approvals to it, and it can only be closed by a veto
        uint64 d = _deadline();
        bytes memory s = _sig(v, dave, d, _aApprove(id, KEY));
        vm.expectRevert(_wrong(RecoveryVault.Status.Waiting));
        v.approve(id, dave, d, s);
    }

    /// An attempt a re-split made unreleasable has no release time: the view says 0, as finalize says Superseded.
    function test_releasesAt_is_zero_once_a_re_split_ended_the_attempt() public {
        bytes32 id = _waiting();
        uint64 at = v.attempt(id).waitFrom + 48 hours;
        assertEq(v.releasesAt(id), at, "running before the re-split");
        _split(2, _three(), 2);
        assertEq(v.releasesAt(id), 0, "no time after the re-split");
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting), "it stays Waiting; only a veto closes it");
        vm.warp(at);
        assertEq(v.releasesAt(id), 0);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.Superseded.selector, uint32(1), uint32(2)));
        v.finalize(id);
        // an attempt opened under the new contacts has its time as usual
        bytes32 id2 = v.open(alice, KEY2);
        _approve(id2, bob);
        _approve(id2, carol);
        assertEq(v.releasesAt(id2), _now() + 48 hours);
        // another owner's re-split does not touch this one
        _splitAs(bob, 1, _list(alice, carol), 1);
        _splitAs(bob, 2, _list(alice), 1);
        assertEq(v.releasesAt(id2), _now() + 48 hours);
    }

    /// The wait is counted from the approval that reached the threshold, not from the first approval or the opening,
    /// and an attempt may be released long after its seven days to gather approvals ended.
    function test_the_wait_runs_from_the_last_needed_approval() public {
        _setup();
        bytes32 id = _open();
        uint64 opened = _now();
        _approve(id, bob);
        vm.warp(opened + 6 days);
        _approve(id, carol);
        uint64 from = _now();
        assertEq(v.attempt(id).waitFrom, from);
        vm.warp(from + 48 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, from + 48 hours));
        v.finalize(id);
        vm.warp(from + 48 hours);
        assertTrue(_now() > opened + 7 days, "this is past the attempt's seven days");
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
    }

    // ---- the key service outage (CapsuleVault's pattern) --------------------------------------

    /// If QoreChain's post-quantum precompiles stop answering, the owner cannot sign a veto: finalize records the
    /// outage and releases nothing, and once they answer again releases still wait a day after the last outage seen.
    function test_a_release_waits_through_a_key_service_outage_and_a_day_after() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 49 hours);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        uint64 outage = _now();
        vm.expectEmit(false, false, false, true);
        emit RecoveryVault.PqcOutage(outage);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting), "nothing is released in an outage");
        assertEq(v.pqcOutageAt(), outage);
        assertEq(v.attempt(id).releasedAt, 0);
        vm.etch(address(0x0A02), keyService);
        // the view says the same as finalize: nothing is released before the day is over
        assertEq(v.releasesAt(id), outage + 1 days);
        vm.warp(outage + 1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, outage + 1 days));
        v.finalize(id);
        vm.warp(outage + 1 days);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
        assertEq(v.attempt(id).releasedAt, outage + 1 days);
    }

    /// The owner who could not veto during the outage has the day after it.
    function test_the_owner_may_veto_in_the_grace_day_after_an_outage() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 49 hours);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.finalize(id);
        vm.etch(address(0x0A02), keyService);
        vm.warp(_now() + 12 hours);
        _veto(id);
        vm.warp(_now() + 2 days);
        vm.expectRevert(_wrong(RecoveryVault.Status.Vetoed));
        v.finalize(id);
    }

    function test_each_silent_precompile_and_each_way_of_being_silent_is_an_outage() public {
        // pqcKeyStatus must answer with at least 160 bytes, pqcVerify with at least 32: one byte less is silence
        address[2] memory precompile = [address(0x0A02), address(0x0A01)];
        bytes[2] memory tooShort = [type(ShortAnswer).runtimeCode, type(ShortAnswer31).runtimeCode];
        for (uint256 p = 0; p < precompile.length; p++) {
            bytes[3] memory silence = [bytes(hex""), tooShort[p], type(RevertingPrecompile).runtimeCode];
            for (uint256 k = 0; k < silence.length; k++) {
                uint256 snap = vm.snapshotState();
                bytes32 id = _waiting();
                vm.warp(_now() + 48 hours);
                vm.etch(precompile[p], silence[k]);
                uint64 outage = _now();
                v.finalize(id);
                assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting), "released while a precompile was silent");
                assertEq(v.pqcOutageAt(), outage, "no outage recorded");
                vm.revertToState(snap);
            }
        }
    }

    function test_an_outage_that_ended_long_before_the_wait_does_nothing() public {
        _setup();
        bytes32 id = _open();
        bytes memory verify = address(0x0A01).code;
        vm.etch(address(0x0A01), hex"");
        v.noteOutage();
        vm.etch(address(0x0A01), verify);
        uint64 outage = _now();
        vm.warp(_now() + 3 days);
        _approve(id, bob);
        _approve(id, carol);
        uint64 from = _now();
        assertEq(v.releasesAt(id), from + 48 hours, "the old outage is more than a day older than the end of the wait");
        vm.warp(from + 48 hours);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
        assertEq(v.pqcOutageAt(), outage);
    }

    function test_the_grace_day_and_the_wait_whichever_is_later_decides() public {
        bytes32 id = _waiting();
        uint64 at = v.attempt(id).waitFrom + 48 hours;
        bytes memory verify = address(0x0A01).code;
        // an outage just before the wait ends pushes it a day past the outage
        vm.warp(at - 1 hours);
        vm.etch(address(0x0A01), hex"");
        v.noteOutage();
        vm.etch(address(0x0A01), verify);
        uint64 outage = _now();
        assertEq(v.releasesAt(id), outage + 1 days);
        // an outage exactly one day before the end of the wait ties with it
        bytes32 id2 = v.open(alice, KEY2);
        vm.warp(outage + 1 days);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
        assertEq(uint8(_st(id2)), uint8(RecoveryVault.Status.Open));
    }

    function test_an_outage_delays_every_attempt_in_the_vault_not_only_the_one_that_found_it() public {
        bytes32 a = _waiting();
        _splitAs(bob, 1, _list(alice, carol), 1);
        bytes32 b = v.open(bob, KEY);
        _approve(b, alice);
        uint64 atA = v.attempt(a).waitFrom + 48 hours;
        vm.warp(atA);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        vm.etch(address(0x0A02), keyService);
        uint64 outage = _now();
        assertEq(v.releasesAt(a), outage + 1 days);
        assertEq(v.releasesAt(b), outage + 1 days, "bob's owner's attempt waits too");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, outage + 1 days));
        v.finalize(b);
    }

    function test_a_second_outage_delays_again() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 48 hours);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        uint64 first = _now();
        vm.etch(address(0x0A02), keyService);
        vm.warp(first + 20 hours);
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        uint64 second = _now();
        vm.etch(address(0x0A02), keyService);
        assertEq(v.pqcOutageAt(), second);
        vm.warp(first + 1 days);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, second + 1 days));
        v.finalize(id);
        vm.warp(second + 1 days);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
    }

    /// Nobody can fake an outage by giving finalize too little gas for the check: below the minimum it refuses, and at
    /// the minimum the precompiles have plenty and answer.
    function test_an_outage_cannot_be_faked_by_starving_the_check_of_gas() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 48 hours);
        uint256 minGas = v.FINALIZE_MIN_GAS();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NeedsGas.selector, minGas));
        v.finalize{gas: 100_000}(id);
        assertEq(v.pqcOutageAt(), 0, "no outage was recorded by the refused call");
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
        v.finalize{gas: 400_000}(id);
        assertEq(v.pqcOutageAt(), 0, "no outage recorded");
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
    }

    /// The time is checked before the gas: a call that is early says so whatever gas it carries.
    function test_the_time_is_checked_before_the_gas() public {
        bytes32 id = _waiting();
        uint64 at = v.attempt(id).waitFrom + 48 hours;
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, at));
        v.finalize{gas: 100_000}(id);
    }

    function test_anyone_can_record_an_outage_but_only_a_real_one() public {
        _setup();
        vm.expectRevert(RecoveryVault.PqcAnswering.selector);
        v.noteOutage();
        assertEq(v.pqcOutageAt(), 0);
        uint256 minGas = v.FINALIZE_MIN_GAS();
        bytes memory verify = address(0x0A01).code;
        vm.etch(address(0x0A01), hex"");
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NeedsGas.selector, minGas));
        v.noteOutage{gas: 100_000}();
        assertEq(v.pqcOutageAt(), 0);
        uint64 outage = _now();
        vm.expectEmit(false, false, false, true);
        emit RecoveryVault.PqcOutage(outage);
        vm.prank(eve);
        v.noteOutage();
        assertEq(v.pqcOutageAt(), outage);
        vm.etch(address(0x0A01), verify);
        // answering again: a call records nothing and the earlier time stays
        vm.warp(_now() + 1 hours);
        vm.expectRevert(RecoveryVault.PqcAnswering.selector);
        v.noteOutage();
        assertEq(v.pqcOutageAt(), outage);
    }

    function test_an_outage_noted_with_no_attempt_still_counts() public {
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        vm.etch(address(0x0A02), keyService);
        uint64 outage = _now();
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        _approve(id, carol);
        // the wait is two days, the outage was just now: the wait ends first, the day after the outage is shorter
        assertEq(v.releasesAt(id), _now() + 48 hours);
        assertEq(v.pqcOutageAt(), outage);
    }

    // =======================================================================================
    // releasesAt
    // =======================================================================================

    function test_releasesAt_is_zero_unless_a_wait_is_running() public {
        bytes32 none = keccak256("none");
        assertEq(v.releasesAt(none), 0);
        _setup();
        bytes32 id = _open();
        assertEq(v.releasesAt(id), 0, "open");
        _approve(id, bob);
        assertEq(v.releasesAt(id), 0, "open with one approval");
        _approve(id, carol);
        assertEq(v.releasesAt(id), _now() + 48 hours, "waiting");
        vm.warp(_now() + 48 hours);
        v.finalize(id);
        assertEq(v.releasesAt(id), 0, "released");
        bytes32 id2 = v.open(alice, KEY2);
        _approve(id2, bob);
        _approve(id2, carol);
        _veto(id2);
        assertEq(v.releasesAt(id2), 0, "vetoed");
    }

    // =======================================================================================
    // the whole recovery, as the app runs it
    // =======================================================================================

    function test_a_whole_recovery() public {
        _setup();
        bytes32 id = v.open(alice, KEY);
        _approve(id, carol);
        vm.warp(_now() + 3 hours);
        _approve(id, dave);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Waiting));
        vm.warp(_now() + 47 hours);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, v.releasesAt(id)));
        v.finalize(id);
        vm.warp(_now() + 1 hours);
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(RecoveryVault.Status.Released));
        assertEq(v.attempt(id).approvals, 2);
        assertEq(v.attempt(id).keyHash, KEY, "the contacts' devices seal to this device's key");
    }
}

/// The exact events of every write, and nothing more.
contract RecoveryVaultEventsTest is RecoveryBase {
    function test_set_contacts_emits_exactly_contacts_set() public {
        address[] memory c = _three();
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aSet(4, c, 2));
        vm.recordLogs();
        v.setContacts(alice, 4, c, 2, d, s);
        _exactly(
            address(v),
            _one(Want(_t(RecoveryVault.ContactsSet.selector, _a(alice)), abi.encode(uint32(4), c, uint8(2))))
        );
    }

    function test_open_emits_exactly_attempt_opened() public {
        _setup();
        vm.warp(_now() + 5 minutes);
        bytes32 id = v.idOf(alice, KEY);
        vm.recordLogs();
        v.open(alice, KEY);
        _exactly(
            address(v),
            _one(Want(_t(RecoveryVault.AttemptOpened.selector, id, _a(alice)), abi.encode(KEY, uint32(1), _now())))
        );
    }

    function test_an_approval_below_the_threshold_emits_exactly_approved() public {
        _setup();
        bytes32 id = _open();
        vm.warp(_now() + 1 minutes);
        vm.recordLogs();
        _approve(id, bob);
        _exactly(address(v), _one(Want(_t(RecoveryVault.Approved.selector, id, _a(bob)), abi.encode(uint8(1), _now()))));
    }

    /// The approval that reaches the threshold emits Approved and then WaitStarted, in that order.
    function test_the_threshold_approval_emits_approved_then_wait_started() public {
        _setup();
        bytes32 id = _open();
        _approve(id, bob);
        vm.warp(_now() + 1 hours);
        vm.recordLogs();
        _approve(id, dave);
        _exactly(
            address(v),
            _two(
                Want(_t(RecoveryVault.Approved.selector, id, _a(dave)), abi.encode(uint8(2), _now())),
                Want(_t(RecoveryVault.WaitStarted.selector, id), abi.encode(_now(), _now() + 48 hours))
            )
        );
    }

    function test_veto_emits_exactly_vetoed() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 2 hours);
        vm.recordLogs();
        _veto(id);
        _exactly(address(v), _one(Want(_t(RecoveryVault.Vetoed.selector, id, _a(alice)), abi.encode(_now()))));
    }

    function test_finalize_emits_exactly_released() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 49 hours);
        vm.recordLogs();
        v.finalize(id);
        _exactly(address(v), _one(Want(_t(RecoveryVault.Released.selector, id), abi.encode(_now()))));
    }

    function test_an_outage_emits_exactly_pqc_outage_from_finalize_and_from_note_outage() public {
        bytes32 id = _waiting();
        vm.warp(_now() + 49 hours);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        vm.recordLogs();
        v.finalize(id);
        _exactly(address(v), _one(Want(_t(RecoveryVault.PqcOutage.selector), abi.encode(_now()))));
        vm.warp(_now() + 1 hours);
        vm.recordLogs();
        v.noteOutage();
        _exactly(address(v), _one(Want(_t(RecoveryVault.PqcOutage.selector), abi.encode(_now()))));
        vm.etch(address(0x0A02), keyService);
    }

    function test_refused_calls_emit_nothing() public {
        _setup();
        bytes32 id = _open();
        vm.recordLogs();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptExists.selector, id));
        v.open(alice, KEY);
        vm.expectRevert(_wrong(RecoveryVault.Status.Open));
        v.finalize(id);
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.PqcAnswering.selector));
        v.noteOutage();
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, eve));
        v.approve(id, eve, d, hex"00");
        assertEq(vm.getRecordedLogs().length, 0);
    }
}

/// Fuzz tests: thresholds, contact counts and times, against rules stated independently of the code.
contract RecoveryVaultFuzzTest is RecoveryBase {
    /// Twelve addresses: ten contacts with keys (the most a setup may name) and two that are never used.
    address[12] internal pool;

    function setUp() public override {
        super.setUp();
        for (uint256 i = 0; i < 12; i++) {
            pool[i] = makeAddr(string.concat("pool", vm.toString(i)));
            if (i < 10) _key(pool[i]);
        }
    }

    function _first(uint256 n) internal view returns (address[] memory c) {
        c = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            c[i] = pool[i];
        }
    }

    /// The setup rule, written out: 1 to 10 contacts, a threshold from 1 to their number, no repeats, no zero, no
    /// owner, and a version above the last.
    function testFuzz_the_setup_rule(uint256 n, uint256 t, uint32 version, uint8 flaw) public {
        n = bound(n, 0, 12);
        t = bound(t, 0, 13);
        flaw = uint8(bound(flaw, 0, 3));
        address[] memory c = _first(n);
        bool flawed;
        if (flaw == 1 && n >= 2) {
            c[1] = c[0];
            flawed = true;
        } else if (flaw == 2 && n >= 1) {
            c[n - 1] = alice;
            flawed = true;
        } else if (flaw == 3 && n >= 1) {
            c[0] = address(0);
            flawed = true;
        }
        bool valid = n >= 1 && n <= 10 && t >= 1 && t <= n && version >= 1 && !flawed;
        uint8 th = uint8(t);
        if (!valid) {
            vm.expectRevert(_bad());
            v.setContacts(alice, version, c, th, _deadline(), hex"00");
            assertEq(v.setupOf(alice).version, 0);
        } else {
            _split(version, c, th);
            RecoveryVault.Setup memory s = v.setupOf(alice);
            assertEq(s.version, version);
            assertEq(s.threshold, th);
            assertEq(s.contacts.length, n);
            for (uint256 i = 0; i < n; i++) {
                assertTrue(v.isContact(alice, version, c[i]));
            }
        }
    }

    /// Versions only go up, by any step.
    function testFuzz_versions_only_increase(uint32 first, uint32 second) public {
        first = uint32(bound(first, 1, type(uint32).max));
        address[] memory c = _first(3);
        _split(first, c, 2);
        if (second > first) {
            _split(second, c, 2);
            assertEq(v.setupOf(alice).version, second);
        } else {
            vm.expectRevert(_bad());
            v.setContacts(alice, second, c, 2, _deadline(), hex"00");
            assertEq(v.setupOf(alice).version, first);
        }
    }

    /// With n contacts and a threshold t, k approvals in a row: the first t land and the wait starts at the t-th, any
    /// more are refused because the wait is already running.
    function testFuzz_threshold_counting(uint256 n, uint256 t, uint256 k) public {
        n = bound(n, 1, 10);
        t = bound(t, 1, n);
        k = bound(k, 0, n);
        _split(1, _first(n), uint8(t));
        bytes32 id = _open();
        uint256 started;
        for (uint256 i = 0; i < k; i++) {
            if (i < t) {
                vm.recordLogs();
                _approve(id, pool[i]);
                Vm.Log[] memory logs = vm.getRecordedLogs();
                for (uint256 j = 0; j < logs.length; j++) {
                    if (logs[j].topics[0] == RecoveryVault.WaitStarted.selector) started++;
                }
            } else {
                uint64 d = _deadline();
                bytes memory s = _sig(v, pool[i], d, _aApprove(id, KEY));
                vm.expectRevert(_wrong(RecoveryVault.Status.Waiting));
                v.approve(id, pool[i], d, s);
            }
        }
        RecoveryVault.Attempt memory a = v.attempt(id);
        uint256 landed = k < t ? k : t;
        assertEq(a.approvals, landed);
        assertEq(uint8(a.status), uint8(k >= t ? RecoveryVault.Status.Waiting : RecoveryVault.Status.Open));
        assertEq(started, k >= t ? 1 : 0, "the wait starts exactly once, at the threshold");
        assertEq(a.waitFrom, k >= t ? _now() : 0);
        for (uint256 i = 0; i < n; i++) {
            assertEq(v.approved(id, pool[i]), i < landed);
        }
    }

    /// Anyone can ask to approve; only a contact of the attempt's version lands.
    function testFuzz_only_contacts_approve(uint256 who, uint256 n) public {
        n = bound(n, 1, 10);
        who = bound(who, 0, 12);
        _split(1, _first(n), 1);
        bytes32 id = _open();
        address actor = who == 11 ? alice : who == 12 ? eve : pool[who];
        bool isOne = who < n;
        uint64 d = _deadline();
        bytes memory s = _sig(v, actor, d, _aApprove(id, KEY));
        if (!isOne) vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotContact.selector, actor));
        v.approve(id, actor, d, s);
        assertEq(v.attempt(id).approvals, isOne ? 1 : 0);
    }

    /// An approval lands exactly while the attempt is at most seven days old.
    function testFuzz_the_attempt_life(uint64 dt) public {
        dt = uint64(bound(dt, 0, 14 days));
        _split(1, _first(3), 1);
        bytes32 id = _open();
        vm.warp(_now() + dt);
        uint64 d = _deadline();
        bytes memory s = _sig(v, pool[0], d, _aApprove(id, KEY));
        if (dt > 7 days) {
            vm.expectRevert(abi.encodeWithSelector(RecoveryVault.AttemptOver.selector, v.attempt(id).openedAt + 7 days));
        }
        v.approve(id, pool[0], d, s);
        assertEq(uint8(_st(id)), uint8(dt > 7 days ? RecoveryVault.Status.Open : RecoveryVault.Status.Waiting));
    }

    /// A veto lands only when it names the attempt's own owner (and is signed by her).
    function testFuzz_a_veto_must_name_the_attempts_owner(uint256 who) public {
        _split(1, _first(3), 2);
        bytes32 id = _open();
        address[5] memory all = [alice, pool[0], pool[1], eve, address(0)];
        address named = all[bound(who, 0, 4)];
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aVeto(id));
        if (named != alice) vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotOwner.selector, named));
        v.veto(id, named, d, s);
        assertEq(uint8(_st(id)), uint8(named == alice ? RecoveryVault.Status.Vetoed : RecoveryVault.Status.Open));
    }

    /// A release lands exactly when the wait is over, and never before.
    function testFuzz_the_wait(uint64 dt) public {
        dt = uint64(bound(dt, 0, 4 days));
        _split(1, _first(3), 2);
        bytes32 id = _open();
        _approve(id, pool[0]);
        _approve(id, pool[1]);
        uint64 from = _now();
        vm.warp(from + dt);
        if (dt < 48 hours) {
            vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, from + 48 hours));
        }
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(dt < 48 hours ? RecoveryVault.Status.Waiting : RecoveryVault.Status.Released));
    }

    /// With an outage at any moment, a release lands exactly at the later of the end of the wait and a day after the
    /// outage.
    function testFuzz_the_outage_grace(uint64 outageAfter, uint64 tryAfter) public {
        outageAfter = uint64(bound(outageAfter, 0, 4 days));
        tryAfter = uint64(bound(tryAfter, 0, 6 days));
        _split(1, _first(3), 2);
        bytes32 id = _open();
        _approve(id, pool[0]);
        _approve(id, pool[1]);
        uint64 from = _now();
        vm.warp(from + outageAfter);
        bytes memory keyService = address(0x0A02).code;
        vm.etch(address(0x0A02), hex"");
        v.noteOutage();
        vm.etch(address(0x0A02), keyService);
        uint64 outage = _now();
        uint64 ready = from + 48 hours;
        if (outage + 1 days > ready) ready = outage + 1 days;
        assertEq(v.releasesAt(id), ready);
        uint64 at = outage + tryAfter;
        vm.warp(at);
        if (at < ready) {
            vm.expectRevert(abi.encodeWithSelector(RecoveryVault.NotYet.selector, ready));
        }
        v.finalize(id);
        assertEq(uint8(_st(id)), uint8(at < ready ? RecoveryVault.Status.Waiting : RecoveryVault.Status.Released));
    }
}
