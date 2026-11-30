// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {MizuhikiRegistry} from "../src/MizuhikiRegistry.sol";
import {CapsuleVault} from "../src/CapsuleVault.sol";
import {AnchorBook} from "../src/AnchorBook.sol";

/// Fuzz tests: every external function of the three contracts, each against a rule stated independently of the code.
contract FuzzTest is Base {
    MizuhikiRegistry internal reg;
    CapsuleVault internal v;
    AnchorBook internal book;
    bytes32 internal constant SECRET = keccak256("s");
    bytes32 internal ROOM;
    bytes32 internal CAP;

    function setUp() public override {
        super.setUp();
        ROOM = _roomId(alice, "room");
        reg = new MizuhikiRegistry();
        v = new CapsuleVault();
        book = new AnchorBook();
        CAP = _capsuleId(alice, "cap");
    }

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    /// A valid name built from fuzz bytes: 3..30 characters, ends alphanumeric, punctuation only inside.
    function _validName(bytes32 seed, uint256 len) internal pure returns (string memory) {
        len = 3 + (len % 28);
        bytes memory alnum = "abcdefghijklmnopqrstuvwxyz0123456789";
        bytes memory all = "abcdefghijklmnopqrstuvwxyz0123456789._-";
        bytes memory b = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            uint8 r = uint8(uint256(keccak256(abi.encode(seed, i))) % 256);
            b[i] = (i == 0 || i == len - 1) ? alnum[r % alnum.length] : all[r % all.length];
        }
        return string(b);
    }

    function _aRegister(string memory name, bytes32 card) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("register"), keccak256(bytes(name)), card));
    }

    function _register(address owner, string memory name) internal {
        reg.commit(keccak256(abi.encode(name, owner, SECRET)));
        vm.warp(_now() + reg.MIN_COMMIT_AGE());
        uint64 d = _deadline();
        reg.register(owner, name, "card", SECRET, d, _sig(reg, owner, d, _aRegister(name, "card")));
    }

    // =======================================================================================
    // PqAuth: digests, deadlines, signatures
    // =======================================================================================

    /// The digest changes when any one of its inputs changes, so a signature covers all of them.
    function testFuzz_digest_covers_every_input(address signer, uint64 deadline, bytes32 action, uint8 which, uint256 x)
        public
    {
        bytes32 base = reg.actionDigest(signer, deadline, action);
        assertEq(
            base, keccak256(abi.encode(reg.DOMAIN(), block.chainid, address(reg), signer, uint256(0), deadline, action))
        );
        which = uint8(bound(which, 0, 5));
        bytes32 changed;
        if (which == 0) {
            address other = address(uint160(signer) ^ uint160(bound(x, 1, type(uint160).max)));
            changed = reg.actionDigest(other, deadline, action);
        } else if (which == 1) {
            changed = reg.actionDigest(signer, deadline ^ uint64(bound(x, 1, type(uint64).max)), action);
        } else if (which == 2) {
            changed = reg.actionDigest(signer, deadline, action ^ bytes32(bound(x, 1, type(uint256).max)));
        } else if (which == 3) {
            vm.chainId(bound(x, 1, type(uint64).max) == block.chainid ? 9801 : bound(x, 1, type(uint64).max));
            changed = reg.actionDigest(signer, deadline, action);
        } else if (which == 4) {
            changed = v.actionDigest(signer, deadline, action); // another contract
        } else {
            vm.store(address(reg), keccak256(abi.encode(signer, uint256(0))), bytes32(bound(x, 1, type(uint256).max)));
            changed = reg.actionDigest(signer, deadline, action); // another nonce
        }
        assertTrue(changed != base);
    }

    /// A signed action is accepted exactly from now until its deadline, and only for deadlines up to an hour ahead.
    function testFuzz_deadline_window(uint64 deadline, uint64 later) public {
        deadline = uint64(bound(deadline, _now() - 1 days, _now() + 2 hours));
        later = uint64(bound(later, 0, 2 hours));
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), bytes32("c")));
        bytes memory s = _sig(reg, alice, deadline, a);
        vm.warp(_now() + later);
        uint64 t = _now();
        if (t > deadline) {
            vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, deadline));
        } else if (deadline > t + reg.MAX_VALIDITY()) {
            vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, deadline, t + reg.MAX_VALIDITY()));
        }
        reg.setCard(alice, "c", deadline, s);
        bool ok = t <= deadline && deadline <= t + reg.MAX_VALIDITY();
        assertEq(reg.nonceOf(alice), ok ? 1 : 0);
        assertEq(reg.cardHashOf(alice), ok ? bytes32("c") : bytes32(0));
    }

    /// Only a signature of exactly 4,627 bytes reaches the precompile; anything else is refused.
    function testFuzz_signature_of_any_other_length_is_refused(uint256 len) public {
        len = bound(len, 0, 9000);
        vm.assume(len != 4627);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("setCard"), bytes32("c"))));
        bytes memory t = new bytes(len);
        for (uint256 i = 0; i < len && i < s.length; i++) {
            t[i] = s[i];
        }
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        reg.setCard(alice, "c", d, t);
    }

    /// Changing any one byte of a good signature makes it fail.
    function testFuzz_any_changed_byte_is_refused(uint256 index, uint8 flip) public {
        index = bound(index, 0, 4626);
        flip = uint8(bound(flip, 1, 255));
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, keccak256(abi.encode(keccak256("setCard"), bytes32("c"))));
        s[index] = s[index] ^ bytes1(flip);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        reg.setCard(alice, "c", d, s);
    }

    /// Nobody but the account's own key acts for it, whoever sends the transaction.
    function testFuzz_no_other_key_acts_for_an_account(uint256 who, address sender, bytes32 card) public {
        address[3] memory others = [bob, carol, dave];
        address attacker = others[bound(who, 0, 2)];
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), card));
        bytes memory forged = _forged(reg, alice, d, a, attacker);
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        reg.setCard(alice, card, d, forged);
    }

    /// A signature is good for its account's current nonce only: once used, never again.
    function testFuzz_replay_never_lands(bytes32 card, uint8 extra) public {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setCard"), card));
        bytes memory s = _sig(reg, alice, d, a);
        reg.setCard(alice, card, d, s);
        for (uint256 i = 0; i < bound(extra, 1, 4); i++) {
            vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
            reg.setCard(alice, card, d, s);
        }
        assertEq(reg.nonceOf(alice), 1);
    }

    // =======================================================================================
    // Registry
    // =======================================================================================

    /// isValidName against the rule written as character classes: a-z, 0-9 at both ends; a-z, 0-9, ".", "_", "-"
    /// inside; 3 to 30 bytes.
    function testFuzz_name_rule(bytes memory raw) public view {
        bool expect = raw.length >= 3 && raw.length <= 30;
        for (uint256 i = 0; expect && i < raw.length; i++) {
            uint8 c = uint8(raw[i]);
            bool edge = i == 0 || i == raw.length - 1;
            bool alnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
            bool inner = alnum || c == 46 || c == 95 || c == 45;
            expect = edge ? alnum : inner;
        }
        assertEq(reg.isValidName(string(raw)), expect);
    }

    function testFuzz_register_any_valid_name(bytes32 seed, uint256 len, bytes32 card) public {
        string memory name = _validName(seed, len);
        assertTrue(reg.isValidName(name));
        reg.commit(keccak256(abi.encode(name, alice, SECRET)));
        vm.warp(_now() + reg.MIN_COMMIT_AGE());
        uint64 d = _deadline();
        reg.register(alice, name, card, SECRET, d, _sig(reg, alice, d, _aRegister(name, card)));
        (address o, bytes32 c) = reg.resolve(name);
        assertEq(o, alice);
        assertEq(c, card);
        assertEq(reg.primaryName(alice), keccak256(bytes(name)));
    }

    /// A reveal lands exactly when its commitment is between MIN_COMMIT_AGE (90 seconds) and a day old.
    function testFuzz_commitment_age(uint64 age) public {
        age = uint64(bound(age, 0, 2 days));
        reg.commit(keccak256(abi.encode("aria", alice, SECRET)));
        uint64 at = _now();
        vm.warp(at + age);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, alice, d, _aRegister("aria", "card"));
        if (age < reg.MIN_COMMIT_AGE()) {
            vm.expectRevert(
                abi.encodeWithSelector(MizuhikiRegistry.CommitmentTooNew.selector, at + reg.MIN_COMMIT_AGE())
            );
        } else if (age > reg.MAX_COMMIT_AGE()) {
            vm.expectRevert(MizuhikiRegistry.NoCommitment.selector);
        }
        reg.register(alice, "aria", "card", SECRET, d, s);
        (address o,) = reg.resolve("aria");
        bool ok = age >= reg.MIN_COMMIT_AGE() && age <= reg.MAX_COMMIT_AGE();
        assertEq(o, ok ? alice : address(0));
    }

    /// Re-submitting a live commitment never moves its time; an expired one starts again.
    function testFuzz_commit_keeps_a_live_commitment(bytes32 c, uint64 gap) public {
        gap = uint64(bound(gap, 0, 3 days));
        reg.commit(c);
        uint64 first = _now();
        vm.warp(first + gap);
        reg.commit(c);
        assertEq(reg.commitTime(c), gap <= reg.MAX_COMMIT_AGE() ? first : first + gap);
    }

    function testFuzz_claimName_primary_rules(bool first, bool makePrimary, bytes32 seed) public {
        if (first) _register(alice, "aria");
        string memory name = string.concat("n", _validName(seed, 5));
        reg.commit(keccak256(abi.encode(name, alice, SECRET)));
        vm.warp(_now() + reg.MIN_COMMIT_AGE());
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("claimName"), keccak256(bytes(name)), makePrimary));
        reg.claimName(alice, name, makePrimary, SECRET, d, _sig(reg, alice, d, a));
        bytes32 expectPrimary = (makePrimary || !first) ? keccak256(bytes(name)) : keccak256("aria");
        assertEq(reg.primaryName(alice), expectPrimary);
    }

    /// releaseName and setPrimaryName: only the name's owner, and only a name they hold.
    function testFuzz_only_the_owner_releases_or_makes_primary(uint256 who, bool release) public {
        _register(alice, "aria");
        address[4] memory all = [alice, bob, carol, dave];
        address actor = all[bound(who, 0, 3)];
        uint64 d = _deadline();
        bytes32 a = keccak256(
            abi.encode(keccak256(release ? bytes("releaseName") : bytes("setPrimaryName")), keccak256("aria"))
        );
        bytes memory s = _sig(reg, actor, d, a);
        if (actor != alice) {
            vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotNameOwner.selector, keccak256("aria")));
        }
        if (release) reg.releaseName(actor, "aria", d, s);
        else reg.setPrimaryName(actor, "aria", d, s);
        (address o,) = reg.resolve("aria");
        assertEq(o, release && actor == alice ? address(0) : alice);
    }

    function testFuzz_setCard_and_publish(bytes32 card, bytes32 kind, bytes32 id, bytes32 h, bool active) public {
        uint64 d = _deadline();
        reg.setCard(alice, card, d, _sig(reg, alice, d, keccak256(abi.encode(keccak256("setCard"), card))));
        assertEq(reg.cardHashOf(alice), card);
        bytes32 p = keccak256(abi.encode(keccak256("publish"), kind, id, h, active));
        bytes memory s = _sig(reg, alice, d, p);
        vm.expectEmit(true, true, true, true);
        emit MizuhikiRegistry.Published(alice, kind, id, h, active);
        reg.publish(alice, kind, id, h, active, d, s);
        assertEq(reg.nonceOf(alice), 2);
    }

    function _room() internal {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m"), bytes32("d")));
        reg.createRoom(alice, ROOM, "m", "d", d, _sig(reg, alice, d, a));
    }

    function _setRole(address actor, address member, uint8 role) internal {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setRole"), ROOM, member, role));
        reg.setRole(actor, ROOM, member, role, d, _sig(reg, actor, d, a));
    }

    /// A rotation lands only at exactly the next epoch.
    function testFuzz_rotation_only_to_the_next_epoch(uint64 epoch) public {
        _room();
        uint64 d = _deadline();
        bytes32 a =
            keccak256(abi.encode(keccak256("rotateRoom"), ROOM, epoch, bytes32("m2"), bytes32("d2"), bytes32("r")));
        bytes memory s = _sig(reg, alice, d, a);
        if (epoch != 2) {
            vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.StaleEpoch.selector, uint64(2), epoch));
        }
        reg.rotateRoom(alice, ROOM, epoch, "m2", "d2", "r", d, s);
        (, uint64 e,,,) = reg.rooms(ROOM);
        assertEq(e, epoch == 2 ? 2 : 1);
    }

    /// setRole, from every kind of actor to every kind of member and every role number.
    function testFuzz_role_rules(uint256 actorKind, uint256 memberKind, uint8 role) public {
        _room();
        _setRole(alice, bob, 2); // bob: admin
        _setRole(alice, carol, 1); // carol: member
        address[4] memory people = [alice, bob, carol, dave]; // owner, admin, member, outsider
        address actor = people[bound(actorKind, 0, 3)];
        address member = people[bound(memberKind, 0, 3)];
        uint8 before = reg.roleOf(ROOM, member);
        uint64 d = _deadline();
        bytes memory s = _sig(reg, actor, d, keccak256(abi.encode(keccak256("setRole"), ROOM, member, role)));
        bool adminish = actor == alice || actor == bob;
        bool touchesAdmin = role == 2 || before == 2;
        bytes memory err;
        if (!adminish) {
            err = abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, actor);
        } else if (role > 2 || member == alice) {
            err = abi.encodeWithSelector(MizuhikiRegistry.BadRole.selector);
        } else if (touchesAdmin && actor != alice) {
            err = abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, actor);
        }
        if (err.length > 0) vm.expectRevert(err);
        reg.setRole(actor, ROOM, member, role, d, s);
        assertEq(reg.roleOf(ROOM, member), err.length > 0 ? before : role);
        assertEq(reg.roleOf(ROOM, alice), 3, "the owner keeps the owner role");
    }

    function testFuzz_transfer_rules(uint256 actorKind, address newOwner, bool hasKey) public {
        _room();
        _setRole(alice, bob, 2);
        // A key for the new owner, unless the run says not (or the address is one a key cannot be given to).
        bool keyed = keyOf[newOwner].length > 0;
        if (hasKey && !keyed && newOwner != address(0) && newOwner.code.length == 0) {
            _key(newOwner);
            keyed = true;
        }
        address[3] memory people = [alice, bob, dave];
        address actor = people[bound(actorKind, 0, 2)];
        uint64 d = _deadline();
        bytes memory s = _sig(reg, actor, d, keccak256(abi.encode(keccak256("transferRoom"), ROOM, newOwner)));
        bool shapeOk = newOwner != address(0) && newOwner != alice;
        bool ok = actor == alice && shapeOk && keyed;
        if (actor != alice) {
            vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, actor));
        } else if (!shapeOk) {
            vm.expectRevert(MizuhikiRegistry.BadRole.selector);
        } else if (!keyed) {
            vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, newOwner));
        }
        reg.transferRoom(actor, ROOM, newOwner, d, s);
        (address owner,,,,) = reg.rooms(ROOM);
        assertEq(owner, ok ? newOwner : alice);
        if (ok) {
            assertEq(reg.roleOf(ROOM, newOwner), 3);
            assertEq(reg.roleOf(ROOM, alice), 2);
        }
    }

    function testFuzz_only_the_owner_closes(uint256 actorKind) public {
        _room();
        _setRole(alice, bob, 2);
        address[3] memory people = [alice, bob, dave];
        address actor = people[bound(actorKind, 0, 2)];
        uint64 d = _deadline();
        bytes memory s = _sig(reg, actor, d, keccak256(abi.encode(keccak256("closeRoom"), ROOM)));
        if (actor != alice) {
            vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.NotRoomAdmin.selector, ROOM, actor));
        }
        reg.closeRoom(actor, ROOM, d, s);
        (,,,, bool closed) = reg.rooms(ROOM);
        assertEq(closed, actor == alice);
    }

    /// Any room id that starts with the creator's address; any other id is refused, whoever signs.
    function testFuzz_createRoom_any_id(uint96 rest, address prefix, bytes32 m, bytes32 dist) public {
        bytes32 other = bytes32(uint256(uint160(prefix)) << 96 | uint256(rest));
        uint64 d = _deadline();
        if (prefix != bob) {
            bytes memory s0 = _sig(reg, bob, d, keccak256(abi.encode(keccak256("createRoom"), other, m, dist)));
            vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.BadId.selector, other));
            reg.createRoom(bob, other, m, dist, d, s0);
        }
        bytes32 id = bytes32(uint256(uint160(bob)) << 96 | uint256(rest));
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), id, m, dist));
        reg.createRoom(bob, id, m, dist, d, _sig(reg, bob, d, a));
        (address owner, uint64 e, bytes32 mm, bytes32 dd, bool closed) = reg.rooms(id);
        assertEq(owner, bob);
        assertEq(e, 1);
        assertEq(mm, m);
        assertEq(dd, dist);
        assertFalse(closed);
        bytes memory s2 = _sig(reg, bob, d, a);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.RoomExists.selector, id));
        reg.createRoom(bob, id, m, dist, d, s2);
        bytes memory s3 = _sig(reg, carol, d, a);
        vm.expectRevert(abi.encodeWithSelector(MizuhikiRegistry.BadId.selector, id));
        reg.createRoom(carol, id, m, dist, d, s3);
    }

    // =======================================================================================
    // CapsuleVault
    // =======================================================================================

    function _people(uint256 n) internal pure returns (address[] memory g) {
        g = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            g[i] = address(uint160(0xBEEF00 + i));
        }
    }

    function _aCreate(
        bytes32 id,
        CapsuleVault.Mode mode,
        address[] memory g,
        uint8 t,
        uint64 at,
        uint64 w,
        uint64 q,
        uint64 access
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("create"), id, mode, g, t, at, w, q, access, bytes32("plan")));
    }

    /// create's plan check against the plan rules: 1..16 distinct guardians, none the owner or nobody, a threshold
    /// within them, an access window, and the mode's own time within its bounds.
    function testFuzz_create_plan_rules(
        uint8 modeRaw,
        uint8 n,
        uint8 t,
        uint64 releaseIn,
        uint64 wait,
        uint64 quiet,
        uint64 access,
        bool dupe,
        bool withOwner,
        uint8 stray
    ) public {
        CapsuleVault.Mode mode = CapsuleVault.Mode(bound(modeRaw, 0, 2));
        n = uint8(bound(n, 0, 18));
        address[] memory g = _people(n);
        if (dupe && n >= 2) g[1] = g[0];
        if (withOwner && n >= 1) g[n - 1] = alice;
        uint64 at = uint64(bound(releaseIn, 0, 10 * 365 days));
        at = at == 0 ? 0 : _now() - 1 + at; // 0, the past second, or a future time
        // Three runs in four keep the other modes' times at zero, as the app does; the fourth carries what it drew.
        if (stray % 4 != 0) {
            if (mode != CapsuleVault.Mode.AtTime) at = 0;
            if (mode != CapsuleVault.Mode.AfterWait) wait = 0;
            if (mode != CapsuleVault.Mode.IfQuiet) quiet = 0;
        }
        bool guardiansOk = n >= 1 && n <= 16 && t >= 1 && t <= n && !(dupe && n >= 2) && !(withOwner && n >= 1);
        bool timeOk = mode == CapsuleVault.Mode.AtTime
            ? at > _now()
            : mode == CapsuleVault.Mode.AfterWait
                ? wait >= 1 hours && wait <= 365 days
                : quiet >= 1 days && quiet <= 5 * 365 days;
        bool strayOk = (mode == CapsuleVault.Mode.AtTime || at == 0)
            && (mode == CapsuleVault.Mode.AfterWait || wait == 0) && (mode == CapsuleVault.Mode.IfQuiet || quiet == 0);
        bool ok = guardiansOk && timeOk && strayOk && access > 0;
        uint64 d = _deadline();
        bytes memory s = _sig(v, alice, d, _aCreate(CAP, mode, g, t, at, wait, quiet, access));
        if (!ok) vm.expectRevert(CapsuleVault.BadPlan.selector);
        v.create(alice, CAP, mode, g, t, at, wait, quiet, access, "plan", d, s);
        (CapsuleVault.Capsule memory c,) = v.capsule(CAP);
        assertEq(uint8(c.status), ok ? uint8(CapsuleVault.Status.Armed) : uint8(CapsuleVault.Status.None));
        if (ok) {
            for (uint256 i = 0; i < n; i++) {
                assertTrue(v.isGuardian(CAP, g[i]));
            }
        }
    }

    /// Only the account whose address a capsule id starts with can create it, whoever else signs.
    function testFuzz_only_the_id_owner_creates(address prefix, uint96 rest, uint256 who) public {
        address[4] memory people = [alice, bob, carol, dave];
        address owner = people[bound(who, 0, 3)];
        bytes32 id = bytes32(uint256(uint160(prefix)) << 96 | uint256(rest));
        address[] memory g = new address[](1);
        g[0] = owner == dave ? carol : dave;
        uint64 d = _deadline();
        bytes memory s = _sig(v, owner, d, _aCreate(id, CapsuleVault.Mode.AfterWait, g, 1, 0, 1 days, 0, 30 days));
        if (prefix != owner) vm.expectRevert(abi.encodeWithSelector(CapsuleVault.BadId.selector, id));
        v.create(owner, id, CapsuleVault.Mode.AfterWait, g, 1, 0, 1 days, 0, 30 days, "plan", d, s);
        (CapsuleVault.Capsule memory c,) = v.capsule(id);
        assertEq(c.owner, prefix == owner ? owner : address(0));
    }

    function _guardians3() internal view returns (address[] memory g) {
        g = new address[](3);
        (g[0], g[1], g[2]) = (bob, carol, dave);
    }

    function _create(CapsuleVault.Mode mode, uint64 at, uint64 wait, uint64 quiet) internal {
        address[] memory g = _guardians3();
        uint64 d = _deadline();
        v.create(
            alice,
            CAP,
            mode,
            g,
            2,
            at,
            wait,
            quiet,
            30 days,
            "plan",
            d,
            _sig(v, alice, d, _aCreate(CAP, mode, g, 2, at, wait, quiet, 30 days))
        );
    }

    /// An at-time capsule can be finalised from exactly its time, by anyone.
    function testFuzz_at_time(uint64 releaseIn, uint64 later, address anyone) public {
        releaseIn = uint64(bound(releaseIn, 1, 20 * 365 days));
        later = uint64(bound(later, 0, 21 * 365 days));
        uint64 at = _now() + releaseIn;
        _create(CapsuleVault.Mode.AtTime, at, 0, 0);
        vm.warp(_now() + later);
        bool open = _now() >= at;
        assertEq(
            uint8(v.effectiveStatus(CAP)), open ? uint8(CapsuleVault.Status.Released) : uint8(CapsuleVault.Status.Armed)
        );
        if (!open) vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, at));
        vm.prank(anyone);
        v.finalize(CAP);
    }

    /// A requested capsule opens exactly `wait` after the request, unless the owner rejects or cancels first.
    function testFuzz_after_wait(uint64 wait, uint64 later, uint8 ownerMove) public {
        wait = uint64(bound(wait, 1 hours, 365 days));
        later = uint64(bound(later, 0, 400 days));
        ownerMove = uint8(bound(ownerMove, 0, 3)); // nothing, reject, cancel, release now
        _create(CapsuleVault.Mode.AfterWait, 0, wait, 0);
        uint64 d = _deadline();
        v.request(carol, CAP, d, _sig(v, carol, d, keccak256(abi.encode(keccak256("request"), CAP))));
        uint64 requested = _now();
        if (ownerMove == 1) {
            v.reject(alice, CAP, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("reject"), CAP))));
        } else if (ownerMove == 2) {
            v.cancel(alice, CAP, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("cancel"), CAP))));
        } else if (ownerMove == 3) {
            v.releaseNow(alice, CAP, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("releaseNow"), CAP))));
            assertEq(uint8(v.effectiveStatus(CAP)), uint8(CapsuleVault.Status.Released));
            return;
        }
        vm.warp(_now() + later);
        bool open = ownerMove == 0 && _now() >= requested + wait;
        if (!open) vm.expectRevert();
        v.finalize(CAP);
        (CapsuleVault.Capsule memory c,) = v.capsule(CAP);
        CapsuleVault.Status expect = open
            ? CapsuleVault.Status.Released
            : ownerMove == 2
                ? CapsuleVault.Status.Cancelled
                : ownerMove == 1 ? CapsuleVault.Status.Armed : CapsuleVault.Status.Requested;
        assertEq(uint8(c.status), uint8(expect));
    }

    /// An if-quiet capsule opens `quiet` after the later of its creation and the owner's last check-in.
    function testFuzz_if_quiet(uint64 quiet, uint64 checkInAfter, uint64 later, bool checks) public {
        quiet = uint64(bound(quiet, 1 days, 5 * 365 days));
        checkInAfter = uint64(bound(checkInAfter, 0, 6 * 365 days));
        later = uint64(bound(later, 0, 6 * 365 days));
        uint64 created = _now();
        _create(CapsuleVault.Mode.IfQuiet, 0, 0, quiet);
        uint64 last = created;
        if (checks) {
            vm.warp(_now() + checkInAfter);
            uint64 d = _deadline();
            if (_now() >= created + quiet) {
                // the time already ran out: someone finalises first, so the late check-in can no longer stop it
                v.finalize(CAP);
                v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
                (CapsuleVault.Capsule memory done,) = v.capsule(CAP);
                assertEq(uint8(done.status), uint8(CapsuleVault.Status.Released));
                return;
            }
            v.checkIn(alice, d, _sig(v, alice, d, keccak256(abi.encode(keccak256("checkIn")))));
            last = _now();
        }
        assertEq(v.opensAt(CAP), last + quiet);
        vm.warp(_now() + later);
        bool open = _now() >= last + quiet;
        if (!open) vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotYet.selector, last + quiet));
        v.finalize(CAP);
    }

    /// Only a guardian of this capsule asks for its release, and only while it waits for one.
    function testFuzz_only_guardians_request(address who) public {
        vm.assume(who != bob && who != carol && who != dave);
        _create(CapsuleVault.Mode.AfterWait, 0, 1 days, 0);
        _key(who);
        uint64 d = _deadline();
        bytes memory s = _sig(v, who, d, keccak256(abi.encode(keccak256("request"), CAP)));
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotGuardian.selector, CAP, who));
        v.request(who, CAP, d, s);
    }

    /// The owner's actions (cancel, reject, release now, replace guardians) by anyone else are refused.
    function testFuzz_owner_actions_by_others_are_refused(uint256 whoKind, uint8 which) public {
        _create(CapsuleVault.Mode.AfterWait, 0, 1 days, 0);
        uint64 d = _deadline();
        v.request(bob, CAP, d, _sig(v, bob, d, keccak256(abi.encode(keccak256("request"), CAP))));
        address[3] memory others = [bob, carol, dave];
        address actor = others[bound(whoKind, 0, 2)];
        which = uint8(bound(which, 0, 3));
        address[] memory g = _people(1);
        bytes32 a = which == 0
            ? keccak256(abi.encode(keccak256("cancel"), CAP))
            : which == 1
                ? keccak256(abi.encode(keccak256("reject"), CAP))
                : which == 2
                    ? keccak256(abi.encode(keccak256("releaseNow"), CAP))
                    : keccak256(abi.encode(keccak256("setGuardians"), CAP, g, uint8(1), bytes32("p")));
        bytes memory s = _sig(v, actor, d, a); // made before expectRevert, which applies to the next call
        vm.expectRevert(abi.encodeWithSelector(CapsuleVault.NotOwner.selector, CAP));
        if (which == 0) v.cancel(actor, CAP, d, s);
        else if (which == 1) v.reject(actor, CAP, d, s);
        else if (which == 2) v.releaseNow(actor, CAP, d, s);
        else v.setGuardians(actor, CAP, g, 1, "p", d, s);
        (CapsuleVault.Capsule memory c,) = v.capsule(CAP);
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Requested));
    }

    /// Guardians replaced: old ones lose the role at once, the new list is exactly what was signed.
    function testFuzz_setGuardians(uint8 n, uint8 t) public {
        _create(CapsuleVault.Mode.AfterWait, 0, 1 days, 0);
        n = uint8(bound(n, 1, 16));
        t = uint8(bound(t, 1, n));
        address[] memory g = _people(n);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("setGuardians"), CAP, g, t, bytes32("plan2")));
        v.setGuardians(alice, CAP, g, t, "plan2", d, _sig(v, alice, d, a));
        (CapsuleVault.Capsule memory c, address[] memory now_) = v.capsule(CAP);
        assertEq(now_.length, n);
        assertEq(c.threshold, t);
        assertEq(c.planHash, bytes32("plan2"));
        assertFalse(v.isGuardian(CAP, bob));
        assertFalse(v.isGuardian(CAP, carol));
        for (uint256 i = 0; i < n; i++) {
            assertTrue(v.isGuardian(CAP, g[i]));
        }
    }

    function testFuzz_only_the_owner_checks_in(uint256 whoKind) public {
        address[3] memory others = [bob, carol, dave];
        address attacker = others[bound(whoKind, 0, 2)];
        uint64 d = _deadline();
        bytes memory forged = _forged(v, alice, d, keccak256(abi.encode(keccak256("checkIn"))), attacker);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, alice));
        v.checkIn(alice, d, forged);
        assertEq(v.lastCheckIn(alice), 0);
    }

    // =======================================================================================
    // AnchorBook
    // =======================================================================================

    function testFuzz_anchor_records_exactly_what_was_signed(bytes32 h, bytes32 kind, uint64 later) public {
        later = uint64(bound(later, 0, 10 * 365 days));
        vm.warp(_now() + later);
        uint64 d = _deadline();
        book.anchor(alice, h, kind, d, _sig(book, alice, d, keccak256(abi.encode(keccak256("anchor"), h, kind))));
        (uint64 at, uint64 bn, bytes32 k) = book.anchorOf(h, alice);
        assertEq(at, _now());
        assertEq(bn, uint64(vm.getBlockNumber()));
        assertEq(k, kind);
        assertEq(book.anchorCount(h), 1);
    }

    /// anchorsOf pages: from `offset`, at most `limit`, never past the end, in the order made.
    function testFuzz_paging(uint8 count, uint256 offset, uint256 limit) public {
        count = uint8(bound(count, 0, 12));
        offset = bound(offset, 0, 20);
        limit = bound(limit, 0, 20);
        bytes32 h = keccak256("doc");
        for (uint256 i = 0; i < count; i++) {
            address who = address(uint160(0xA000 + i));
            _key(who);
            uint64 d = _deadline();
            book.anchor(who, h, "k", d, _sig(book, who, d, keccak256(abi.encode(keccak256("anchor"), h, bytes32("k")))));
        }
        (address[] memory by, uint64[] memory at, uint64[] memory bn, bytes32[] memory kind) =
            book.anchorsOf(h, offset, limit);
        uint256 expect = offset >= count ? 0 : (count - offset < limit ? count - offset : limit);
        assertEq(by.length, expect);
        assertEq(at.length, expect);
        assertEq(bn.length, expect);
        assertEq(kind.length, expect);
        for (uint256 i = 0; i < expect; i++) {
            assertEq(by[i], address(uint160(0xA000 + offset + i)));
        }
    }
}
