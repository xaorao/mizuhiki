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

// src/AnchorBook.sol

/// @title AnchorBook
/// @notice Proof that a document existed, without revealing it: an account records a document's
/// fingerprint, authorised by its ML-DSA-87 key on QoreChain. Every account keeps its own record for
/// a fingerprint, so nobody can block or take over anyone else's (security review M2: in the first
/// version one anchor per fingerprint won, and anyone who learned a fingerprint could anchor it first
/// and make the author's own anchor fail). A record proves the account had the document at that time;
/// it does not prove who wrote it, and the product says so.
contract AnchorBook is PqAuth {
    struct Anchor {
        uint64 at;
        uint64 blockNumber;
        bytes32 kind;
    }

    mapping(bytes32 => mapping(address => Anchor)) internal _anchors;
    mapping(bytes32 => address[]) internal _anchorers;

    error AlreadyAnchored(bytes32 contentHash, address by);

    event Anchored(bytes32 indexed contentHash, address indexed by, bytes32 indexed kind, uint64 at);

    /// @notice Record that `by` had the document with this fingerprint now. Anyone may relay it;
    /// the authority is `by`'s ML-DSA signature over the action, its current nonce and a deadline.
    function anchor(address by, bytes32 contentHash, bytes32 kind, uint64 deadline, bytes calldata pqSignature)
        external
    {
        if (_anchors[contentHash][by].at != 0) revert AlreadyAnchored(contentHash, by);
        _authorise(by, deadline, keccak256(abi.encode(keccak256("anchor"), contentHash, kind)), pqSignature);
        _anchors[contentHash][by] = Anchor({at: uint64(block.timestamp), blockNumber: uint64(block.number), kind: kind});
        _anchorers[contentHash].push(by);
        emit Anchored(contentHash, by, kind, uint64(block.timestamp));
    }

    /// @notice One account's record for a fingerprint (at == 0: none).
    function anchorOf(bytes32 contentHash, address by)
        external
        view
        returns (uint64 at, uint64 blockNumber, bytes32 kind)
    {
        Anchor memory a = _anchors[contentHash][by];
        return (a.at, a.blockNumber, a.kind);
    }

    /// @notice How many accounts recorded this fingerprint.
    function anchorCount(bytes32 contentHash) external view returns (uint256) {
        return _anchorers[contentHash].length;
    }

    /// @notice Records in the order they were made, one page at a time (`offset`, at most `limit`).
    function anchorsOf(bytes32 contentHash, uint256 offset, uint256 limit)
        external
        view
        returns (address[] memory by, uint64[] memory at, uint64[] memory blockNumber, bytes32[] memory kind)
    {
        address[] storage all = _anchorers[contentHash];
        uint256 end = offset >= all.length ? offset : (all.length - offset < limit ? all.length : offset + limit);
        uint256 n = end - offset;
        by = new address[](n);
        at = new uint64[](n);
        blockNumber = new uint64[](n);
        kind = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            address a = all[offset + i];
            Anchor memory r = _anchors[contentHash][a];
            (by[i], at[i], blockNumber[i], kind[i]) = (a, r.at, r.blockNumber, r.kind);
        }
    }
}

