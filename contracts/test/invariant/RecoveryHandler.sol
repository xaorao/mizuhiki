// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {RecoveryVault} from "../../src/RecoveryVault.sol";
import {PqFixture} from "../PqStandIn.sol";

/// Drives RecoveryVault with random sequences of every action, from two owners, six possible contacts and an attacker,
/// and keeps its own model of what the state must be. Before every call the model says whether the contract must take
/// it; a disagreement either way stops the run (fail_on_revert). The precompiles are silenced for some calls, so
/// outages and their grace day are part of the model. Attacks (forged, replayed, from a non-contact, the wrong
/// signer, an outage recorded while they answer) must all be refused and change nothing.
contract RecoveryHandler is CommonBase, StdCheats, StdUtils {
    RecoveryVault public vault;

    uint64 internal constant VALID = 10 minutes;
    address[2] public owners;
    /// Six who may be contacts, with keys registered; the owners may name each other too.
    address[6] public contacts;
    address public eve; // the attacker: a key of her own, never a contact
    mapping(address => bytes32) internal seedOf;
    bytes internal keyServiceCode;
    bytes internal verifyCode;

    bytes32[4] public keyHashes; // the last is zero: a bad one-time key

    // ---- the model -----------------------------------------------------------------------------
    struct MSetup {
        uint32 version;
        uint8 threshold;
        address[] list;
    }

    mapping(address => MSetup) internal mSetup;
    mapping(address => mapping(uint32 => uint8)) public thresholdAt; // owner => version => threshold set then
    mapping(address => mapping(uint32 => mapping(address => bool))) public mIsContact;

    struct MAttempt {
        address owner;
        RecoveryVault.Status status;
        uint32 version;
        uint8 approvals;
        uint64 openedAt;
        uint64 waitFrom;
        uint64 releasedAt;
        bool everVetoed;
        uint64 outageAtRelease;
    }

    bytes32[] internal ids;
    mapping(bytes32 => MAttempt) internal mA;
    mapping(bytes32 => bool) public exists;
    mapping(bytes32 => mapping(address => bool)) public mApproved;
    mapping(address => uint256) public nonceModel;
    uint64 public mOutageAt;

    // ---- what happened -------------------------------------------------------------------------
    uint256 public landed;
    uint256 public refused;
    uint256 public attacks;
    uint256 public attacksLanded; // must stay 0
    uint256 public releases;
    uint256 public outages;
    mapping(bytes4 => uint256) public landedBy;
    bytes internal lastCall;

    constructor(RecoveryVault v, address[2] memory owners_, address[6] memory contacts_, address eve_) {
        vault = v;
        owners = owners_;
        contacts = contacts_;
        eve = eve_;
        for (uint256 i = 0; i < 6; i++) {
            seedOf[contacts_[i]] = keccak256(abi.encode("mzk:test:seed", contacts_[i]));
        }
        for (uint256 i = 0; i < 2; i++) {
            seedOf[owners_[i]] = keccak256(abi.encode("mzk:test:seed", owners_[i]));
        }
        seedOf[eve_] = keccak256(abi.encode("mzk:test:seed", eve_));
        keyServiceCode = address(0x0A02).code;
        verifyCode = address(0x0A01).code;
        keyHashes = [keccak256("device-0"), keccak256("device-1"), keccak256("device-2"), bytes32(0)];
    }

    // ---- helpers -------------------------------------------------------------------------------

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    function _steer(uint256 s) internal pure returns (bool) {
        return s % 4 != 0;
    }

    function _warpBy(uint256 dt) internal {
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _owner(uint256 s) internal view returns (address) {
        return owners[s % 2];
    }

    function _sign(address signer, address as_, uint64 d, bytes32 a) internal view returns (bytes memory) {
        return PqFixture.quickSig(seedOf[signer], bytes.concat(vault.SIGNED_PREFIX(), vault.actionDigest(as_, d, a)));
    }

    function _aSet(uint32 version, address[] memory c, uint8 t) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("setContacts"), version, c, t));
    }

    function _aApprove(bytes32 id, bytes32 keyHash) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("approve"), id, keyHash));
    }

    function _aVeto(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("veto"), id));
    }

    /// Run a call and check the contract agreed with the model.
    function _expect(bytes memory data, bool shouldLand) internal returns (bool ok) {
        (ok,) = address(vault).call(data);
        require(
            ok == shouldLand,
            ok ? "the contract took a call the model refuses" : "the contract refused a call the model takes"
        );
        if (ok) {
            landed++;
            landedBy[bytes4(data)]++;
            bytes4 sel = bytes4(data);
            if (
                sel == RecoveryVault.setContacts.selector || sel == RecoveryVault.approve.selector
                    || sel == RecoveryVault.veto.selector
            ) {
                lastCall = data;
            }
        } else {
            refused++;
        }
    }

    function _attack(bytes memory data, address sender) internal {
        attacks++;
        if (sender != address(0)) vm.prank(sender);
        (bool ok,) = address(vault).call(data);
        if (ok) attacksLanded++;
        require(!ok, "an attack landed");
    }

    function _isOpenOrWaiting(RecoveryVault.Status s) internal pure returns (bool) {
        return s == RecoveryVault.Status.Open || s == RecoveryVault.Status.Waiting;
    }

    /// When the model says an attempt may be released: the wait, or a day after the last outage, whichever is later.
    function mReleasesAt(bytes32 id) public view returns (uint64) {
        MAttempt storage a = mA[id];
        if (a.status != RecoveryVault.Status.Waiting || a.version != mSetup[a.owner].version) return 0;
        uint64 at = a.waitFrom + 48 hours;
        uint64 graceEnd = mOutageAt == 0 ? 0 : mOutageAt + 1 days;
        return at < graceEnd ? graceEnd : at;
    }

    function _silence(uint256 which) internal {
        // 0: key service gone, 1: signature check gone
        vm.etch(which % 2 == 0 ? address(0x0A02) : address(0x0A01), hex"");
    }

    function _restore() internal {
        vm.etch(address(0x0A02), keyServiceCode);
        vm.etch(address(0x0A01), verifyCode);
    }

    // ---- time ----------------------------------------------------------------------------------

    function warp(uint256 seconds_) external {
        uint256 dt = bound(seconds_, 0, 3 days);
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1 + dt / 2);
    }

    // ---- the owner -----------------------------------------------------------------------------

    function _validSetup(address owner, uint32 version, address[] memory list, uint8 t) internal view returns (bool) {
        if (version <= mSetup[owner].version) return false;
        if (list.length == 0 || list.length > 10) return false;
        if (t == 0 || t > list.length) return false;
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == address(0) || list[i] == owner) return false;
            for (uint256 j = 0; j < i; j++) {
                if (list[j] == list[i]) return false;
            }
        }
        return true;
    }

    function setContacts(uint256 ownerSeed, uint256 bump, uint256 subset, uint256 tSeed, uint256 steer) external {
        address owner = _owner(ownerSeed);
        uint32 version = mSetup[owner].version + uint32(1 + bump % 2);
        address[] memory list;
        uint8 t;
        // a valid setup always the first time, then now and then: a re-split ends every attempt, so it stays rare
        if (mSetup[owner].version == 0 ? _steer(steer) : steer % 6 == 1) {
            // a valid list: 1 to 6 distinct contacts other than the owner
            uint256 n = 1 + subset % 6;
            address[] memory tmp = new address[](n);
            uint256 k;
            for (uint256 i = 0; i < 6 && k < n; i++) {
                address c = contacts[(subset / 7 + i) % 6];
                if (c != owner) tmp[k++] = c;
            }
            list = new address[](k);
            for (uint256 i = 0; i < k; i++) {
                list[i] = tmp[i];
            }
            t = k == 0 ? 1 : uint8(1 + tSeed % k);
        } else {
            // anything: repeats, the owner, zero, too many, a threshold out of range, an old version
            uint256 n = subset % 12;
            list = new address[](n);
            for (uint256 i = 0; i < n; i++) {
                uint256 pick = uint256(keccak256(abi.encode(subset, i))) % 10;
                list[i] = pick < 6
                    ? contacts[pick]
                    : pick == 6
                        ? owner
                        : pick == 7 ? address(0) : pick == 8 ? owners[(ownerSeed % 2 + 1) % 2] : contacts[0];
            }
            t = uint8(tSeed % 13);
            if (bump % 5 == 0) version = mSetup[owner].version; // not an increase
        }
        bool ok = _validSetup(owner, version, list, t);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(owner, owner, d, _aSet(version, list, t));
        if (_expect(abi.encodeCall(vault.setContacts, (owner, version, list, t, d, sig)), ok)) {
            MSetup storage s = mSetup[owner];
            s.version = version;
            s.threshold = t;
            delete s.list;
            for (uint256 i = 0; i < list.length; i++) {
                s.list.push(list[i]);
                mIsContact[owner][version][list[i]] = true;
            }
            thresholdAt[owner][version] = t;
            nonceModel[owner]++;
        }
    }

    function veto(uint256 idxSeed, uint256 signerSeed, uint256 steer) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        bool steered = steer % 8 == 1; // a veto ends the attempt, so it stays rare
        if (steered) {
            for (uint256 i = 0; i < ids.length; i++) {
                bytes32 k = ids[(idxSeed % ids.length + i) % ids.length];
                if (_isOpenOrWaiting(mA[k].status)) {
                    id = k;
                    break;
                }
            }
        }
        MAttempt storage a = mA[id];
        address signer =
            steered ? a.owner : (signerSeed % 4 == 0 ? a.owner : signerSeed % 4 == 1 ? eve : contacts[signerSeed % 6]);
        bool ok = _isOpenOrWaiting(a.status) && signer == a.owner;
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(signer, a.owner, d, _aVeto(id));
        if (_expect(abi.encodeCall(vault.veto, (id, a.owner, d, sig)), ok)) {
            a.status = RecoveryVault.Status.Vetoed;
            a.everVetoed = true;
            nonceModel[a.owner]++;
        }
    }

    // ---- the recovering device and the contacts ------------------------------------------------

    function open(uint256 ownerSeed, uint256 keySeed) external {
        address owner = _owner(ownerSeed);
        bytes32 keyHash = keyHashes[keySeed % 4];
        bytes32 id = keccak256(abi.encode(owner, keyHash));
        bool ok = mSetup[owner].version != 0 && keyHash != bytes32(0) && !exists[id];
        if (_expect(abi.encodeCall(vault.open, (owner, keyHash)), ok)) {
            exists[id] = true;
            ids.push(id);
            mA[id] = MAttempt({
                owner: owner,
                status: RecoveryVault.Status.Open,
                version: mSetup[owner].version,
                approvals: 0,
                openedAt: _now(),
                waitFrom: 0,
                releasedAt: 0,
                everVetoed: false,
                outageAtRelease: 0
            });
        }
    }

    function approve(uint256 idxSeed, uint256 contactSeed, uint256 steer) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        address contact = contacts[contactSeed % 6];
        if (_steer(steer)) {
            // an open attempt of the current contacts, and one of them who has not approved yet
            bool found;
            for (uint256 i = 0; i < ids.length && !found; i++) {
                bytes32 k = ids[(idxSeed % ids.length + i) % ids.length];
                MAttempt storage c = mA[k];
                if (c.status != RecoveryVault.Status.Open || c.version != mSetup[c.owner].version) continue;
                address[] storage list = mSetup[c.owner].list;
                for (uint256 j = 0; j < list.length; j++) {
                    address cand = list[(contactSeed % list.length + j) % list.length];
                    if (!mApproved[k][cand]) {
                        (id, contact, found) = (k, cand, true);
                        break;
                    }
                }
            }
        } else if (contactSeed % 7 == 0) {
            contact = eve;
        } else if (contactSeed % 7 == 1) {
            contact = owners[contactSeed % 2];
        }
        MAttempt storage a = mA[id];
        bytes32 keyHash = _keyHashOf(id);
        bool ok = a.status == RecoveryVault.Status.Open && a.version == mSetup[a.owner].version
            && _now() <= a.openedAt + 7 days && mIsContact[a.owner][a.version][contact] && !mApproved[id][contact];
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(contact, contact, d, _aApprove(id, keyHash));
        if (_expect(abi.encodeCall(vault.approve, (id, contact, d, sig)), ok)) {
            a.approvals++;
            mApproved[id][contact] = true;
            nonceModel[contact]++;
            if (a.approvals >= thresholdAt[a.owner][a.version]) {
                a.status = RecoveryVault.Status.Waiting;
                a.waitFrom = _now();
            }
        }
    }

    /// The key hash an attempt was opened with, read from the vault (the model keeps only the id).
    function _keyHashOf(bytes32 id) internal view returns (bytes32) {
        return vault.attempt(id).keyHash;
    }

    function finalize(uint256 idxSeed, address caller, uint256 steer, bool outage, uint256 which) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        if (_steer(steer)) {
            for (uint256 i = 0; i < ids.length; i++) {
                bytes32 k = ids[(idxSeed % ids.length + i) % ids.length];
                if (mA[k].status == RecoveryVault.Status.Waiting && mA[k].version == mSetup[mA[k].owner].version) {
                    id = k;
                    break;
                }
            }
            uint64 at = mReleasesAt(id);
            if (at > _now() && mA[id].status == RecoveryVault.Status.Waiting) _warpBy(at - _now());
        }
        MAttempt storage a = mA[id];
        bool due = a.status == RecoveryVault.Status.Waiting && a.version == mSetup[a.owner].version
            && _now() >= mReleasesAt(id);
        if (outage) _silence(which);
        vm.prank(caller);
        bool landedNow = _expect(abi.encodeCall(vault.finalize, (id)), due);
        if (outage) _restore();
        if (landedNow) {
            if (outage) {
                mOutageAt = _now();
                outages++;
            } else {
                a.status = RecoveryVault.Status.Released;
                a.releasedAt = _now();
                a.outageAtRelease = mOutageAt;
                releases++;
                require(a.version == mSetup[a.owner].version, "released under contacts that were replaced");
            }
        }
    }

    /// Anyone records an outage: it lands exactly when a precompile is silent.
    function noteOutage(address caller, bool silent, uint256 which) external {
        if (silent) _silence(which);
        vm.prank(caller);
        bool ok = _expect(abi.encodeCall(vault.noteOutage, ()), silent);
        if (silent) _restore();
        if (ok) {
            mOutageAt = _now();
            outages++;
        }
    }

    // ---- attacks -------------------------------------------------------------------------------

    /// Eve signs a contact's approval, the owner's veto or the owner's setContacts with her own key; a contact signs
    /// the owner's veto; a non-contact approves with a key of her own; an expired approval; sent by anyone.
    function attackSigned(uint256 idxSeed, uint8 which, address sender) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        MAttempt storage a = mA[id];
        bytes32 keyHash = _keyHashOf(id);
        uint64 d = _now() + VALID;
        address contact = contacts[idxSeed % 6];
        which = uint8(bound(which, 0, 9));
        if (which == 0) {
            _attack(
                abi.encodeCall(vault.approve, (id, contact, d, _sign(eve, contact, d, _aApprove(id, keyHash)))), sender
            );
        } else if (which == 1) {
            _attack(abi.encodeCall(vault.veto, (id, a.owner, d, _sign(eve, a.owner, d, _aVeto(id)))), sender);
        } else if (which == 2) {
            _attack(abi.encodeCall(vault.veto, (id, a.owner, d, _sign(contact, a.owner, d, _aVeto(id)))), sender);
        } else if (which == 3) {
            address[] memory list = new address[](1);
            list[0] = eve;
            uint32 version = mSetup[a.owner].version + 1;
            _attack(
                abi.encodeCall(
                    vault.setContacts, (a.owner, version, list, 1, d, _sign(eve, a.owner, d, _aSet(version, list, 1)))
                ),
                sender
            );
        } else if (which == 4) {
            // eve is no contact, whatever she signs
            _attack(abi.encodeCall(vault.approve, (id, eve, d, _sign(eve, eve, d, _aApprove(id, keyHash)))), sender);
        } else if (which == 5) {
            // a contact signs correctly but the deadline has passed
            uint64 past = _now() - 1;
            _attack(
                abi.encodeCall(
                    vault.approve, (id, contact, past, _sign(contact, contact, past, _aApprove(id, keyHash)))
                ),
                sender
            );
        } else if (which == 6) {
            // the owner's veto, deadline changed after signing
            _attack(abi.encodeCall(vault.veto, (id, a.owner, d + 1, _sign(a.owner, a.owner, d, _aVeto(id)))), sender);
        } else if (which == 7) {
            // the owner's veto signature used as a contact's approval
            _attack(abi.encodeCall(vault.approve, (id, contact, d, _sign(a.owner, contact, d, _aVeto(id)))), sender);
        } else if (which == 8) {
            // a contact names herself as the owner of the veto and signs it with her own good key
            _attack(abi.encodeCall(vault.veto, (id, contact, d, _sign(contact, contact, d, _aVeto(id)))), sender);
        } else {
            // the owner's own good signature, with the other owner named
            address other = a.owner == owners[0] ? owners[1] : owners[0];
            _attack(abi.encodeCall(vault.veto, (id, other, d, _sign(a.owner, a.owner, d, _aVeto(id)))), sender);
        }
    }

    /// The last signed call that landed, sent again.
    function attackReplay() external {
        if (lastCall.length == 0) return;
        _attack(lastCall, address(0));
    }

    /// While both precompiles answer, no outage can be recorded, by anyone.
    function attackNoteOutage(address sender) external {
        _attack(abi.encodeCall(vault.noteOutage, ()), sender);
    }

    // ---- reads for the invariants ---------------------------------------------------------------

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function idAt(uint256 i) external view returns (bytes32) {
        return ids[i];
    }

    function attemptModel(bytes32 id) external view returns (MAttempt memory) {
        return mA[id];
    }

    function setupModel(address owner) external view returns (uint32 version, uint8 threshold, address[] memory list) {
        MSetup storage s = mSetup[owner];
        return (s.version, s.threshold, s.list);
    }

    function everyone() external view returns (address[9] memory) {
        return [owners[0], owners[1], contacts[0], contacts[1], contacts[2], contacts[3], contacts[4], contacts[5], eve];
    }
}
