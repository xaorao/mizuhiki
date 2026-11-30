// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @dev Test stand-ins for QoreChain's PQC precompiles, which the local EVM does not have. They keep the real ABI and
/// the real sizes (a 2,592-byte ML-DSA-87 key, a 4,627-byte signature).
///
/// Quick mode (the default profile): a "signature" is a 4,627-byte stretch of keccak256(seed, message) for a per-key
/// seed only the test account knows, so a wrong signer, a changed message, a changed byte or a replay fail as they do
/// with ML-DSA-87. Real mode (FOUNDRY_PROFILE=realsig): keys and signatures are real ML-DSA-87, made and checked by
/// packages/chain/test/ffi/mldsa.mjs with the QoreSign functions the app uses. The deployed contracts are tested with
/// real keys against the real precompiles on QoreChain testnet (tests/testnet).
library PqFixture {
    Vm internal constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    string internal constant HELPER = "../packages/chain/test/ffi/mldsa.mjs";
    uint256 internal constant KEY_BYTES = 2592;
    uint256 internal constant SIG_BYTES = 4627;

    /// `n` bytes of keccak256(tag, x, i) for i = 0, 1, 2...
    function stretch(bytes32 tag, bytes32 x, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i = 0; i * 32 < n; i++) {
            bytes32 w = keccak256(abi.encode(tag, x, i));
            for (uint256 j = 0; j < 32 && i * 32 + j < n; j++) {
                out[i * 32 + j] = w[j];
            }
        }
    }

    function quickKey(bytes32 seed) internal pure returns (bytes memory) {
        return stretch("mzk:test:key", seed, KEY_BYTES);
    }

    function quickSig(bytes32 seed, bytes memory message) internal pure returns (bytes memory) {
        return stretch("mzk:test:sig", keccak256(abi.encodePacked(seed, message)), SIG_BYTES);
    }

    function _ffi(string[] memory cmd) private returns (bytes memory) {
        Vm.FfiResult memory r = VM.tryFfi(cmd);
        require(r.exitCode == 0, string(r.stderr));
        return r.stdout;
    }

    function realKey(bytes32 seed) internal returns (bytes memory) {
        string[] memory c = new string[](4);
        (c[0], c[1], c[2], c[3]) = ("node", HELPER, "keygen", VM.toString(seed));
        bytes memory key = abi.decode(_ffi(c), (bytes));
        require(key.length == KEY_BYTES, "not an ML-DSA-87 key");
        return key;
    }

    function realSig(bytes32 seed, bytes memory message) internal returns (bytes memory) {
        string[] memory c = new string[](5);
        (c[0], c[1], c[2], c[3], c[4]) = ("node", HELPER, "sign", VM.toString(seed), VM.toString(message));
        bytes memory sig = abi.decode(_ffi(c), (bytes));
        require(sig.length == SIG_BYTES, "not an ML-DSA-87 signature");
        return sig;
    }

    function realVerify(bytes memory key, bytes memory sig, bytes memory message) internal returns (bool) {
        string[] memory c = new string[](6);
        (c[0], c[1], c[2], c[3], c[4], c[5]) =
        ("node", HELPER, "verify", VM.toString(key), VM.toString(sig), VM.toString(message));
        return abi.decode(_ffi(c), (bool));
    }
}

/// pqcKeyStatus(address) -> (bool registered, uint8 algorithm, bytes publicKey, bool possessionProven)
contract KeyStatusStandIn {
    struct Entry {
        bool registered;
        bool proven;
        uint8 alg;
        bytes key;
    }

    mapping(address => Entry) internal entries;

    function set(address a, bytes calldata key, bool registered, bool proven) external {
        entries[a] = Entry(registered, proven, registered ? 1 : 0, key);
    }

    function setAlgorithm(address a, uint8 alg) external {
        entries[a].alg = alg;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        address a = abi.decode(data[4:], (address));
        Entry storage e = entries[a];
        return abi.encode(e.registered, e.alg, e.key, e.proven);
    }
}

/// pqcVerify(bytes publicKey, bytes signature, bytes message) -> bool, quick mode.
contract VerifyStandIn {
    mapping(bytes32 => bytes32) internal seedOf;

    function setSeed(bytes calldata key, bytes32 seed) external {
        seedOf[keccak256(key)] = seed;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        (bytes memory key, bytes memory sig, bytes memory message) = abi.decode(data[4:], (bytes, bytes, bytes));
        bytes32 s = seedOf[keccak256(key)];
        bool ok = s != bytes32(0) && keccak256(sig) == keccak256(PqFixture.quickSig(s, message));
        return abi.encode(ok);
    }
}

/// pqcVerify, real mode: every call is a real ML-DSA-87 verification.
contract RealVerifyStandIn {
    fallback(bytes calldata data) external returns (bytes memory) {
        (bytes memory key, bytes memory sig, bytes memory message) = abi.decode(data[4:], (bytes, bytes, bytes));
        return abi.encode(PqFixture.realVerify(key, sig, message));
    }
}
