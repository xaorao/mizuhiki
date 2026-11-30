// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {PqAuth} from "../../src/PqAuth.sol";
import {MizuhikiRegistry} from "../../src/MizuhikiRegistry.sol";
import {CapsuleVault} from "../../src/CapsuleVault.sol";
import {AnchorBook} from "../../src/AnchorBook.sol";
import {KeyStatusStandIn, PqFixture, VerifyStandIn} from "../PqStandIn.sol";

/// Drives the three contracts with random sequences of every action, from four honest accounts and an attacker, and
/// keeps its own model of what the state must be. Before every call the model says whether the contract must accept
/// it; a disagreement either way stops the run (fail_on_revert). The invariants then compare the whole state with the
/// model. Attacks (forged, replayed, expired, over-long, cross-contract, sent from the victim's own EVM address) must
/// all be refused and change nothing.
contract Handler is CommonBase, StdCheats, StdUtils {
    MizuhikiRegistry public reg;
    CapsuleVault public vault;
    AnchorBook public book;

    uint64 internal constant VALID = 10 minutes;
    address[4] public actors;
    address public eve; // the attacker: a registered key of her own, never any victim's
    address[2] public extras; // guardians with no key, who never act
    mapping(address => bytes32) internal seedOf;

    // ---- the model -----------------------------------------------------------------------------
    string[8] internal names = ["aria", "mila", "leaf.kettle", "rohan.law", "a-b", "x_y", "zz9", "kapoor.family"];
    /// Room ids start with their creator's address (MizuhikiRegistry BadId): slot r belongs to actors[r % 4].
    bytes32[3] public roomIds;
    /// Capsule ids start with their owner's address (CapsuleVault BadId): slot c belongs to actors[c % 4].
    bytes32[5] public capIds;
    bytes32[4] public docs = [keccak256("doc-a"), keccak256("doc-b"), keccak256("doc-c"), keccak256("doc-d")];

    mapping(bytes32 => uint64) public mCommit; // commitment => time
    mapping(uint256 => address) public mNameOwner; // name index => owner
    mapping(address => bytes32) public mPrimary;
    mapping(address => bytes32) public mCard;
    mapping(address => uint256) public mNonceReg;
    mapping(address => uint256) public mNonceVault;
    mapping(address => uint256) public mNonceBook;

    struct MRoom {
        bool exists;
        address owner;
        uint64 epoch;
        bool closed;
    }

    mapping(uint256 => MRoom) public mRoom;
    mapping(uint256 => mapping(address => uint8)) public mRole;

    struct MCap {
        CapsuleVault.Status status;
        CapsuleVault.Mode mode;
        address owner;
        uint8 threshold;
        uint64 releaseAt;
        uint64 waitSeconds;
        uint64 quietSeconds;
        uint64 createdAt;
        uint64 requestedAt;
        bytes32 planHash;
    }

    mapping(uint256 => MCap) internal mCap;
    mapping(uint256 => address[]) internal mGuardians;
    mapping(address => uint64) public mLastCheckIn;
    mapping(uint256 => address) internal mRequestedBy;

    struct MAnchor {
        uint64 at;
        bytes32 kind;
    }

    mapping(uint256 => mapping(address => MAnchor)) internal mAnchor;
    mapping(uint256 => uint256) public mAnchorCount;

    // ---- what happened ---------------------------------------------------------------------------
    uint256 public landed; // honest calls the contract took
    uint256 public refused; // honest calls the contract refused, as the model said it would
    uint256 public attacks; // attack attempts
    uint256 public attacksLanded; // must stay 0
    uint256 public releases; // capsules released
    mapping(bytes4 => uint256) public landedBy; // landed honest calls, by contract function
    address internal lastTarget;
    bytes internal lastCall; // the last signed call that landed, for the replay attack

    constructor(MizuhikiRegistry r, CapsuleVault v, AnchorBook b, address[4] memory a, address e) {
        (reg, vault, book, actors, eve) = (r, v, b, a, e);
        extras = [address(0xE1), address(0xE2)];
        for (uint256 i = 0; i < 4; i++) {
            seedOf[a[i]] = keccak256(abi.encode("mzk:test:seed", a[i]));
        }
        seedOf[e] = keccak256(abi.encode("mzk:test:seed", e));
        for (uint256 k = 0; k < 3; k++) {
            roomIds[k] =
                bytes32(uint256(uint160(a[k % 4])) << 96 | uint256(uint96(uint256(keccak256(abi.encode("room", k))))));
        }
        for (uint256 c = 0; c < 5; c++) {
            capIds[c] =
                bytes32(uint256(uint160(a[c % 4])) << 96 | uint256(uint96(uint256(keccak256(abi.encode("cap", c))))));
        }
    }

    function capOwner(uint256 c) public view returns (address) {
        return actors[c % 4];
    }

    // ---- helpers -------------------------------------------------------------------------------

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    function _actor(uint256 s) internal view returns (address) {
        return actors[s % 4];
    }

    function _sign(PqAuth c, address signer, address as_, uint64 d, bytes32 a) internal view returns (bytes memory) {
        return PqFixture.quickSig(seedOf[signer], bytes.concat(c.SIGNED_PREFIX(), c.actionDigest(as_, d, a)));
    }

    function _secret(address a) internal pure returns (bytes32) {
        return keccak256(abi.encode("secret", a));
    }

    /// Steering: three calls in four are pointed at a valid action (the right account, a usable commitment, a clock
    /// that has run); the fourth stays as the fuzzer chose it, so refusals are exercised too. Without it, almost no
    /// claim, rotation, request or release would ever land in a 64-call run.
    function _steer(uint256 s) internal pure returns (bool) {
        return s % 4 != 0;
    }

    function _hasKey(address a) internal view returns (bool) {
        return a != address(0) && a != eve && seedOf[a] != bytes32(0);
    }

    function _warpBy(uint256 dt) internal {
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _nameWhere(uint256 from, bool owned) internal view returns (bool found, uint256 n) {
        for (uint256 i = 0; i < 8; i++) {
            n = (from % 8 + i) % 8;
            if ((mNameOwner[n] != address(0)) == owned) return (true, n);
        }
    }

    /// Run a call and check the contract agreed with the model.
    function _expect(address target, bytes memory data, bool shouldLand) internal returns (bool ok) {
        (ok,) = target.call(data);
        require(
            ok == shouldLand,
            ok ? "the contract took a call the model refuses" : "the contract refused a call the model takes"
        );
        if (ok) {
            landed++;
            landedBy[bytes4(data)]++;
            (lastTarget, lastCall) = (target, data);
        } else {
            refused++;
        }
    }

    function _attack(address target, bytes memory data) internal {
        attacks++;
        (bool ok,) = target.call(data);
        if (ok) attacksLanded++;
        require(!ok, "an attack landed");
    }

    // ---- time ---------------------------------------------------------------------------------

    function warp(uint256 seconds_) external {
        uint256 dt = bound(seconds_, 0, 4 days);
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1 + dt / 2);
    }

    // ---- registry ------------------------------------------------------------------------------

    function commit(uint256 who, uint256 nameIdx) external {
        _doCommit(_actor(who), nameIdx % 8);
    }

    function _doCommit(address a, uint256 n) internal {
        bytes32 c = keccak256(abi.encode(names[n], a, _secret(a)));
        reg.commit(c);
        uint64 at = mCommit[c];
        if (at == 0 || _now() > uint256(at) + reg.MAX_COMMIT_AGE()) mCommit[c] = _now();
    }

    /// Steered: a free name, committed and aged MIN_COMMIT_AGE if it was not already usable.
    function _prepareClaim(address a, uint256 nameIdx, uint256 steer) internal returns (uint256 n) {
        n = nameIdx % 8;
        if (!_steer(steer)) return n;
        (bool found, uint256 k) = _nameWhere(nameIdx, false);
        if (found) n = k;
        if (!_commitUsable(keccak256(abi.encode(names[n], a, _secret(a))))) {
            _doCommit(a, n);
            _warpBy(reg.MIN_COMMIT_AGE());
        }
    }

    function _commitUsable(bytes32 c) internal view returns (bool) {
        uint64 at = mCommit[c];
        return at != 0 && _now() >= uint256(at) + reg.MIN_COMMIT_AGE() && _now() <= uint256(at) + reg.MAX_COMMIT_AGE();
    }

    function register(uint256 who, uint256 nameIdx, bytes32 card, uint256 steer) external {
        address a = _actor(who);
        uint256 n = _prepareClaim(a, nameIdx, steer);
        bytes32 h = keccak256(bytes(names[n]));
        bytes32 c = keccak256(abi.encode(names[n], a, _secret(a)));
        bool ok = mNameOwner[n] == address(0) && _commitUsable(c);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("register"), h, card)));
        if (_expect(address(reg), abi.encodeCall(reg.register, (a, names[n], card, _secret(a), d, sig)), ok)) {
            mNameOwner[n] = a;
            mCard[a] = card;
            if (mPrimary[a] == bytes32(0)) mPrimary[a] = h;
            delete mCommit[c];
            mNonceReg[a]++;
        }
    }

    function claimName(uint256 who, uint256 nameIdx, bool makePrimary, uint256 steer) external {
        address a = _actor(who);
        uint256 n = _prepareClaim(a, nameIdx, steer);
        bytes32 h = keccak256(bytes(names[n]));
        bytes32 c = keccak256(abi.encode(names[n], a, _secret(a)));
        bool ok = mNameOwner[n] == address(0) && _commitUsable(c);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("claimName"), h, makePrimary)));
        if (_expect(address(reg), abi.encodeCall(reg.claimName, (a, names[n], makePrimary, _secret(a), d, sig)), ok)) {
            mNameOwner[n] = a;
            if (makePrimary || mPrimary[a] == bytes32(0)) mPrimary[a] = h;
            delete mCommit[c];
            mNonceReg[a]++;
        }
    }

    function releaseName(uint256 who, uint256 nameIdx, uint256 steer) external {
        address a = _actor(who);
        uint256 n = nameIdx % 8;
        if (_steer(steer)) {
            (bool found, uint256 k) = _nameWhere(nameIdx, true);
            if (found && _hasKey(mNameOwner[k])) (n, a) = (k, mNameOwner[k]);
        }
        bytes32 h = keccak256(bytes(names[n]));
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("releaseName"), h)));
        if (_expect(address(reg), abi.encodeCall(reg.releaseName, (a, names[n], d, sig)), mNameOwner[n] == a)) {
            delete mNameOwner[n];
            if (mPrimary[a] == h) delete mPrimary[a];
            mNonceReg[a]++;
        }
    }

    function setPrimaryName(uint256 who, uint256 nameIdx, uint256 steer) external {
        address a = _actor(who);
        uint256 n = nameIdx % 8;
        if (_steer(steer)) {
            (bool found, uint256 k) = _nameWhere(nameIdx, true);
            if (found && _hasKey(mNameOwner[k])) (n, a) = (k, mNameOwner[k]);
        }
        bytes32 h = keccak256(bytes(names[n]));
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("setPrimaryName"), h)));
        if (_expect(address(reg), abi.encodeCall(reg.setPrimaryName, (a, names[n], d, sig)), mNameOwner[n] == a)) {
            mPrimary[a] = h;
            mNonceReg[a]++;
        }
    }

    function setCard(uint256 who, bytes32 card) external {
        address a = _actor(who);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("setCard"), card)));
        _expect(address(reg), abi.encodeCall(reg.setCard, (a, card, d, sig)), true);
        mCard[a] = card;
        mNonceReg[a]++;
    }

    function publish(uint256 who, bytes32 kind, bytes32 id, bytes32 h, bool active) external {
        address a = _actor(who);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("publish"), kind, id, h, active)));
        _expect(address(reg), abi.encodeCall(reg.publish, (a, kind, id, h, active, d, sig)), true);
        mNonceReg[a]++;
    }

    function createRoom(uint256 who, uint256 roomIdx, bytes32 m) external {
        uint256 r = roomIdx % 3;
        // three calls in four are made by the slot's creator, whose address the id starts with
        address a = who % 4 != 0 ? actors[r % 4] : _actor(who);
        uint64 d = _now() + VALID;
        bytes memory sig =
            _sign(reg, a, a, d, keccak256(abi.encode(keccak256("createRoom"), roomIds[r], m, bytes32("dist"))));
        bool ok = !mRoom[r].exists && a == actors[r % 4];
        if (_expect(address(reg), abi.encodeCall(reg.createRoom, (a, roomIds[r], m, "dist", d, sig)), ok)) {
            mRoom[r] = MRoom(true, a, 1, false);
            mRole[r][a] = 3;
            mNonceReg[a]++;
        }
    }

    function rotateRoom(uint256 who, uint256 roomIdx, uint8 skew, uint256 steer) external {
        address a = _actor(who);
        uint256 r = roomIdx % 3;
        if (_steer(steer) && mRoom[r].exists && _hasKey(mRoom[r].owner)) a = mRoom[r].owner;
        MRoom memory room = mRoom[r];
        uint64 epoch = room.epoch + 1;
        if (skew % 5 == 0) epoch = room.epoch; // stale
        if (skew % 5 == 1) epoch = room.epoch + 2; // ahead
        uint64 d = _now() + VALID;
        bytes32 act =
            keccak256(abi.encode(keccak256("rotateRoom"), roomIds[r], epoch, bytes32("m"), bytes32("d"), bytes32("r")));
        bytes memory sig = _sign(reg, a, a, d, act);
        bool ok = room.exists && !room.closed && mRole[r][a] >= 2 && epoch == room.epoch + 1;
        if (_expect(address(reg), abi.encodeCall(reg.rotateRoom, (a, roomIds[r], epoch, "m", "d", "r", d, sig)), ok)) {
            mRoom[r].epoch = epoch;
            mNonceReg[a]++;
        }
    }

    function setRole(uint256 who, uint256 roomIdx, uint256 memberSeed, uint8 role, uint256 steer) external {
        address a = _actor(who);
        uint256 r = roomIdx % 3;
        if (_steer(steer) && mRoom[r].exists && _hasKey(mRoom[r].owner)) a = mRoom[r].owner;
        address member = memberSeed % 5 == 4 ? extras[0] : _actor(memberSeed);
        role = uint8(bound(role, 0, 4));
        MRoom memory room = mRoom[r];
        uint8 current = mRole[r][member];
        bool ok = room.exists && !room.closed && mRole[r][a] >= 2 && role <= 2 && member != room.owner
            && !((role == 2 || current == 2) && a != room.owner);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("setRole"), roomIds[r], member, role)));
        if (_expect(address(reg), abi.encodeCall(reg.setRole, (a, roomIds[r], member, role, d, sig)), ok)) {
            mRole[r][member] = role;
            mNonceReg[a]++;
        }
    }

    function transferRoom(uint256 who, uint256 roomIdx, uint256 toSeed, uint256 steer) external {
        address a = _actor(who);
        uint256 r = roomIdx % 3;
        if (_steer(steer) && mRoom[r].exists && _hasKey(mRoom[r].owner)) a = mRoom[r].owner;
        address to = toSeed % 6 == 5 ? address(0) : toSeed % 6 == 4 ? extras[1] : _actor(toSeed);
        MRoom memory room = mRoom[r];
        // The new owner must hold a post-quantum key (extras[1] holds none, so a hand-over to it is refused).
        bool ok =
            room.exists && !room.closed && room.owner == a && to != address(0) && to != a && seedOf[to] != bytes32(0);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("transferRoom"), roomIds[r], to)));
        if (_expect(address(reg), abi.encodeCall(reg.transferRoom, (a, roomIds[r], to, d, sig)), ok)) {
            mRoom[r].owner = to;
            mRole[r][to] = 3;
            mRole[r][a] = 2;
            mNonceReg[a]++;
        }
    }

    function closeRoom(uint256 who, uint256 roomIdx, uint256 steer) external {
        address a = _actor(who);
        uint256 r = roomIdx % 3;
        if (steer % 8 == 1 && mRoom[r].exists && _hasKey(mRoom[r].owner)) a = mRoom[r].owner;
        MRoom memory room = mRoom[r];
        bool ok = room.exists && !room.closed && room.owner == a;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(reg, a, a, d, keccak256(abi.encode(keccak256("closeRoom"), roomIds[r])));
        if (_expect(address(reg), abi.encodeCall(reg.closeRoom, (a, roomIds[r], d, sig)), ok)) {
            mRoom[r].closed = true;
            mNonceReg[a]++;
        }
    }

    // ---- vault ---------------------------------------------------------------------------------

    function _live(uint256 c) internal view returns (bool) {
        CapsuleVault.Status s = mCap[c].status;
        return s == CapsuleVault.Status.Armed || s == CapsuleVault.Status.Requested;
    }

    function _guardianList(address owner, uint256 seed) internal view returns (address[] memory g, bool valid) {
        uint256 n = 1 + (seed % 4);
        g = new address[](n);
        address[6] memory pool = [actors[0], actors[1], actors[2], actors[3], extras[0], extras[1]];
        valid = true;
        for (uint256 i = 0; i < n; i++) {
            g[i] = pool[(seed / 7 + i * (1 + (seed / 97) % 5)) % 6];
            if (g[i] == owner) valid = false;
            for (uint256 j = 0; j < i; j++) {
                if (g[j] == g[i]) valid = false;
            }
        }
    }

    /// 1 to 4 distinct guardians, none of them the owner.
    function _validGuardians(address owner, uint256 seed) internal view returns (address[] memory g, bool valid) {
        address[6] memory pool = [actors[0], actors[1], actors[2], actors[3], extras[0], extras[1]];
        address[5] memory others;
        uint256 k;
        for (uint256 i = 0; i < 6; i++) {
            if (pool[i] != owner) others[k++] = pool[i];
        }
        uint256 n = 1 + (seed % 4);
        g = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            g[i] = others[(seed / 4 + i) % 5];
        }
        valid = true;
    }

    function _mIsGuardian(uint256 c, address a) internal view returns (bool) {
        address[] storage g = mGuardians[c];
        for (uint256 i = 0; i < g.length; i++) {
            if (g[i] == a) return true;
        }
        return false;
    }

    function create(uint256 who, uint256 capIdx, uint8 modeSeed, uint256 gSeed, uint8 t, uint64 span, uint256 steer)
        external
    {
        _create(_actor(who), capIdx, modeSeed, gSeed, t, span, _steer(steer));
    }

    function _create(address a, uint256 capIdx, uint8 modeSeed, uint256 gSeed, uint8 t, uint64 span, bool steered)
        internal
    {
        uint256 c = capIdx % 5;
        CapsuleVault.Mode mode = CapsuleVault.Mode(modeSeed % 3);
        if (steered) {
            for (uint256 i = 0; i < 5; i++) {
                if (mCap[(capIdx % 5 + i) % 5].status == CapsuleVault.Status.None) {
                    c = (capIdx % 5 + i) % 5;
                    break;
                }
            }
        }
        if (steered) a = capOwner(c); // only the owner whose address the id starts with can create it
        (address[] memory g, bool gOk) = steered ? _validGuardians(a, gSeed) : _guardianList(a, gSeed);
        t = steered ? uint8(1 + t % g.length) : uint8(bound(t, 0, g.length + 1));
        uint64 releaseAt =
            mode == CapsuleVault.Mode.AtTime ? _now() + uint64(bound(span, steered ? 1 hours : 0, 6 days)) : 0;
        uint64 waitS =
            mode == CapsuleVault.Mode.AfterWait ? uint64(bound(span, steered ? 1 hours : 30 minutes, 6 days)) : 0;
        uint64 quietS = mode == CapsuleVault.Mode.IfQuiet ? uint64(bound(span, steered ? 1 days : 12 hours, 8 days)) : 0;
        bool timeOk = mode == CapsuleVault.Mode.AtTime
            ? releaseAt > _now()
            : mode == CapsuleVault.Mode.AfterWait ? waitS >= 1 hours : quietS >= 1 days;
        bool ok =
            a == capOwner(c) && mCap[c].status == CapsuleVault.Status.None && gOk && t >= 1 && t <= g.length && timeOk;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(
            vault,
            a,
            a,
            d,
            keccak256(
                abi.encode(
                    keccak256("create"),
                    capIds[c],
                    mode,
                    g,
                    t,
                    releaseAt,
                    waitS,
                    quietS,
                    uint64(30 days),
                    bytes32("plan")
                )
            )
        );
        bytes memory call_ =
            abi.encodeCall(vault.create, (a, capIds[c], mode, g, t, releaseAt, waitS, quietS, 30 days, "plan", d, sig));
        if (_expect(address(vault), call_, ok)) {
            mCap[c] = MCap(CapsuleVault.Status.Armed, mode, a, t, releaseAt, waitS, quietS, _now(), 0, "plan");
            mGuardians[c] = g;
            mNonceVault[a]++;
        }
    }

    function setGuardians(uint256 who, uint256 capIdx, uint256 gSeed, uint8 t, bytes32 plan, uint256 steer) external {
        address a = _actor(who);
        uint256 c = capIdx % 5;
        bool steered = _steer(steer);
        if (steered) {
            (bool found, uint256 k) = _liveCapsule(capIdx);
            if (found) c = k;
            steered = _hasKey(mCap[c].owner);
            if (steered) a = mCap[c].owner;
        }
        (address[] memory g, bool gOk) = steered ? _validGuardians(a, gSeed) : _guardianList(a, gSeed);
        t = steered ? uint8(1 + t % g.length) : uint8(bound(t, 0, g.length + 1));
        bool ok = _live(c) && mCap[c].owner == a && gOk && t >= 1 && t <= g.length;
        uint64 d = _now() + VALID;
        bytes memory sig =
            _sign(vault, a, a, d, keccak256(abi.encode(keccak256("setGuardians"), capIds[c], g, t, plan)));
        if (_expect(address(vault), abi.encodeCall(vault.setGuardians, (a, capIds[c], g, t, plan, d, sig)), ok)) {
            mGuardians[c] = g;
            mCap[c].threshold = t;
            mCap[c].planHash = plan;
            mNonceVault[a]++;
            // A pending request from a guardian who is no longer one ends with it.
            if (mCap[c].status == CapsuleVault.Status.Requested && !_mIsGuardian(c, mRequestedBy[c])) {
                mCap[c].status = CapsuleVault.Status.Armed;
                mCap[c].requestedAt = 0;
            }
        }
    }

    function checkIn(uint256 who) external {
        address a = _actor(who);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(vault, a, a, d, keccak256(abi.encode(keccak256("checkIn"))));
        _expect(address(vault), abi.encodeCall(vault.checkIn, (a, d, sig)), true);
        mLastCheckIn[a] = _now();
        mNonceVault[a]++;
    }

    function _ownerAct(uint256 who, uint256 capIdx, bytes32 tag, bool extra, bool steered)
        internal
        returns (bool landedNow, uint256 c)
    {
        address a = _actor(who);
        c = capIdx % 5;
        if (steered) {
            (bool found, uint256 k) = _liveCapsule(capIdx);
            if (found && tag != keccak256("reject")) c = k;
            if (_hasKey(mCap[c].owner)) a = mCap[c].owner;
        }
        bool ok = _live(c) && mCap[c].owner == a && extra;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(vault, a, a, d, keccak256(abi.encode(tag, capIds[c])));
        bytes memory call_ = tag == keccak256("reject")
            ? abi.encodeCall(vault.reject, (a, capIds[c], d, sig))
            : tag == keccak256("releaseNow")
                ? abi.encodeCall(vault.releaseNow, (a, capIds[c], d, sig))
                : abi.encodeCall(vault.cancel, (a, capIds[c], d, sig));
        landedNow = _expect(address(vault), call_, ok);
        if (landedNow) mNonceVault[a]++;
    }

    function reject(uint256 who, uint256 capIdx, uint256 steer) external {
        if (_steer(steer)) {
            (bool found, uint256 k) = _capWhere(capIdx, CapsuleVault.Status.Requested);
            if (!found) (found, k) = _steeredRequest(who, capIdx);
            if (found) capIdx = k;
        }
        uint256 c = capIdx % 5;
        (bool ok,) =
            _ownerAct(who, capIdx, keccak256("reject"), mCap[c].status == CapsuleVault.Status.Requested, _steer(steer));
        if (ok) {
            mCap[c].status = CapsuleVault.Status.Armed;
            mCap[c].requestedAt = 0;
        }
    }

    function releaseNow(uint256 who, uint256 capIdx, uint256 steer) external {
        (bool ok, uint256 c) = _ownerAct(who, capIdx, keccak256("releaseNow"), true, steer % 8 == 1);
        if (ok) {
            mCap[c].status = CapsuleVault.Status.Released;
            releases++;
        }
    }

    function cancel(uint256 who, uint256 capIdx, uint256 steer) external {
        (bool ok, uint256 c) = _ownerAct(who, capIdx, keccak256("cancel"), true, steer % 8 == 1);
        if (ok) mCap[c].status = CapsuleVault.Status.Cancelled;
    }

    function _liveCapsule(uint256 from) internal view returns (bool found, uint256 c) {
        for (uint256 i = 0; i < 5; i++) {
            c = (from % 5 + i) % 5;
            if (_live(c)) return (true, c);
        }
    }

    function _capWhere(uint256 from, CapsuleVault.Status st) internal view returns (bool found, uint256 c) {
        for (uint256 i = 0; i < 5; i++) {
            c = (from % 5 + i) % 5;
            if (mCap[c].status == st) return (true, c);
        }
    }

    /// An armed waiting capsule with a guardian who holds a key, made first if there is none.
    function _waitingCapsule(uint256 who, uint256 from) internal returns (bool found, uint256 c, address guardian) {
        for (uint256 round = 0; round < 2; round++) {
            for (uint256 i = 0; i < 5; i++) {
                c = (from % 5 + i) % 5;
                if (mCap[c].mode != CapsuleVault.Mode.AfterWait || mCap[c].status != CapsuleVault.Status.Armed) {
                    continue;
                }
                address[] storage g = mGuardians[c];
                for (uint256 j = 0; j < g.length; j++) {
                    if (_hasKey(g[j])) return (true, c, g[j]);
                }
            }
            if (round == 0) _create(_actor(who), from, 1, 1, 1, 1 days, true); // AfterWait, two guardians with keys
        }
    }

    function _steeredRequest(uint256 who, uint256 capIdx) internal returns (bool, uint256) {
        (bool found, uint256 c, address g) = _waitingCapsule(who, capIdx);
        if (!found) return (false, 0);
        _request(g, c);
        return (mCap[c].status == CapsuleVault.Status.Requested, c);
    }

    function request(uint256 who, uint256 capIdx, uint256 steer) external {
        address a = _actor(who);
        uint256 c = capIdx % 5;
        if (_steer(steer)) {
            (bool found, uint256 k, address g) = _waitingCapsule(who, capIdx);
            if (found) (c, a) = (k, g);
        }
        _request(a, c);
    }

    function _request(address a, uint256 c) internal {
        bool ok = _live(c) && _mIsGuardian(c, a) && mCap[c].mode == CapsuleVault.Mode.AfterWait
            && mCap[c].status == CapsuleVault.Status.Armed;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(vault, a, a, d, keccak256(abi.encode(keccak256("request"), capIds[c])));
        if (_expect(address(vault), abi.encodeCall(vault.request, (a, capIds[c], d, sig)), ok)) {
            mCap[c].status = CapsuleVault.Status.Requested;
            mCap[c].requestedAt = _now();
            mRequestedBy[c] = a;
            mNonceVault[a]++;
        }
    }

    /// When the capsule opens by the model; 0 if no time is running.
    function mOpensAt(uint256 c) public view returns (uint64) {
        MCap memory m = mCap[c];
        if (!_live(c)) return 0;
        if (m.mode == CapsuleVault.Mode.AtTime) return m.releaseAt;
        if (m.mode == CapsuleVault.Mode.AfterWait) {
            return m.status == CapsuleVault.Status.Requested ? m.requestedAt + m.waitSeconds : 0;
        }
        uint64 last = mLastCheckIn[m.owner] > m.createdAt ? mLastCheckIn[m.owner] : m.createdAt;
        return last + m.quietSeconds;
    }

    function finalize(uint256 capIdx, address anyone, uint256 steer) external {
        uint256 c = capIdx % 5;
        uint64 at = mOpensAt(c);
        if (_steer(steer) && _live(c) && at > _now()) {
            _warpBy(at - _now());
            at = mOpensAt(c);
        }
        bool ok = _live(c) && at != 0 && _now() >= at;
        vm.prank(anyone);
        if (_expect(address(vault), abi.encodeCall(vault.finalize, (capIds[c])), ok)) {
            mCap[c].status = CapsuleVault.Status.Released;
            releases++;
        }
    }

    // ---- anchors -------------------------------------------------------------------------------

    function anchor(uint256 who, uint256 docIdx, bytes32 kind) external {
        address a = _actor(who);
        uint256 h = docIdx % 4;
        bool ok = mAnchor[h][a].at == 0;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(book, a, a, d, keccak256(abi.encode(keccak256("anchor"), docs[h], kind)));
        if (_expect(address(book), abi.encodeCall(book.anchor, (a, docs[h], kind, d, sig)), ok)) {
            mAnchor[h][a] = MAnchor(_now(), kind);
            mAnchorCount[h]++;
            mNonceBook[a]++;
        }
    }

    // ---- attacks -------------------------------------------------------------------------------

    /// Eve signs the victim's action with her own key, for each kind of action, sent by anyone.
    function attackForged(uint256 victimSeed, uint8 which, address sender) external {
        address v = _actor(victimSeed);
        uint64 d = _now() + VALID;
        which = uint8(bound(which, 0, 6));
        bytes memory call_;
        address target;
        if (which == 0) {
            (target, call_) =
            (
                address(reg),
                abi.encodeCall(
                    reg.setCard,
                    (v, "evil", d, _sign(reg, eve, v, d, keccak256(abi.encode(keccak256("setCard"), bytes32("evil")))))
                )
            );
        } else if (which == 1) {
            bytes32 h = keccak256(bytes(names[victimSeed % 8]));
            (target, call_) =
            (
                address(reg),
                abi.encodeCall(
                    reg.releaseName,
                    (
                        v,
                        names[victimSeed % 8],
                        d,
                        _sign(reg, eve, v, d, keccak256(abi.encode(keccak256("releaseName"), h)))
                    )
                )
            );
        } else if (which == 2) {
            uint256 c = victimSeed % 5;
            (target, call_) =
            (
                address(vault),
                abi.encodeCall(
                    vault.releaseNow,
                    (
                        v,
                        capIds[c],
                        d,
                        _sign(vault, eve, v, d, keccak256(abi.encode(keccak256("releaseNow"), capIds[c])))
                    )
                )
            );
        } else if (which == 3) {
            (target, call_) =
            (
                address(vault),
                abi.encodeCall(
                    vault.checkIn, (v, d, _sign(vault, eve, v, d, keccak256(abi.encode(keccak256("checkIn")))))
                )
            );
        } else if (which == 4) {
            uint256 c = victimSeed % 5;
            (target, call_) =
            (
                address(vault),
                abi.encodeCall(
                    vault.request,
                    (v, capIds[c], d, _sign(vault, eve, v, d, keccak256(abi.encode(keccak256("request"), capIds[c]))))
                )
            );
        } else if (which == 5) {
            uint256 r = victimSeed % 3;
            bytes32 act = keccak256(abi.encode(keccak256("transferRoom"), roomIds[r], eve));
            (target, call_) =
            (address(reg), abi.encodeCall(reg.transferRoom, (v, roomIds[r], eve, d, _sign(reg, eve, v, d, act))));
        } else {
            bytes32 act = keccak256(abi.encode(keccak256("anchor"), docs[victimSeed % 4], bytes32("evil")));
            (target, call_) =
            (
                address(book),
                abi.encodeCall(book.anchor, (v, docs[victimSeed % 4], "evil", d, _sign(book, eve, v, d, act)))
            );
        }
        vm.prank(sender == address(0) ? v : sender); // even from the victim's own EVM address
        _attack(target, call_);
    }

    /// An outage recorded while both precompiles answer: it must always be refused.
    function attackNoteOutage(address sender) external {
        vm.prank(sender);
        _attack(address(vault), abi.encodeCall(vault.noteOutage, ()));
    }

    /// The last signed call that landed, sent again.
    function attackReplay() external {
        if (lastTarget == address(0)) return;
        _attack(lastTarget, lastCall);
    }

    /// The victim's own valid signature, but with a deadline past or more than an hour ahead, or a deadline changed
    /// after signing.
    function attackDeadline(uint256 victimSeed, uint8 how) external {
        address v = _actor(victimSeed);
        how = uint8(bound(how, 0, 2));
        uint64 signed = how == 0 ? _now() - 1 : how == 1 ? _now() + 1 hours + 1 : _now() + VALID;
        uint64 sent = how == 2 ? signed + 1 : signed;
        bytes memory sig = _sign(reg, v, v, signed, keccak256(abi.encode(keccak256("setCard"), bytes32("late"))));
        _attack(address(reg), abi.encodeCall(reg.setCard, (v, "late", sent, sig)));
    }

    /// The victim's valid signature for one contract, sent to another.
    function attackCrossContract(uint256 victimSeed) external {
        address v = _actor(victimSeed);
        uint64 d = _now() + VALID;
        bytes32 act = keccak256(abi.encode(keccak256("checkIn")));
        bytes memory forRegistry = _sign(reg, v, v, d, act); // signed against the registry's digest
        _attack(address(vault), abi.encodeCall(vault.checkIn, (v, d, forRegistry)));
    }

    // ---- reads for the invariants ---------------------------------------------------------------

    function nameAt(uint256 i) external view returns (string memory) {
        return names[i];
    }

    function capModel(uint256 c) external view returns (MCap memory) {
        return mCap[c];
    }

    function guardiansModel(uint256 c) external view returns (address[] memory) {
        return mGuardians[c];
    }

    function anchorModel(uint256 h, address a) external view returns (MAnchor memory) {
        return mAnchor[h][a];
    }
}
