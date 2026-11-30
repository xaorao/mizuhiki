// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {AnchorBook} from "../src/AnchorBook.sol";
import {PqAuth} from "../src/PqAuth.sol";

contract AnchorBookTest is Base {
    AnchorBook internal book;
    bytes32 internal constant H = keccak256("a contract, version 3");

    function setUp() public override {
        super.setUp();
        book = new AnchorBook();
    }

    function _action(bytes32 h, bytes32 kind) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("anchor"), h, kind));
    }

    function _anchor(address who, bytes32 h, bytes32 kind) internal {
        uint64 d = _deadline();
        book.anchor(who, h, kind, d, _sig(book, who, d, _action(h, kind)));
    }

    function test_records_and_reads_back() public {
        uint64 d = _deadline();
        bytes memory s = _sig(book, alice, d, _action(H, "document"));
        vm.expectEmit(true, true, true, true);
        emit AnchorBook.Anchored(H, alice, "document", uint64(vm.getBlockTimestamp()));
        vm.prank(relayer);
        book.anchor(alice, H, "document", d, s);
        (uint64 at, uint64 blockNumber, bytes32 kind) = book.anchorOf(H, alice);
        assertEq(at, T0);
        assertEq(blockNumber, uint64(vm.getBlockNumber()));
        assertEq(kind, bytes32("document"));
        assertEq(book.anchorCount(H), 1);
        (uint64 none,,) = book.anchorOf(H, bob);
        assertEq(none, 0);
    }

    /// The review's M2 case: someone who learned the fingerprint anchors it first. The author's own
    /// anchor still goes through, and both records stand, in order.
    function test_a_front_runner_cannot_block_the_author() public {
        _anchor(bob, H, "document");
        vm.warp(T0 + 5);
        _anchor(alice, H, "document");
        (address[] memory by, uint64[] memory at,, bytes32[] memory kind) = book.anchorsOf(H, 0, 10);
        assertEq(by.length, 2);
        assertEq(by[0], bob);
        assertEq(by[1], alice);
        assertEq(at[0], T0);
        assertEq(at[1], T0 + 5);
        assertEq(kind[1], bytes32("document"));
        (uint64 aliceAt,,) = book.anchorOf(H, alice);
        assertEq(aliceAt, T0 + 5);
    }

    function test_the_same_account_records_a_fingerprint_once() public {
        _anchor(alice, H, "document");
        uint64 d = _deadline();
        bytes memory again = _sig(book, alice, d, _action(H, "document"));
        vm.expectRevert(abi.encodeWithSelector(AnchorBook.AlreadyAnchored.selector, H, alice));
        book.anchor(alice, H, "document", d, again);
        bytes memory otherKind = _sig(book, alice, d, _action(H, "photo"));
        vm.expectRevert(abi.encodeWithSelector(AnchorBook.AlreadyAnchored.selector, H, alice));
        book.anchor(alice, H, "photo", d, otherKind);
        (,, bytes32 kind) = book.anchorOf(H, alice);
        assertEq(kind, bytes32("document"), "a record never changes");
    }

    function test_only_the_account_itself_can_anchor_for_it() public {
        uint64 d = _deadline();
        bytes memory forged = _forged(book, alice, d, _action(H, "document"), bob);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        book.anchor(alice, H, "document", d, forged);
        // A signature for another fingerprint or kind does not carry over.
        bytes memory other = _sig(book, alice, d, _action(keccak256("other"), "document"));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        book.anchor(alice, H, "document", d, other);
        bytes memory otherKind = _sig(book, alice, d, _action(H, "photo"));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        book.anchor(alice, H, "document", d, otherKind);
        assertEq(book.anchorCount(H), 0);
    }

    function test_a_signature_is_used_once() public {
        bytes32 h2 = keccak256("second");
        uint64 d = _deadline();
        bytes memory s = _sig(book, alice, d, _action(H, "document"));
        book.anchor(alice, H, "document", d, s);
        // Same bytes replayed on another fingerprint: the nonce moved, so it no longer verifies.
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        book.anchor(alice, h2, "document", d, s);
    }

    /// A note held back by a relay (a removal, a page floor) cannot be added later, out of the order the author meant.
    function test_a_held_back_note_expires() public {
        uint64 d = _deadline();
        bytes memory held = _sig(book, alice, d, _action(H, "note"));
        vm.warp(d + 1);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, d));
        book.anchor(alice, H, "note", d, held);
    }

    function test_unregistered_or_unproven_keys_are_refused() public {
        address eve = makeAddr("eve");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, eve));
        book.anchor(eve, H, "document", d, hex"00");
        status.set(dave, keyOf[dave], true, false);
        bytes memory s = _sig(book, dave, d, _action(H, "document"));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.PossessionNotProven.selector, dave));
        book.anchor(dave, H, "document", d, s);
    }

    function test_pages_through_many_records() public {
        address[4] memory who = [alice, bob, carol, dave];
        for (uint256 i = 0; i < who.length; i++) {
            _anchor(who[i], H, "document");
        }
        (address[] memory p1,,,) = book.anchorsOf(H, 0, 3);
        (address[] memory p2,,,) = book.anchorsOf(H, 3, 3);
        (address[] memory p3,,,) = book.anchorsOf(H, 9, 3);
        (address[] memory p4,,,) = book.anchorsOf(H, 1, 0);
        (address[] memory all,,,) = book.anchorsOf(H, 0, type(uint256).max);
        assertEq(p1.length, 3);
        assertEq(p2.length, 1);
        assertEq(p2[0], dave);
        assertEq(p3.length, 0);
        assertEq(p4.length, 0);
        assertEq(all.length, 4);
        assertEq(book.anchorCount(H), 4);
    }
}
