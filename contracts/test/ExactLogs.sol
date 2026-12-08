// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.sol";

/// The exact-log helpers EventsTest uses, shared by the ShopEscrow and RecoveryVault event tests: the logs recorded
/// since the last vm.recordLogs() are exactly the ones expected, in order, all from one emitter, with every topic and
/// every data byte equal. The indexer and the apps read these logs alone, so a missing, extra or wrong event is a
/// wrong page for everyone.
abstract contract ExactLogs is Base {
    struct Want {
        bytes32[] topics;
        bytes data;
    }

    function _t(bytes32 a) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](1);
        t[0] = a;
    }

    function _t(bytes32 a, bytes32 b) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](2);
        (t[0], t[1]) = (a, b);
    }

    function _t(bytes32 a, bytes32 b, bytes32 c) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](3);
        (t[0], t[1], t[2]) = (a, b, c);
    }

    function _t(bytes32 a, bytes32 b, bytes32 c, bytes32 e) internal pure returns (bytes32[] memory t) {
        t = new bytes32[](4);
        (t[0], t[1], t[2], t[3]) = (a, b, c, e);
    }

    function _a(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// The logs since the last recordLogs are exactly `want`, in order, all from `emitter`.
    function _exactly(address emitter, Want[] memory want) internal {
        Vm.Log[] memory got = vm.getRecordedLogs();
        assertEq(got.length, want.length, "number of events");
        for (uint256 i = 0; i < want.length && i < got.length; i++) {
            assertEq(got[i].emitter, emitter, "emitter");
            assertEq(got[i].topics.length, want[i].topics.length, "topic count");
            for (uint256 j = 0; j < want[i].topics.length && j < got[i].topics.length; j++) {
                assertEq(got[i].topics[j], want[i].topics[j], "topic");
            }
            assertEq(got[i].data, want[i].data, "data");
        }
    }

    function _one(Want memory w) internal pure returns (Want[] memory out) {
        out = new Want[](1);
        out[0] = w;
    }

    function _two(Want memory a, Want memory b) internal pure returns (Want[] memory out) {
        out = new Want[](2);
        (out[0], out[1]) = (a, b);
    }
}
