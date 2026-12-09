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

// src/RecoveryVault.sol

/// @title RecoveryVault
/// @notice The spare key's wait and veto, kept by QoreChain instead of by Mizuhiki's server. An owner names the
/// contacts who each hold a sealed piece of the recovery phrase and how many pieces rebuild it. Someone recovering on a
/// new device opens an attempt bound to that device's one-time key; each contact approves it with their own ML-DSA-87
/// signature after comparing six words with the owner; when enough have approved, a fixed 48-hour wait starts. Until it
/// ends the owner can stop the attempt with one signed veto. After it, anyone may record the release, and only then do
/// the contacts' devices seal their pieces to the one-time key: the wait and the veto no longer depend on a server.
/// @dev Contacts' devices read the stored status Released on two nodes before handing anything over (the CapsuleVault
/// pattern). Changing the contacts (a new version) ends every attempt made under the old ones. As in CapsuleVault, a
/// release is not recorded while QoreChain's post-quantum precompiles are silent (an owner could not sign a veto), and
/// releases then wait OUTAGE_GRACE after the last outage seen.
contract RecoveryVault is PqAuth {
    /// @notice The wait between the last needed approval and the release.
    uint64 public constant WAIT = 48 hours;
    /// @notice An attempt that has not gathered its approvals by then is over.
    uint64 public constant ATTEMPT_LIFE = 7 days;
    uint8 public constant MAX_CONTACTS = 10;
    uint256 public constant FINALIZE_MIN_GAS = 120_000;
    uint64 public constant OUTAGE_GRACE = 1 days;

    enum Status {
        None,
        Open,
        Waiting,
        Released,
        Vetoed
    }

    struct Setup {
        uint32 version;
        uint8 threshold;
        address[] contacts;
    }

    struct Attempt {
        address owner;
        Status status;
        uint32 version;
        uint8 approvals;
        uint64 openedAt;
        uint64 waitFrom;
        uint64 releasedAt;
        bytes32 keyHash;
    }

    mapping(address => Setup) internal _setups;
    mapping(address => mapping(uint32 => mapping(address => bool))) public isContact;
    mapping(bytes32 => Attempt) internal _attempts;
    mapping(bytes32 => mapping(address => bool)) public approved;
    uint64 public pqcOutageAt;

    event ContactsSet(address indexed owner, uint32 version, address[] contacts, uint8 threshold);
    event AttemptOpened(bytes32 indexed id, address indexed owner, bytes32 keyHash, uint32 version, uint64 at);
    event Approved(bytes32 indexed id, address indexed contact, uint8 approvals, uint64 at);
    event WaitStarted(bytes32 indexed id, uint64 at, uint64 releasesAt);
    event Vetoed(bytes32 indexed id, address indexed owner, uint64 at);
    event Released(bytes32 indexed id, uint64 at);
    event PqcOutage(uint64 at);

    error BadSetup();
    error NoContacts(address owner);
    error AttemptExists(bytes32 id);
    error NoAttempt(bytes32 id);
    error WrongState(Status status);
    error NotContact(address account);
    error NotOwner(address account);
    error AlreadyApproved(address contact);
    error Superseded(uint32 attemptVersion, uint32 current);
    error AttemptOver(uint64 endedAt);
    error NotYet(uint64 at);
    error NeedsGas(uint256 minimum);
    error PqcAnswering();

    // ---- views ------------------------------------------------------------------------------

    function setupOf(address owner) external view returns (Setup memory) {
        return _setups[owner];
    }

    function attempt(bytes32 id) external view returns (Attempt memory) {
        return _attempts[id];
    }

    /// @notice The id of an attempt for `owner` bound to a device's one-time key.
    function idOf(address owner, bytes32 keyHash) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, keyHash));
    }

    /// @notice When the attempt may be released if nothing changes (0: no wait running, or the contacts changed since
    /// it was opened, which ends it); never earlier than
    /// OUTAGE_GRACE after the last outage of the post-quantum precompiles.
    function releasesAt(bytes32 id) public view returns (uint64) {
        Attempt storage a = _attempts[id];
        if (a.status != Status.Waiting || a.version != _setups[a.owner].version) return 0;
        uint64 at = a.waitFrom + WAIT;
        uint64 graceEnd = pqcOutageAt == 0 ? 0 : pqcOutageAt + OUTAGE_GRACE;
        return at < graceEnd ? graceEnd : at;
    }

    // ---- owner ------------------------------------------------------------------------------

    /// @notice Name the contacts and the threshold, as a new version (each re-split of the pieces is one). Signed by
    /// the owner. Attempts made under an earlier version end.
    function setContacts(
        address owner,
        uint32 version,
        address[] calldata contacts,
        uint8 threshold,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        Setup storage s = _setups[owner];
        if (version <= s.version) revert BadSetup();
        if (contacts.length == 0 || contacts.length > MAX_CONTACTS) revert BadSetup();
        if (threshold == 0 || threshold > contacts.length) revert BadSetup();
        for (uint256 i = 0; i < contacts.length; i++) {
            if (contacts[i] == address(0) || contacts[i] == owner) revert BadSetup();
            for (uint256 j = 0; j < i; j++) {
                if (contacts[j] == contacts[i]) revert BadSetup();
            }
        }
        _authorise(
            owner, deadline, keccak256(abi.encode(keccak256("setContacts"), version, contacts, threshold)), pqSignature
        );
        s.version = version;
        s.threshold = threshold;
        delete s.contacts;
        for (uint256 i = 0; i < contacts.length; i++) {
            s.contacts.push(contacts[i]);
            isContact[owner][version][contacts[i]] = true;
        }
        emit ContactsSet(owner, version, contacts, threshold);
    }

    /// @notice "It wasn't me": the owner stops an attempt before it is released. The owner is named in the call, as
    /// every signer is, so a relay can tell whose action it carries.
    function veto(bytes32 id, address owner, uint64 deadline, bytes calldata pqSignature) external {
        Attempt storage a = _attempts[id];
        if (a.status == Status.None) revert NoAttempt(id);
        if (owner != a.owner) revert NotOwner(owner);
        if (a.status != Status.Open && a.status != Status.Waiting) revert WrongState(a.status);
        _authorise(a.owner, deadline, keccak256(abi.encode(keccak256("veto"), id)), pqSignature);
        a.status = Status.Vetoed;
        emit Vetoed(id, a.owner, uint64(block.timestamp));
    }

    // ---- recovering device and contacts -------------------------------------------------------

    /// @notice Open an attempt for `owner`, bound to the new device's one-time key (its hash). Needs no signature: it
    /// gives nobody anything until the owner's contacts approve it and the wait passes without a veto.
    function open(address owner, bytes32 keyHash) external returns (bytes32 id) {
        Setup storage s = _setups[owner];
        if (s.version == 0) revert NoContacts(owner);
        if (keyHash == bytes32(0)) revert BadSetup();
        id = idOf(owner, keyHash);
        if (_attempts[id].status != Status.None) revert AttemptExists(id);
        _attempts[id] = Attempt({
            owner: owner,
            status: Status.Open,
            version: s.version,
            approvals: 0,
            openedAt: uint64(block.timestamp),
            waitFrom: 0,
            releasedAt: 0,
            keyHash: keyHash
        });
        emit AttemptOpened(id, owner, keyHash, s.version, uint64(block.timestamp));
    }

    /// @notice A contact approves the attempt, signed with their own key, after comparing the device's six words with
    /// the owner. The approval that reaches the threshold starts the wait.
    function approve(bytes32 id, address contact, uint64 deadline, bytes calldata pqSignature) external {
        Attempt storage a = _attempts[id];
        if (a.status == Status.None) revert NoAttempt(id);
        if (a.status != Status.Open) revert WrongState(a.status);
        Setup storage s = _setups[a.owner];
        if (a.version != s.version) revert Superseded(a.version, s.version);
        if (block.timestamp > a.openedAt + ATTEMPT_LIFE) revert AttemptOver(a.openedAt + ATTEMPT_LIFE);
        if (!isContact[a.owner][a.version][contact]) revert NotContact(contact);
        if (approved[id][contact]) revert AlreadyApproved(contact);
        _authorise(contact, deadline, keccak256(abi.encode(keccak256("approve"), id, a.keyHash)), pqSignature);
        approved[id][contact] = true;
        a.approvals += 1;
        emit Approved(id, contact, a.approvals, uint64(block.timestamp));
        if (a.approvals >= s.threshold) {
            a.status = Status.Waiting;
            a.waitFrom = uint64(block.timestamp);
            emit WaitStarted(id, uint64(block.timestamp), uint64(block.timestamp) + WAIT);
        }
    }

    /// @notice Record a release whose wait has passed without a veto, under the owner's current contacts. Anyone may
    /// call it. Not while QoreChain's post-quantum precompiles are silent (the owner could not sign a veto): the outage
    /// is recorded instead and releases wait OUTAGE_GRACE after it.
    function finalize(bytes32 id) external {
        Attempt storage a = _attempts[id];
        if (a.status == Status.None) revert NoAttempt(id);
        if (a.status != Status.Waiting) revert WrongState(a.status);
        uint32 current = _setups[a.owner].version;
        if (a.version != current) revert Superseded(a.version, current);
        uint64 at = releasesAt(id);
        if (block.timestamp < at) revert NotYet(at);
        if (gasleft() < FINALIZE_MIN_GAS) revert NeedsGas(FINALIZE_MIN_GAS);
        if (!_pqcAnswers(a.owner)) {
            pqcOutageAt = uint64(block.timestamp);
            emit PqcOutage(uint64(block.timestamp));
            return;
        }
        a.status = Status.Released;
        a.releasedAt = uint64(block.timestamp);
        emit Released(id, uint64(block.timestamp));
    }

    /// @notice Record that the post-quantum precompiles are silent now (see finalize). Anyone may call it.
    function noteOutage() external {
        if (gasleft() < FINALIZE_MIN_GAS) revert NeedsGas(FINALIZE_MIN_GAS);
        if (_pqcAnswers(address(this))) revert PqcAnswering();
        pqcOutageAt = uint64(block.timestamp);
        emit PqcOutage(uint64(block.timestamp));
    }
}
