// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {KeyStatusStandIn, PqFixture, RealVerifyStandIn, VerifyStandIn} from "./PqStandIn.sol";

abstract contract Base is Test {
    KeyStatusStandIn internal status = KeyStatusStandIn(address(0x0A02));
    VerifyStandIn internal verifier = VerifyStandIn(address(0x0A01));

    /// 2026-11-30 00:00 UTC: a realistic clock, so deadlines and waits are real numbers.
    uint64 internal constant T0 = 1_796_083_200;
    /// How long the app signs an action for (packages/chain: SIGNED_ACTION_SECONDS).
    uint64 internal constant VALID = 10 minutes;
    /// What every key signs before the digest (PqAuth.SIGNED_PREFIX; test_the_signed_prefix checks they agree).
    bytes internal constant PREFIX = "Mizuhiki signed action v2\n";

    /// True under FOUNDRY_PROFILE=realsig: every key and signature is real ML-DSA-87.
    bool internal real;
    mapping(address => bytes32) internal seedOf;
    mapping(address => bytes) internal keyOf;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal dave = makeAddr("dave");
    address internal relayer = makeAddr("relayer");

    function setUp() public virtual {
        real = keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default")))) == keccak256("realsig");
        vm.warp(T0);
        vm.etch(address(0x0A02), type(KeyStatusStandIn).runtimeCode);
        vm.etch(address(0x0A01), real ? type(RealVerifyStandIn).runtimeCode : type(VerifyStandIn).runtimeCode);
        _key(alice);
        _key(bob);
        _key(carol);
        _key(dave);
    }

    /// Give `a` an ML-DSA-87 key, registered on "QoreChain" with proof of possession.
    function _key(address a) internal {
        bytes32 seed = keccak256(abi.encode("mzk:test:seed", a));
        bytes memory key = real ? PqFixture.realKey(seed) : PqFixture.quickKey(seed);
        seedOf[a] = seed;
        keyOf[a] = key;
        status.set(a, key, true, true);
        if (!real) verifier.setSeed(key, seed);
    }

    /// `who` signs an action digest with their own key (the signed bytes: PREFIX ++ digest).
    function _signBytes(address who, bytes32 digest) internal returns (bytes memory) {
        bytes memory m = bytes.concat(PREFIX, digest);
        return real ? PqFixture.realSig(seedOf[who], m) : PqFixture.quickSig(seedOf[who], m);
    }

    function _deadline() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp()) + VALID;
    }

    /// A room id bound to its creator, as the app makes them: the creator's address, then 12 bytes of its own.
    function _roomId(address creator, string memory tag) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(creator)) << 96 | uint256(uint96(uint256(keccak256(bytes(tag))))));
    }

    /// A capsule id bound to its owner, as the app makes them: the owner's address, then 12 bytes of its own.
    function _capsuleId(address owner, string memory tag) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(owner)) << 96 | uint256(uint96(uint256(keccak256(bytes(tag))))));
    }

    /// `signer`'s signature over its next action on `c`, valid until `deadline`.
    function _sig(PqAuth c, address signer, uint64 deadline, bytes32 actionHash) internal returns (bytes memory) {
        return _signBytes(signer, c.actionDigest(signer, deadline, actionHash));
    }

    /// `attacker` signs `victim`'s action with the attacker's own key.
    function _forged(PqAuth c, address victim, uint64 deadline, bytes32 actionHash, address attacker)
        internal
        returns (bytes memory)
    {
        return _signBytes(attacker, c.actionDigest(victim, deadline, actionHash));
    }
}
