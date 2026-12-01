// SPDX-License-Identifier: Apache-2.0
pragma solidity =0.8.28;

// src/PqAuth.sol

/// @title PqAuth
/// @notice Authorises an account's actions by its ML-DSA-87 key as registered on QoreChain,
/// checked with the pqcVerify precompile. The EVM sender carries no authority: anyone may relay
/// a signed action, and a stolen classical key cannot produce one.
/// @dev Digest = keccak256(abi.encode(DOMAIN, chainid, this, signer, nonce, deadline, actionHash)); the key signs
/// SIGNED_PREFIX followed by the digest, so the signed bytes say what they are and cannot pass for any other
/// protocol's 32-byte message. Per-signer nonces stop replay; chainid and address(this) stop cross-chain and
/// cross-contract replay. The deadline ends a signed action that was never sent: whoever holds it (a relay that
/// delays it, say) cannot use it after that time. A deadline is also refused while it is more than MAX_VALIDITY
/// ahead of the block; that bounds what a device can ask for, but it is the signer's device that keeps deadlines
/// short (it signs for ten minutes of chain time, read on both QoreChain nodes). Every precompile return is
/// length-checked: an inactive precompile answers success with empty data (QoreChain docs,
/// developer-guide/evm-precompiles.md).
abstract contract PqAuth {
    address internal constant PQC_VERIFY = address(0x0A01);
    address internal constant PQC_KEY_STATUS = address(0x0A02);
    uint8 internal constant ALG_ML_DSA_87 = 1;
    /// @dev FIPS 204, table 2: ML-DSA-87 public keys are 2,592 bytes and signatures 4,627 bytes.
    uint256 internal constant ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
    uint256 internal constant ML_DSA_87_SIGNATURE_BYTES = 4627;
    bytes32 public constant DOMAIN = keccak256("MIZUHIKI_PQ_AUTH_V2");
    /// @notice What the ML-DSA-87 key signs comes after these bytes: SIGNED_PREFIX ++ actionDigest(...).
    bytes public constant SIGNED_PREFIX = "Mizuhiki signed action v2\n";
    /// @notice A deadline further ahead of the block than this is refused.
    uint64 public constant MAX_VALIDITY = 1 hours;

    mapping(address => uint256) public nonceOf;

    error NoPqKey(address account);
    error PossessionNotProven(address account);
    error BadSignature(address account);
    error Expired(uint64 deadline);
    error DeadlineTooFar(uint64 deadline, uint64 latest);

    /// @notice The digest of an account's next action, usable until `deadline`; the key signs it after SIGNED_PREFIX.
    function actionDigest(address signer, uint64 deadline, bytes32 actionHash) public view returns (bytes32) {
        return
            keccak256(abi.encode(DOMAIN, block.chainid, address(this), signer, nonceOf[signer], deadline, actionHash));
    }

    /// @dev Whether both post-quantum precompiles answer (an inactive one answers success with empty data). pqcVerify
    /// is asked about nothing at all: an active one answers 32 bytes (false), checked on testnet. Together they cost
    /// about 30,000 gas (QoreChain docs: 25,000 + 8 per input byte, and 2,500).
    function _pqcAnswers(address account) internal view returns (bool) {
        (bool ok, bytes memory ret) =
            PQC_KEY_STATUS.staticcall(abi.encodeWithSignature("pqcKeyStatus(address)", account));
        if (!ok || ret.length < 160) return false;
        (ok, ret) = PQC_VERIFY.staticcall(abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", "", "", ""));
        return ok && ret.length >= 32;
    }

    function _pqKey(address account) internal view returns (bytes memory key) {
        (bool ok, bytes memory ret) =
            PQC_KEY_STATUS.staticcall(abi.encodeWithSignature("pqcKeyStatus(address)", account));
        // (bool, uint8, bytes, bool): head 4 words + bytes length word at least.
        if (!ok || ret.length < 160) revert NoPqKey(account);
        (bool registered, uint8 alg, bytes memory pub, bool possessionProven) =
            abi.decode(ret, (bool, uint8, bytes, bool));
        if (!registered || alg != ALG_ML_DSA_87 || pub.length != ML_DSA_87_PUBLIC_KEY_BYTES) revert NoPqKey(account);
        if (!possessionProven) revert PossessionNotProven(account);
        return pub;
    }

    /// @dev Checks the deadline and the signature over the current digest, then consumes the nonce.
    function _authorise(address signer, uint64 deadline, bytes32 actionHash, bytes calldata pqSignature) internal {
        if (block.timestamp > deadline) revert Expired(deadline);
        uint64 latest = uint64(block.timestamp) + MAX_VALIDITY;
        if (deadline > latest) revert DeadlineTooFar(deadline, latest);
        bytes memory pub = _pqKey(signer);
        if (pqSignature.length != ML_DSA_87_SIGNATURE_BYTES) revert BadSignature(signer);
        bytes32 d = actionDigest(signer, deadline, actionHash);
        (bool ok, bytes memory ret) = PQC_VERIFY.staticcall(
            abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", pub, pqSignature, bytes.concat(SIGNED_PREFIX, d))
        );
        if (!ok || ret.length < 32 || !abi.decode(ret, (bool))) revert BadSignature(signer);
        unchecked {
            nonceOf[signer] += 1;
        }
    }
}

// src/CapsuleVault.sol

/// @title CapsuleVault
/// @notice The timer and the rules of a capsule: release sealed files at a set time, to family after
/// a waiting period the owner can cancel, or if the owner stops checking in. QoreChain has no
/// cryptographic time lock, so this is a threshold-and-wait lock: guardians hold sealed shares of the
/// capsule key and release them only when this contract says the capsule is released.
/// Every owner and guardian action is authorised by that account's ML-DSA-87 key (PqAuth) and carries a
/// deadline, so a release, cancel or guardian change signed but never sent cannot be used later.
contract CapsuleVault is PqAuth {
    enum Mode {
        AtTime, // opens at releaseAt
        AfterWait, // a guardian requests; opens waitSeconds later unless the owner rejects or cancels
        IfQuiet // opens quietSeconds after the owner's last check-in
    }

    enum Status {
        None,
        Armed,
        Requested,
        Released,
        Cancelled
    }

    struct Capsule {
        address owner;
        Mode mode;
        Status status;
        uint8 threshold;
        uint64 releaseAt;
        uint64 waitSeconds;
        uint64 quietSeconds;
        uint64 accessSeconds; // how long recipients may collect after release (guardians honour it)
        uint64 createdAt;
        uint64 requestedAt;
        uint64 releasedAt;
        address requestedBy;
        bytes32 planHash; // hash of the sealed plan (recipients, share envelopes)
    }

    uint64 public constant MIN_WAIT = 1 hours;
    uint64 public constant MAX_WAIT = 365 days;
    uint64 public constant MIN_QUIET = 1 days;
    uint64 public constant MAX_QUIET = 5 * 365 days;
    uint8 public constant MAX_GUARDIANS = 16;

    mapping(bytes32 => Capsule) internal _capsules;
    mapping(bytes32 => address[]) internal _guardians;
    mapping(bytes32 => mapping(address => bool)) public isGuardian;
    mapping(address => uint64) public lastCheckIn;

    event CapsuleCreated(
        bytes32 indexed id,
        address indexed owner,
        Mode mode,
        uint8 threshold,
        uint64 releaseAt,
        uint64 waitSeconds,
        uint64 quietSeconds
    );
    event GuardiansSet(bytes32 indexed id, address[] guardians, uint8 threshold, bytes32 planHash);
    event CheckedIn(address indexed owner, uint64 at);
    event ReleaseRequested(bytes32 indexed id, address indexed guardian, uint64 at, uint64 opensAt);
    event RequestRejected(bytes32 indexed id, address indexed owner, uint64 at);
    event Released(bytes32 indexed id, uint64 at, bytes32 reason);
    event Cancelled(bytes32 indexed id, address indexed owner, uint64 at);

    error CapsuleExists(bytes32 id);
    error NoCapsule(bytes32 id);
    error NotOwner(bytes32 id);
    error NotGuardian(bytes32 id, address account);
    error BadPlan();
    error WrongState(Status status);
    error NotYet(uint64 opensAt);
    error NotWaitMode(bytes32 id);
    /// @notice A capsule id starts with its owner's address, so nobody who learns an id first (a relay, a server
    /// holding the guardian invites) can take it.
    error BadId(bytes32 id);
    /// @notice finalize needs this much gas left before it looks at QoreChain's key service, so nobody can make the
    /// service look silent by starving the check of gas (the check itself costs about 30,000).
    uint256 public constant FINALIZE_MIN_GAS = 120_000;
    /// @notice After QoreChain's post-quantum precompiles were found silent, releases wait this long, so owners who
    /// could not sign a check-in or a cancel during the outage get the time to.
    uint64 public constant OUTAGE_GRACE = 1 days;
    /// @notice The last time finalize found the precompiles silent (0: never).
    uint64 public pqcOutageAt;

    event PqcOutage(uint64 at);

    error NeedsGas(uint256 minimum);
    error PqcAnswering();

    // ---- views ------------------------------------------------------------------------------

    function capsule(bytes32 id) external view returns (Capsule memory c, address[] memory guardians) {
        return (_capsules[id], _guardians[id]);
    }

    /// @notice What the status would be if someone finalised now. Guardians release shares only on the
    /// stored status Released (read with capsule()), never on this view: until a release is finalised
    /// the owner keeps control, so a late check-in or a cancel still wins.
    function effectiveStatus(bytes32 id) public view returns (Status) {
        Capsule storage c = _capsules[id];
        if (c.status == Status.Armed || c.status == Status.Requested) {
            uint64 at = opensAt(id);
            if (at != 0 && block.timestamp >= at) return Status.Released;
        }
        return c.status;
    }

    /// @notice When the capsule opens if nothing changes; 0 if no time is running. Never earlier than OUTAGE_GRACE
    /// after the last recorded outage of QoreChain's post-quantum precompiles, so the screens that read it tell an owner
    /// how long they still have to check in or cancel.
    function opensAt(bytes32 id) public view returns (uint64) {
        uint64 at = _opensAt(id);
        uint64 graceEnd = pqcOutageAt == 0 ? 0 : pqcOutageAt + OUTAGE_GRACE;
        return at != 0 && at < graceEnd ? graceEnd : at;
    }

    function _opensAt(bytes32 id) internal view returns (uint64) {
        Capsule storage c = _capsules[id];
        if (c.status != Status.Armed && c.status != Status.Requested) return 0;
        if (c.mode == Mode.AtTime) return c.releaseAt;
        if (c.mode == Mode.AfterWait) return c.status == Status.Requested ? c.requestedAt + c.waitSeconds : 0;
        uint64 last = lastCheckIn[c.owner] > c.createdAt ? lastCheckIn[c.owner] : c.createdAt;
        return last + c.quietSeconds;
    }

    // ---- owner ------------------------------------------------------------------------------

    function create(
        address owner,
        bytes32 id,
        Mode mode,
        address[] calldata guardians,
        uint8 threshold,
        uint64 releaseAt,
        uint64 waitSeconds,
        uint64 quietSeconds,
        uint64 accessSeconds,
        bytes32 planHash,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        if (address(bytes20(id)) != owner) revert BadId(id);
        if (_capsules[id].status != Status.None) revert CapsuleExists(id);
        _checkGuardians(owner, guardians, threshold);
        if (mode == Mode.AtTime && releaseAt <= block.timestamp) revert BadPlan();
        if (mode == Mode.AfterWait && (waitSeconds < MIN_WAIT || waitSeconds > MAX_WAIT)) revert BadPlan();
        if (mode == Mode.IfQuiet && (quietSeconds < MIN_QUIET || quietSeconds > MAX_QUIET)) revert BadPlan();
        // Each mode has exactly one time; the others must be zero, so what is signed, stored and logged is one plan.
        if (mode != Mode.AtTime && releaseAt != 0) revert BadPlan();
        if (mode != Mode.AfterWait && waitSeconds != 0) revert BadPlan();
        if (mode != Mode.IfQuiet && quietSeconds != 0) revert BadPlan();
        if (accessSeconds == 0) revert BadPlan();
        _authorise(
            owner,
            deadline,
            keccak256(
                abi.encode(
                    keccak256("create"),
                    id,
                    mode,
                    guardians,
                    threshold,
                    releaseAt,
                    waitSeconds,
                    quietSeconds,
                    accessSeconds,
                    planHash
                )
            ),
            pqSignature
        );
        _capsules[id] = Capsule({
            owner: owner,
            mode: mode,
            status: Status.Armed,
            threshold: threshold,
            releaseAt: releaseAt,
            waitSeconds: waitSeconds,
            quietSeconds: quietSeconds,
            accessSeconds: accessSeconds,
            createdAt: uint64(block.timestamp),
            requestedAt: 0,
            releasedAt: 0,
            requestedBy: address(0),
            planHash: planHash
        });
        _storeGuardians(id, guardians);
        emit CapsuleCreated(id, owner, mode, threshold, releaseAt, waitSeconds, quietSeconds);
        emit GuardiansSet(id, guardians, threshold, planHash);
    }

    /// @notice Replace guardians after the owner re-split the key; old shares stop fitting. A pending request from a
    /// guardian who is no longer one ends with it: a removed guardian's request cannot open the capsule.
    function setGuardians(
        address owner,
        bytes32 id,
        address[] calldata guardians,
        uint8 threshold,
        bytes32 planHash,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        Capsule storage c = _live(id);
        if (c.owner != owner) revert NotOwner(id);
        _checkGuardians(owner, guardians, threshold);
        _authorise(
            owner,
            deadline,
            keccak256(abi.encode(keccak256("setGuardians"), id, guardians, threshold, planHash)),
            pqSignature
        );
        address[] storage old = _guardians[id];
        for (uint256 i = 0; i < old.length; i++) {
            isGuardian[id][old[i]] = false;
        }
        delete _guardians[id];
        _storeGuardians(id, guardians);
        c.threshold = threshold;
        c.planHash = planHash;
        emit GuardiansSet(id, guardians, threshold, planHash);
        if (c.status == Status.Requested && !isGuardian[id][c.requestedBy]) {
            c.status = Status.Armed;
            c.requestedAt = 0;
            c.requestedBy = address(0);
            emit RequestRejected(id, owner, uint64(block.timestamp));
        }
    }

    /// @notice A signed heartbeat: resets every IfQuiet capsule of this owner.
    function checkIn(address owner, uint64 deadline, bytes calldata pqSignature) external {
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("checkIn"))), pqSignature);
        lastCheckIn[owner] = uint64(block.timestamp);
        emit CheckedIn(owner, uint64(block.timestamp));
    }

    /// @notice Owner turns down a pending request; the guardian stays a guardian.
    function reject(address owner, bytes32 id, uint64 deadline, bytes calldata pqSignature) external {
        Capsule storage c = _live(id);
        if (c.owner != owner) revert NotOwner(id);
        if (c.status != Status.Requested) revert WrongState(c.status);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("reject"), id)), pqSignature);
        c.status = Status.Armed;
        c.requestedAt = 0;
        c.requestedBy = address(0);
        emit RequestRejected(id, owner, uint64(block.timestamp));
    }

    /// @notice Owner releases now (for example, approving a pending request at once).
    function releaseNow(address owner, bytes32 id, uint64 deadline, bytes calldata pqSignature) external {
        Capsule storage c = _live(id);
        if (c.owner != owner) revert NotOwner(id);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("releaseNow"), id)), pqSignature);
        _release(id, c, "owner");
    }

    function cancel(address owner, bytes32 id, uint64 deadline, bytes calldata pqSignature) external {
        Capsule storage c = _live(id);
        if (c.owner != owner) revert NotOwner(id);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("cancel"), id)), pqSignature);
        c.status = Status.Cancelled;
        emit Cancelled(id, owner, uint64(block.timestamp));
    }

    // ---- guardians ---------------------------------------------------------------------------

    function request(address guardian, bytes32 id, uint64 deadline, bytes calldata pqSignature) external {
        Capsule storage c = _live(id);
        if (!isGuardian[id][guardian]) revert NotGuardian(id, guardian);
        if (c.mode != Mode.AfterWait) revert NotWaitMode(id);
        if (c.status != Status.Armed) revert WrongState(c.status);
        _authorise(guardian, deadline, keccak256(abi.encode(keccak256("request"), id)), pqSignature);
        c.status = Status.Requested;
        c.requestedAt = uint64(block.timestamp);
        c.requestedBy = guardian;
        emit ReleaseRequested(id, guardian, uint64(block.timestamp), uint64(block.timestamp) + c.waitSeconds);
    }

    // ---- anyone ------------------------------------------------------------------------------

    /// @notice Record a release whose time has come. Needs no authority: it only writes what is already true.
    /// It first checks that QoreChain's post-quantum precompiles answer. If they stopped (a governance change, an
    /// upgrade), owners could not sign the check-in or cancel that would stop a release, so the outage is recorded and
    /// nothing is released; once they answer again, releases still wait OUTAGE_GRACE after the last outage seen.
    function finalize(bytes32 id) external {
        Capsule storage c = _live(id);
        uint64 at = opensAt(id);
        if (at == 0 || block.timestamp < at) revert NotYet(at);
        if (gasleft() < FINALIZE_MIN_GAS) revert NeedsGas(FINALIZE_MIN_GAS);
        if (!_pqcAnswers(c.owner)) {
            pqcOutageAt = uint64(block.timestamp);
            emit PqcOutage(uint64(block.timestamp));
            return;
        }
        _release(
            id,
            c,
            c.mode == Mode.AtTime ? bytes32("time") : c.mode == Mode.AfterWait ? bytes32("wait") : bytes32("quiet")
        );
    }

    /// @notice Record that QoreChain's post-quantum precompiles are silent now, so releases wait OUTAGE_GRACE after they
    /// answer again. Anyone may call it, with no capsule due; it records only a real outage (a probe that fails with
    /// enough gas left), so an owner whose check-in is refused can make sure the outage counts.
    function noteOutage() external {
        if (gasleft() < FINALIZE_MIN_GAS) revert NeedsGas(FINALIZE_MIN_GAS);
        if (_pqcAnswers(address(this))) revert PqcAnswering();
        pqcOutageAt = uint64(block.timestamp);
        emit PqcOutage(uint64(block.timestamp));
    }

    // ---- internal ----------------------------------------------------------------------------

    function _live(bytes32 id) internal view returns (Capsule storage c) {
        c = _capsules[id];
        if (c.status == Status.None) revert NoCapsule(id);
        if (c.status != Status.Armed && c.status != Status.Requested) revert WrongState(c.status);
    }

    function _release(bytes32 id, Capsule storage c, bytes32 reason) internal {
        c.status = Status.Released;
        c.releasedAt = uint64(block.timestamp);
        emit Released(id, uint64(block.timestamp), reason);
    }

    function _checkGuardians(address owner, address[] calldata guardians, uint8 threshold) internal pure {
        if (guardians.length == 0 || guardians.length > MAX_GUARDIANS) revert BadPlan();
        if (threshold == 0 || threshold > guardians.length) revert BadPlan();
        for (uint256 i = 0; i < guardians.length; i++) {
            if (guardians[i] == address(0) || guardians[i] == owner) revert BadPlan();
            for (uint256 j = 0; j < i; j++) {
                if (guardians[j] == guardians[i]) revert BadPlan();
            }
        }
    }

    function _storeGuardians(bytes32 id, address[] calldata guardians) internal {
        for (uint256 i = 0; i < guardians.length; i++) {
            _guardians[id].push(guardians[i]);
            isGuardian[id][guardians[i]] = true;
        }
    }
}

