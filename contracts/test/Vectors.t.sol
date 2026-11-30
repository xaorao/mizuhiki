// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {MizuhikiRegistry} from "../src/MizuhikiRegistry.sol";
import {CapsuleVault} from "../src/CapsuleVault.sol";
import {AnchorBook} from "../src/AnchorBook.sol";

/// pqcVerify for the vector replay, quick mode: accepts exactly the digest the vector says the app signed, so a call
/// lands only if the contract computed that same digest from the call. (FOUNDRY_PROFILE=realsig checks the app's real
/// ML-DSA-87 signature in the vector instead.)
contract VectorVerifyStandIn {
    bytes32 internal expected;

    function expect(bytes32 digest) external {
        expected = digest;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        (,, bytes memory message) = abi.decode(data[4:], (bytes, bytes, bytes));
        bytes memory want = bytes.concat("Mizuhiki signed action v2\n", expected);
        return abi.encode(expected != bytes32(0) && keccak256(message) == keccak256(want));
    }
}

/// Replays contracts/test/vectors/actions.json, which packages/chain writes with the app's own code (action hashes,
/// digests, call data, real ML-DSA-87 signatures, the name rule): every signed function of every contract, in a
/// sequence that lands. Each call must compute the app's digest and be accepted.
contract VectorsTest is Base {
    string internal json;

    function setUp() public override {
        super.setUp();
        json = vm.readFile("test/vectors/actions.json");
    }

    function _at(string memory key) internal view returns (address) {
        return vm.parseJsonAddress(json, key);
    }

    function _step(uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".steps[", vm.toString(i), "].", field);
    }

    function test_vectors_were_made_for_these_contracts() public {
        assertEq(vm.parseJsonBytes32(json, ".domain"), new MizuhikiRegistry().DOMAIN());
        assertEq(vm.parseJsonUint(json, ".chainId"), 9800);
        assertLe(vm.parseJsonUint(json, ".signedActionSeconds"), new AnchorBook().MAX_VALIDITY());
    }

    function test_every_vector_lands_with_the_apps_digest() public {
        vm.chainId(vm.parseJsonUint(json, ".chainId"));
        address registry = _at(".contracts.registry");
        address vault = _at(".contracts.vault");
        address book = _at(".contracts.anchorBook");
        vm.etch(registry, address(new MizuhikiRegistry()).code);
        vm.etch(vault, address(new CapsuleVault()).code);
        vm.etch(book, address(new AnchorBook()).code);
        for (uint256 i = 0; i < 4; i++) {
            string memory a = string.concat(".accounts[", vm.toString(i), "].");
            status.set(_at(string.concat(a, "evm")), vm.parseJsonBytes(json, string.concat(a, "publicKey")), true, true);
        }
        VectorVerifyStandIn verify = VectorVerifyStandIn(address(0x0A01));
        if (!real) vm.etch(address(0x0A01), type(VectorVerifyStandIn).runtimeCode);

        uint256 n;
        for (; vm.keyExistsJson(json, string.concat(".steps[", vm.toString(n), "]")); n++) {
            string memory what = vm.parseJsonString(json, _step(n, "what"));
            string memory kind = vm.parseJsonString(json, _step(n, "contract"));
            address to = keccak256(bytes(kind)) == keccak256("registry")
                ? registry
                : keccak256(bytes(kind)) == keccak256("vault") ? vault : book;
            vm.warp(vm.parseJsonUint(json, _step(n, "time")));
            if (vm.keyExistsJson(json, _step(n, "digest"))) {
                bytes32 digest = vm.parseJsonBytes32(json, _step(n, "digest"));
                bytes32 computed = PqAuth(to)
                    .actionDigest(
                        vm.parseJsonAddress(json, _step(n, "signer")),
                        uint64(vm.parseJsonUint(json, _step(n, "deadline"))),
                        vm.parseJsonBytes32(json, _step(n, "actionHash"))
                    );
                assertEq(computed, digest, string.concat(what, ": the contract's digest differs from the app's"));
                if (!real) verify.expect(digest);
            }
            (bool ok,) = to.call(vm.parseJsonBytes(json, _step(n, "data")));
            assertTrue(ok, string.concat(what, ": the contract refused the app's call"));
        }
        assertEq(n, 26, "every step was replayed");

        // The end state the sequence leads to.
        MizuhikiRegistry r = MizuhikiRegistry(registry);
        (address owner,) = r.resolve("aria");
        assertEq(owner, _at(".accounts[0].evm"));
        assertEq(r.primaryName(owner), keccak256("aria"));
        (address released,) = r.resolve("aria.studio");
        assertEq(released, address(0));
        (,,,, bool closed) = r.rooms(_roomId(_at(".accounts[0].evm"), "mzk:vectors:room"));
        assertTrue(closed);
        (CapsuleVault.Capsule memory c,) =
            CapsuleVault(vault).capsule(_capsuleId(_at(".accounts[0].evm"), "mzk:vectors:capsule"));
        assertEq(uint8(c.status), uint8(CapsuleVault.Status.Released));
        assertEq(AnchorBook(book).anchorCount(keccak256("mzk:vectors:document")), 2);
    }

    /// The name rule as the app states it (core NAME_RE) and as the registry enforces it agree on every case listed.
    function test_the_name_rule_matches_the_app() public {
        MizuhikiRegistry r = new MizuhikiRegistry();
        uint256 i;
        for (; vm.keyExistsJson(json, string.concat(".names[", vm.toString(i), "]")); i++) {
            string memory base = string.concat(".names[", vm.toString(i), "].");
            string memory name = vm.parseJsonString(json, string.concat(base, "name"));
            assertEq(r.isValidName(name), vm.parseJsonBool(json, string.concat(base, "valid")), name);
        }
        assertEq(i, 32);
    }
}
