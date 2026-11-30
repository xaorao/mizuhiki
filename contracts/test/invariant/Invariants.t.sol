// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "../Base.sol";
import {MizuhikiRegistry} from "../../src/MizuhikiRegistry.sol";
import {CapsuleVault} from "../../src/CapsuleVault.sol";
import {AnchorBook} from "../../src/AnchorBook.sol";
import {Handler} from "./Handler.sol";
import {console2} from "forge-std/console2.sol";

/// After every call of a random sequence (see Handler), the whole state of the three contracts equals the model, and
/// the security rules hold.
contract InvariantsTest is Base {
    MizuhikiRegistry internal reg;
    CapsuleVault internal vault;
    AnchorBook internal book;
    Handler internal h;
    address internal eve = makeAddr("eve");
    address[6] internal everyone;

    function setUp() public override {
        super.setUp();
        _key(eve);
        reg = new MizuhikiRegistry();
        vault = new CapsuleVault();
        book = new AnchorBook();
        h = new Handler(reg, vault, book, [alice, bob, carol, dave], eve);
        everyone = [alice, bob, carol, dave, h.extras(0), h.extras(1)];
        bytes4[] memory s = new bytes4[](27);
        s[0] = Handler.warp.selector;
        s[1] = Handler.commit.selector;
        s[2] = Handler.register.selector;
        s[3] = Handler.claimName.selector;
        s[4] = Handler.releaseName.selector;
        s[5] = Handler.setPrimaryName.selector;
        s[6] = Handler.setCard.selector;
        s[7] = Handler.publish.selector;
        s[8] = Handler.createRoom.selector;
        s[9] = Handler.rotateRoom.selector;
        s[10] = Handler.setRole.selector;
        s[11] = Handler.transferRoom.selector;
        s[12] = Handler.closeRoom.selector;
        s[13] = Handler.create.selector;
        s[14] = Handler.setGuardians.selector;
        s[15] = Handler.checkIn.selector;
        s[16] = Handler.reject.selector;
        s[17] = Handler.releaseNow.selector;
        s[18] = Handler.cancel.selector;
        s[19] = Handler.request.selector;
        s[20] = Handler.finalize.selector;
        s[21] = Handler.anchor.selector;
        s[22] = Handler.attackForged.selector;
        s[23] = Handler.attackReplay.selector;
        s[24] = Handler.attackDeadline.selector;
        s[25] = Handler.attackCrossContract.selector;
        s[26] = Handler.attackNoteOutage.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
        targetContract(address(h));
    }

    function invariant_01_every_name_has_exactly_the_owner_the_model_says() public view {
        for (uint256 i = 0; i < 8; i++) {
            bytes32 nh = keccak256(bytes(h.nameAt(i)));
            assertEq(reg.ownerOfName(nh), h.mNameOwner(i));
        }
    }

    function invariant_02_a_primary_name_is_always_one_the_account_holds() public view {
        for (uint256 i = 0; i < 4; i++) {
            address a = everyone[i];
            bytes32 p = reg.primaryName(a);
            assertEq(p, h.mPrimary(a));
            if (p != bytes32(0)) assertEq(reg.ownerOfName(p), a);
        }
    }

    function invariant_03_cards_and_commitments_match_the_model() public view {
        for (uint256 i = 0; i < 4; i++) {
            address a = everyone[i];
            assertEq(reg.cardHashOf(a), h.mCard(a));
            for (uint256 n = 0; n < 8; n++) {
                bytes32 c = keccak256(abi.encode(h.nameAt(n), a, keccak256(abi.encode("secret", a))));
                assertEq(reg.commitTime(c), h.mCommit(c));
            }
        }
    }

    function invariant_04_nonces_count_exactly_the_actions_that_landed() public view {
        for (uint256 i = 0; i < 4; i++) {
            address a = everyone[i];
            assertEq(reg.nonceOf(a), h.mNonceReg(a));
            assertEq(vault.nonceOf(a), h.mNonceVault(a));
            assertEq(book.nonceOf(a), h.mNonceBook(a));
        }
        assertEq(reg.nonceOf(eve) + vault.nonceOf(eve) + book.nonceOf(eve), 0, "the attacker never acted");
        assertEq(reg.nonceOf(address(h)) + vault.nonceOf(address(h)), 0, "the relayer never acted");
    }

    function invariant_05_rooms_match_and_only_the_owner_holds_the_owner_role() public view {
        for (uint256 r = 0; r < 3; r++) {
            bytes32 id = h.roomIds(r);
            (bool exists, address mOwner, uint64 mEpoch, bool mClosed) = h.mRoom(r);
            (address owner, uint64 epoch,,, bool closed) = reg.rooms(id);
            assertEq(owner, exists ? mOwner : address(0));
            assertEq(epoch, exists ? mEpoch : 0);
            assertEq(closed, mClosed);
            for (uint256 i = 0; i < everyone.length; i++) {
                address a = everyone[i];
                uint8 role = reg.roleOf(id, a);
                assertEq(role, h.mRole(r, a));
                assertEq(role == 3, exists && a == owner, "exactly the owner holds the owner role");
            }
        }
    }

    function invariant_06_capsules_match_the_model() public view {
        for (uint256 c = 0; c < 5; c++) {
            (CapsuleVault.Capsule memory cap, address[] memory g) = vault.capsule(h.capIds(c));
            Handler.MCap memory m = h.capModel(c);
            assertEq(uint8(cap.status), uint8(m.status));
            if (m.status == CapsuleVault.Status.None) {
                assertEq(cap.owner, address(0));
                assertEq(g.length, 0);
                continue;
            }
            assertEq(cap.owner, m.owner);
            assertEq(uint8(cap.mode), uint8(m.mode));
            assertEq(cap.threshold, m.threshold);
            assertEq(cap.releaseAt, m.releaseAt);
            assertEq(cap.waitSeconds, m.waitSeconds);
            assertEq(cap.quietSeconds, m.quietSeconds);
            assertEq(cap.createdAt, m.createdAt);
            assertEq(cap.planHash, m.planHash);
            address[] memory mg = h.guardiansModel(c);
            assertEq(g.length, mg.length);
            for (uint256 i = 0; i < g.length; i++) {
                assertEq(g[i], mg[i]);
            }
            assertTrue(cap.threshold >= 1 && cap.threshold <= g.length, "a threshold within the guardians");
            for (uint256 i = 0; i < everyone.length; i++) {
                bool listed;
                for (uint256 j = 0; j < mg.length; j++) {
                    if (mg[j] == everyone[i]) listed = true;
                }
                assertEq(vault.isGuardian(h.capIds(c), everyone[i]), listed, "isGuardian is exactly the list");
            }
            assertFalse(vault.isGuardian(h.capIds(c), cap.owner), "the owner is never a guardian");
            if (cap.status == CapsuleVault.Status.Requested) {
                assertTrue(vault.isGuardian(h.capIds(c), cap.requestedBy), "a pending request is a current guardian's");
            }
        }
    }

    function invariant_07_release_times_match_the_model() public view {
        for (uint256 c = 0; c < 5; c++) {
            bytes32 id = h.capIds(c);
            uint64 at = h.mOpensAt(c);
            assertEq(vault.opensAt(id), at);
            CapsuleVault.Status stored = h.capModel(c).status;
            bool due = at != 0 && vm.getBlockTimestamp() >= at;
            assertEq(uint8(vault.effectiveStatus(id)), due ? uint8(CapsuleVault.Status.Released) : uint8(stored));
        }
    }

    function invariant_08_anchors_are_exactly_the_records_made() public view {
        for (uint256 d = 0; d < 4; d++) {
            bytes32 doc = h.docs(d);
            assertEq(book.anchorCount(doc), h.mAnchorCount(d));
            for (uint256 i = 0; i < 4; i++) {
                (uint64 at,, bytes32 kind) = book.anchorOf(doc, everyone[i]);
                Handler.MAnchor memory m = h.anchorModel(d, everyone[i]);
                assertEq(at, m.at);
                assertEq(kind, m.kind);
            }
        }
    }

    function invariant_09_no_attack_ever_lands() public view {
        assertEq(h.attacksLanded(), 0);
    }

    /// Coverage over the whole campaign, printed with -vv: how many honest calls of each kind the contracts took.
    function afterInvariant() public view {
        console2.log("landed", h.landed(), "refused", h.refused());
        console2.log("attacks", h.attacks(), "releases", h.releases());
        console2.log(
            "register",
            h.landedBy(MizuhikiRegistry.register.selector),
            "claimName",
            h.landedBy(MizuhikiRegistry.claimName.selector)
        );
        console2.log(
            "releaseName",
            h.landedBy(MizuhikiRegistry.releaseName.selector),
            "setPrimary",
            h.landedBy(MizuhikiRegistry.setPrimaryName.selector)
        );
        console2.log(
            "createRoom",
            h.landedBy(MizuhikiRegistry.createRoom.selector),
            "rotateRoom",
            h.landedBy(MizuhikiRegistry.rotateRoom.selector)
        );
        console2.log(
            "setRole",
            h.landedBy(MizuhikiRegistry.setRole.selector),
            "transferRoom",
            h.landedBy(MizuhikiRegistry.transferRoom.selector)
        );
        console2.log(
            "closeRoom",
            h.landedBy(MizuhikiRegistry.closeRoom.selector),
            "create",
            h.landedBy(CapsuleVault.create.selector)
        );
        console2.log(
            "setGuardians",
            h.landedBy(CapsuleVault.setGuardians.selector),
            "request",
            h.landedBy(CapsuleVault.request.selector)
        );
        console2.log(
            "reject",
            h.landedBy(CapsuleVault.reject.selector),
            "releaseNow",
            h.landedBy(CapsuleVault.releaseNow.selector)
        );
        console2.log(
            "cancel", h.landedBy(CapsuleVault.cancel.selector), "finalize", h.landedBy(CapsuleVault.finalize.selector)
        );
        console2.log("anchor", h.landedBy(AnchorBook.anchor.selector));
    }

    function invariant_10_the_contracts_hold_no_funds_and_no_outage_is_ever_faked() public view {
        assertEq(address(reg).balance + address(vault).balance + address(book).balance, 0);
        assertEq(vault.pqcOutageAt(), 0, "no outage is recorded while both precompiles answer");
    }
}
