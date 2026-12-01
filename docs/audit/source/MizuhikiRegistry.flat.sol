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

// src/MizuhikiRegistry.sol

/// @title MizuhikiRegistry
/// @notice Public records of Mizuhiki: names, recipient cards, room epochs and roles, and publication
/// records (forms, products, passes). Every write is authorised by the acting account's ML-DSA-87 key
/// (see PqAuth) and carries a deadline; all state is mirrored in events for eth_getLogs. Proof anchors
/// live in AnchorBook, where every account keeps its own record (security review M2).
contract MizuhikiRegistry is PqAuth {
    // ---- names ----------------------------------------------------------------------------
    uint256 public constant MIN_NAME = 3;
    uint256 public constant MAX_NAME = 30;

    mapping(bytes32 => address) public ownerOfName; // keccak256(name) => owner
    mapping(address => bytes32) public primaryName; // owner => keccak256(name)
    mapping(address => bytes32) public cardHashOf;

    event NameClaimed(bytes32 indexed nameHash, address indexed owner, string name, bool primary);
    event NameReleased(bytes32 indexed nameHash, address indexed owner, string name);
    event PrimaryNameSet(address indexed owner, bytes32 indexed nameHash);
    event CardSet(address indexed owner, bytes32 cardHash);

    /// @dev Commit, wait, then reveal. The commitment hides the name, so a watcher of pending transactions
    /// cannot claim it first. The wait is for whoever sends the reveal: a relay that holds the reveal back
    /// and claims the name for itself must commit afresh and wait MIN_COMMIT_AGE, while the owner's older
    /// commitment is already usable, so the owner's own copy of the reveal lands first.
    uint64 public constant MIN_COMMIT_AGE = 2 minutes;
    uint64 public constant MAX_COMMIT_AGE = 1 days;
    mapping(bytes32 => uint64) public commitTime;

    event Committed(bytes32 indexed commitment, uint64 at);

    error InvalidName();
    error NoCommitment();
    error CommitmentTooNew(uint64 usableAt);
    error NameTaken(bytes32 nameHash);
    error NotNameOwner(bytes32 nameHash);

    // ---- rooms ----------------------------------------------------------------------------
    uint8 public constant ROLE_NONE = 0;
    uint8 public constant ROLE_MEMBER = 1;
    uint8 public constant ROLE_ADMIN = 2;
    uint8 public constant ROLE_OWNER = 3;

    struct Room {
        address owner;
        uint64 epoch;
        bytes32 membershipHash;
        bytes32 distributionHash;
        bool closed;
    }

    mapping(bytes32 => Room) public rooms;
    mapping(bytes32 => mapping(address => uint8)) public roleOf;

    event RoomCreated(bytes32 indexed roomId, address indexed owner, bytes32 membershipHash, bytes32 distributionHash);
    event RoomEpoch(
        bytes32 indexed roomId,
        uint64 indexed epoch,
        address indexed by,
        bytes32 membershipHash,
        bytes32 distributionHash,
        bytes32 reason
    );
    event RoomRole(bytes32 indexed roomId, address indexed member, uint8 role, address by);
    event RoomClosed(bytes32 indexed roomId, address indexed by);

    error RoomExists(bytes32 roomId);
    error NoRoom(bytes32 roomId);
    error NotRoomAdmin(bytes32 roomId, address account);
    error StaleEpoch(uint64 expected, uint64 given);
    /// @notice A room id starts with its creator's address, so nobody who learns an id first can take it.
    error BadId(bytes32 roomId);
    error BadRole();

    // ---- publications ---------------------------------------------------------------------
    event Published(address indexed owner, bytes32 indexed kind, bytes32 indexed id, bytes32 contentHash, bool active);

    // =======================================================================================
    // names
    // =======================================================================================

    /// @notice Lowercase a-z, 0-9, "." "_" "-", 3 to 30 bytes, starting and ending with a letter or digit.
    function isValidName(string memory name) public pure returns (bool) {
        bytes memory b = bytes(name);
        if (b.length < MIN_NAME || b.length > MAX_NAME) return false;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            bool alnum = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
            bool punct = c == 0x2e || c == 0x5f || c == 0x2d;
            if (!alnum && !punct) return false;
            if (punct && (i == 0 || i == b.length - 1)) return false;
        }
        return true;
    }

    /// @notice commitment = keccak256(abi.encode(name, owner, secret)). Anyone may submit it.
    /// @dev A live commitment keeps its time: re-submitting it (as a griefer might, just before the reveal)
    /// changes nothing. Only an unused or expired one is (re)recorded.
    function commit(bytes32 commitment) external {
        uint64 at = commitTime[commitment];
        if (at != 0 && block.timestamp <= uint256(at) + MAX_COMMIT_AGE) return;
        commitTime[commitment] = uint64(block.timestamp);
        emit Committed(commitment, uint64(block.timestamp));
    }

    function _consumeCommitment(string calldata name, address owner, bytes32 secret) internal {
        bytes32 c = keccak256(abi.encode(name, owner, secret));
        uint64 at = commitTime[c];
        if (at == 0 || block.timestamp > uint256(at) + MAX_COMMIT_AGE) revert NoCommitment();
        if (block.timestamp < uint256(at) + MIN_COMMIT_AGE) revert CommitmentTooNew(at + MIN_COMMIT_AGE);
        delete commitTime[c];
    }

    function claimName(
        address owner,
        string calldata name,
        bool makePrimary,
        bytes32 secret,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        if (!isValidName(name)) revert InvalidName();
        bytes32 h = keccak256(bytes(name));
        if (ownerOfName[h] != address(0)) revert NameTaken(h);
        _consumeCommitment(name, owner, secret);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("claimName"), h, makePrimary)), pqSignature);
        ownerOfName[h] = owner;
        bool primary = makePrimary || primaryName[owner] == bytes32(0);
        if (primary) primaryName[owner] = h;
        emit NameClaimed(h, owner, name, primary);
        if (primary) emit PrimaryNameSet(owner, h);
    }

    function releaseName(address owner, string calldata name, uint64 deadline, bytes calldata pqSignature) external {
        bytes32 h = keccak256(bytes(name));
        if (ownerOfName[h] != owner) revert NotNameOwner(h);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("releaseName"), h)), pqSignature);
        delete ownerOfName[h];
        if (primaryName[owner] == h) {
            delete primaryName[owner];
            emit PrimaryNameSet(owner, bytes32(0));
        }
        emit NameReleased(h, owner, name);
    }

    function setPrimaryName(address owner, string calldata name, uint64 deadline, bytes calldata pqSignature) external {
        bytes32 h = keccak256(bytes(name));
        if (ownerOfName[h] != owner) revert NotNameOwner(h);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("setPrimaryName"), h)), pqSignature);
        primaryName[owner] = h;
        emit PrimaryNameSet(owner, h);
    }

    function setCard(address owner, bytes32 cardHash, uint64 deadline, bytes calldata pqSignature) external {
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("setCard"), cardHash)), pqSignature);
        cardHashOf[owner] = cardHash;
        emit CardSet(owner, cardHash);
    }

    /// @notice Sign-up in one transaction: card plus first name.
    function register(
        address owner,
        string calldata name,
        bytes32 cardHash,
        bytes32 secret,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        if (!isValidName(name)) revert InvalidName();
        bytes32 h = keccak256(bytes(name));
        if (ownerOfName[h] != address(0)) revert NameTaken(h);
        _consumeCommitment(name, owner, secret);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("register"), h, cardHash)), pqSignature);
        ownerOfName[h] = owner;
        cardHashOf[owner] = cardHash;
        bool primary = primaryName[owner] == bytes32(0);
        if (primary) primaryName[owner] = h;
        emit CardSet(owner, cardHash);
        emit NameClaimed(h, owner, name, primary);
        if (primary) emit PrimaryNameSet(owner, h);
    }

    function resolve(string calldata name) external view returns (address owner, bytes32 cardHash) {
        owner = ownerOfName[keccak256(bytes(name))];
        cardHash = cardHashOf[owner];
    }

    // =======================================================================================
    // rooms
    // =======================================================================================

    function createRoom(
        address owner,
        bytes32 roomId,
        bytes32 membershipHash,
        bytes32 distributionHash,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        if (address(bytes20(roomId)) != owner) revert BadId(roomId);
        if (rooms[roomId].owner != address(0)) revert RoomExists(roomId);
        _authorise(
            owner,
            deadline,
            keccak256(abi.encode(keccak256("createRoom"), roomId, membershipHash, distributionHash)),
            pqSignature
        );
        rooms[roomId] = Room({
            owner: owner, epoch: 1, membershipHash: membershipHash, distributionHash: distributionHash, closed: false
        });
        roleOf[roomId][owner] = ROLE_OWNER;
        emit RoomCreated(roomId, owner, membershipHash, distributionHash);
        emit RoomRole(roomId, owner, ROLE_OWNER, owner);
        emit RoomEpoch(roomId, 1, owner, membershipHash, distributionHash, "created");
    }

    function _requireAdmin(bytes32 roomId, address actor) internal view returns (Room storage r) {
        r = rooms[roomId];
        if (r.owner == address(0) || r.closed) revert NoRoom(roomId);
        if (roleOf[roomId][actor] < ROLE_ADMIN) revert NotRoomAdmin(roomId, actor);
    }

    /// @notice Record a key rotation: `newEpoch` must be exactly the next epoch, so two admins
    /// racing cannot both win; the later one sees StaleEpoch and rebases.
    function rotateRoom(
        address actor,
        bytes32 roomId,
        uint64 newEpoch,
        bytes32 membershipHash,
        bytes32 distributionHash,
        bytes32 reason,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        Room storage r = _requireAdmin(roomId, actor);
        if (newEpoch != r.epoch + 1) revert StaleEpoch(r.epoch + 1, newEpoch);
        _authorise(
            actor,
            deadline,
            keccak256(abi.encode(keccak256("rotateRoom"), roomId, newEpoch, membershipHash, distributionHash, reason)),
            pqSignature
        );
        r.epoch = newEpoch;
        r.membershipHash = membershipHash;
        r.distributionHash = distributionHash;
        emit RoomEpoch(roomId, newEpoch, actor, membershipHash, distributionHash, reason);
    }

    /// @notice Set a member's role. Only the owner may grant or remove admin; the owner role
    /// moves only through transferRoom.
    function setRole(
        address actor,
        bytes32 roomId,
        address member,
        uint8 role,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        Room storage r = _requireAdmin(roomId, actor);
        if (role > ROLE_ADMIN || member == r.owner) revert BadRole();
        uint8 current = roleOf[roomId][member];
        if ((role == ROLE_ADMIN || current == ROLE_ADMIN) && actor != r.owner) revert NotRoomAdmin(roomId, actor);
        _authorise(actor, deadline, keccak256(abi.encode(keccak256("setRole"), roomId, member, role)), pqSignature);
        roleOf[roomId][member] = role;
        emit RoomRole(roomId, member, role, actor);
    }

    function transferRoom(address owner, bytes32 roomId, address newOwner, uint64 deadline, bytes calldata pqSignature)
        external
    {
        Room storage r = rooms[roomId];
        if (r.owner == address(0) || r.closed) revert NoRoom(roomId);
        if (r.owner != owner) revert NotRoomAdmin(roomId, owner);
        if (newOwner == address(0) || newOwner == owner) revert BadRole();
        // The new owner must be able to act: a typo or an account without a post-quantum key would lock the room.
        _pqKey(newOwner);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("transferRoom"), roomId, newOwner)), pqSignature);
        r.owner = newOwner;
        roleOf[roomId][newOwner] = ROLE_OWNER;
        roleOf[roomId][owner] = ROLE_ADMIN;
        emit RoomRole(roomId, newOwner, ROLE_OWNER, owner);
        emit RoomRole(roomId, owner, ROLE_ADMIN, owner);
    }

    function closeRoom(address owner, bytes32 roomId, uint64 deadline, bytes calldata pqSignature) external {
        Room storage r = rooms[roomId];
        if (r.owner == address(0) || r.closed) revert NoRoom(roomId);
        if (r.owner != owner) revert NotRoomAdmin(roomId, owner);
        _authorise(owner, deadline, keccak256(abi.encode(keccak256("closeRoom"), roomId)), pqSignature);
        r.closed = true;
        emit RoomClosed(roomId, owner);
    }

    // =======================================================================================
    // publications: forms, products, passes, invoices (hash only)
    // =======================================================================================

    function publish(
        address owner,
        bytes32 kind,
        bytes32 id,
        bytes32 contentHash,
        bool active,
        uint64 deadline,
        bytes calldata pqSignature
    ) external {
        _authorise(
            owner, deadline, keccak256(abi.encode(keccak256("publish"), kind, id, contentHash, active)), pqSignature
        );
        emit Published(owner, kind, id, contentHash, active);
    }
}

