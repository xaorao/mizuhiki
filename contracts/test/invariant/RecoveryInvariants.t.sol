// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "../Base.sol";
import {RecoveryVault} from "../../src/RecoveryVault.sol";
import {RecoveryHandler} from "./RecoveryHandler.sol";
import {console2} from "forge-std/console2.sol";

/// After every call of a random sequence (see RecoveryHandler) RecoveryVault's whole state equals the model, and the
/// one rule it exists for holds: no attempt is Released unless the contacts' threshold approved it, the 48-hour wait
/// ran out, the owner did not veto, the contacts were still the ones it was made under, and a day had passed since
/// the last time QoreChain's precompiles went silent.
contract RecoveryInvariantsTest is Base {
    RecoveryVault internal v;
    RecoveryHandler internal h;
    address internal eve = makeAddr("eve");
    address internal erin = makeAddr("erin");
    address internal frank = makeAddr("frank");
    address internal grace = makeAddr("grace");
    address internal heidi = makeAddr("heidi");
    address[9] internal everyone;

    function setUp() public override {
        super.setUp();
        _key(eve);
        _key(erin);
        _key(frank);
        _key(grace);
        _key(heidi);
        v = new RecoveryVault();
        h = new RecoveryHandler(v, [alice, bob], [carol, dave, erin, frank, grace, heidi], eve);
        everyone = h.everyone();
        bytes4[] memory s = new bytes4[](10);
        s[0] = RecoveryHandler.warp.selector;
        s[1] = RecoveryHandler.setContacts.selector;
        s[2] = RecoveryHandler.veto.selector;
        s[3] = RecoveryHandler.open.selector;
        s[4] = RecoveryHandler.approve.selector;
        s[5] = RecoveryHandler.finalize.selector;
        s[6] = RecoveryHandler.noteOutage.selector;
        s[7] = RecoveryHandler.attackSigned.selector;
        s[8] = RecoveryHandler.attackReplay.selector;
        s[9] = RecoveryHandler.attackNoteOutage.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
        targetContract(address(h));
    }

    function invariant_01_the_setups_match_the_model() public view {
        for (uint256 i = 0; i < 2; i++) {
            address owner = i == 0 ? alice : bob;
            (uint32 version, uint8 threshold, address[] memory list) = h.setupModel(owner);
            RecoveryVault.Setup memory s = v.setupOf(owner);
            assertEq(s.version, version);
            assertEq(s.threshold, threshold);
            assertEq(s.contacts.length, list.length);
            for (uint256 j = 0; j < list.length; j++) {
                assertEq(s.contacts[j], list[j]);
            }
            if (version != 0) {
                assertTrue(
                    s.threshold >= 1 && s.threshold <= s.contacts.length && s.contacts.length <= 10,
                    "a threshold within the contacts"
                );
                assertFalse(v.isContact(owner, version, owner), "the owner is never her own contact");
                for (uint256 j = 0; j < everyone.length; j++) {
                    bool listed;
                    for (uint256 k = 0; k < list.length; k++) {
                        if (list[k] == everyone[j]) listed = true;
                    }
                    assertEq(v.isContact(owner, version, everyone[j]), listed, "isContact is exactly the list");
                }
            }
        }
    }

    function invariant_02_every_attempt_matches_the_model() public view {
        for (uint256 i = 0; i < h.idCount(); i++) {
            bytes32 id = h.idAt(i);
            RecoveryVault.Attempt memory a = v.attempt(id);
            RecoveryHandler.MAttempt memory m = h.attemptModel(id);
            assertEq(uint8(a.status), uint8(m.status), "status");
            assertEq(a.owner, m.owner);
            assertEq(a.version, m.version);
            assertEq(a.approvals, m.approvals);
            assertEq(a.openedAt, m.openedAt);
            assertEq(a.waitFrom, m.waitFrom);
            assertEq(a.releasedAt, m.releasedAt);
            assertEq(id, v.idOf(a.owner, a.keyHash), "the id is the owner and the key");
            assertTrue(a.keyHash != bytes32(0));
            // the approvals are exactly the contacts who signed
            uint256 count;
            for (uint256 j = 0; j < everyone.length; j++) {
                bool signed_ = v.approved(id, everyone[j]);
                assertEq(signed_, h.mApproved(id, everyone[j]));
                if (signed_) {
                    count++;
                    assertTrue(h.mIsContact(a.owner, a.version, everyone[j]), "an approval by a non-contact");
                }
            }
            assertEq(count, a.approvals, "approvals counts exactly the contacts who approved");
            assertEq(v.releasesAt(id), h.mReleasesAt(id), "releasesAt");
        }
    }

    /// The rule the contract exists for. A Released attempt had its threshold of approvals, its wait, a day since the
    /// last outage, and no veto; a Waiting one has its threshold and a Vetoed one never became anything else.
    function invariant_03_nothing_is_released_without_approvals_the_wait_and_no_veto() public view {
        for (uint256 i = 0; i < h.idCount(); i++) {
            bytes32 id = h.idAt(i);
            RecoveryVault.Attempt memory a = v.attempt(id);
            RecoveryHandler.MAttempt memory m = h.attemptModel(id);
            uint8 needed = h.thresholdAt(a.owner, a.version);
            assertTrue(needed >= 1, "an attempt exists under a version that has a threshold");
            if (a.status == RecoveryVault.Status.Released) {
                assertGe(a.approvals, needed, "released without its approvals");
                assertTrue(a.waitFrom != 0, "released with no wait");
                assertGe(a.releasedAt, a.waitFrom + v.WAIT(), "released before the wait ran out");
                assertTrue(
                    m.outageAtRelease == 0 || a.releasedAt >= m.outageAtRelease + v.OUTAGE_GRACE(),
                    "released within a day of an outage"
                );
                assertFalse(m.everVetoed, "released after a veto");
            }
            if (a.status == RecoveryVault.Status.Waiting) {
                assertGe(a.approvals, needed, "waiting without its approvals");
                assertTrue(a.waitFrom != 0);
            }
            if (a.status == RecoveryVault.Status.Open) {
                assertLt(a.approvals, needed, "enough approvals, and still not waiting");
                assertEq(a.waitFrom, 0);
            }
            if (a.status != RecoveryVault.Status.Released) assertEq(a.releasedAt, 0);
            if (m.everVetoed) assertEq(uint8(a.status), uint8(RecoveryVault.Status.Vetoed), "a veto was undone");
            assertTrue(a.approvals <= 10);
        }
    }

    function invariant_04_nonces_count_exactly_the_signed_actions_that_landed() public view {
        for (uint256 i = 0; i < everyone.length - 1; i++) {
            assertEq(v.nonceOf(everyone[i]), h.nonceModel(everyone[i]));
        }
        assertEq(v.nonceOf(eve), 0, "the attacker never acted");
        assertEq(v.nonceOf(address(h)), 0, "the relay never acted");
    }

    function invariant_05_no_attack_ever_lands() public view {
        assertEq(h.attacksLanded(), 0);
    }

    function invariant_06_the_outage_time_is_exactly_the_last_one_the_model_saw_and_no_funds_are_held() public view {
        assertEq(v.pqcOutageAt(), h.mOutageAt(), "an outage was recorded that the model did not see (or the reverse)");
        assertEq(address(v).balance, 0);
    }

    /// Coverage over the whole campaign, printed with -vv: how many honest calls of each kind the vault took.
    function afterInvariant() public view {
        console2.log("landed", h.landed(), "refused", h.refused());
        console2.log("attacks", h.attacks(), "attempts", h.idCount());
        console2.log("releases", h.releases(), "outages", h.outages());
        console2.log(
            "setContacts",
            h.landedBy(RecoveryVault.setContacts.selector),
            "open",
            h.landedBy(RecoveryVault.open.selector)
        );
        console2.log(
            "approve", h.landedBy(RecoveryVault.approve.selector), "veto", h.landedBy(RecoveryVault.veto.selector)
        );
        console2.log("finalize", h.landedBy(RecoveryVault.finalize.selector));
    }
}
