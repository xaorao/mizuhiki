// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {MizuhikiRegistry} from "../src/MizuhikiRegistry.sol";
import {CapsuleVault} from "../src/CapsuleVault.sol";
import {AnchorBook} from "../src/AnchorBook.sol";

/// Every signed function of every contract, the same five ways: signed by another account's key, signed for another
/// action, expired, the honest call (which lands and moves only the signer's nonce), and that same call again. Written
/// as one table so no function can be left out (mutation testing found a reject and a cancel whose signature check
/// could be removed without any test noticing; this closes that class).
contract AuthorityTest is Base {
    MizuhikiRegistry internal reg;
    CapsuleVault internal v;
    AnchorBook internal book;
    bytes32 internal constant SECRET = keccak256("s");
    bytes32 internal ROOM;
    bytes32 internal CAP;

    struct Case {
        string what;
        PqAuth target;
        address signer;
        bytes32 action;
        /// The call with a given deadline and signature.
        function(uint64, bytes memory) internal returns (bytes memory) call;
        /// Another action the same signer could sign, which must not authorise this call.
        bytes32 other;
    }

    function setUp() public override {
        super.setUp();
        ROOM = _roomId(alice, "room");
        reg = new MizuhikiRegistry();
        v = new CapsuleVault();
        book = new AnchorBook();
        CAP = _capsuleId(alice, "cap");
    }

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    // ---- the five checks -------------------------------------------------------------------

    function _check(Case memory c) internal {
        uint64 d = _deadline();
        address forger = c.signer == bob ? carol : bob;
        bytes memory forged = _forged(c.target, c.signer, d, c.action, forger);
        bytes memory wrongAction = _sig(c.target, c.signer, d, c.other);
        bytes memory expired = _sig(c.target, c.signer, _now() - 1, c.action);
        bytes memory far = _sig(c.target, c.signer, _now() + c.target.MAX_VALIDITY() + 1, c.action);
        bytes memory good = _sig(c.target, c.signer, d, c.action);
        uint256 nonce = c.target.nonceOf(c.signer);
        uint256 forgerNonce = c.target.nonceOf(forger);

        _refused(c, c.call(d, forged), abi.encodeWithSelector(PqAuth.BadSignature.selector, c.signer), "forged");
        _refused(c, c.call(d, wrongAction), abi.encodeWithSelector(PqAuth.BadSignature.selector, c.signer), "other");
        _refused(c, c.call(_now() - 1, expired), abi.encodeWithSelector(PqAuth.Expired.selector, _now() - 1), "expired");
        _refused(
            c,
            c.call(_now() + c.target.MAX_VALIDITY() + 1, far),
            abi.encodeWithSelector(
                PqAuth.DeadlineTooFar.selector, _now() + c.target.MAX_VALIDITY() + 1, _now() + c.target.MAX_VALIDITY()
            ),
            "too far"
        );
        assertEq(c.target.nonceOf(c.signer), nonce, string.concat(c.what, ": a refused call moved the nonce"));

        vm.prank(relayer);
        (bool ok, bytes memory ret) = address(c.target).call(c.call(d, good));
        assertTrue(ok, string.concat(c.what, ": the honest call was refused: ", vm.toString(ret)));
        assertEq(c.target.nonceOf(c.signer), nonce + 1, string.concat(c.what, ": the nonce did not move by one"));
        assertEq(c.target.nonceOf(forger), forgerNonce, string.concat(c.what, ": another account's nonce moved"));
        assertEq(c.target.nonceOf(relayer), 0, string.concat(c.what, ": the sender gained a nonce"));

        (ok,) = address(c.target).call(c.call(d, good));
        assertFalse(ok, string.concat(c.what, ": the same signed call landed twice"));
    }

    function _refused(Case memory c, bytes memory data, bytes memory err, string memory how) internal {
        (bool ok, bytes memory ret) = address(c.target).call(data);
        assertFalse(ok, string.concat(c.what, ": a ", how, " signature was accepted"));
        assertEq(ret, err, string.concat(c.what, ": a ", how, " signature was refused for another reason"));
    }

    // ---- registry --------------------------------------------------------------------------

    function _commit(string memory name, address owner) internal {
        reg.commit(keccak256(abi.encode(name, owner, SECRET)));
        vm.warp(_now() + reg.MIN_COMMIT_AGE());
    }

    function _register(address owner, string memory name) internal {
        _commit(name, owner);
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("register"), keccak256(bytes(name)), bytes32("card")));
        reg.register(owner, name, "card", SECRET, d, _sig(reg, owner, d, a));
    }

    function _room() internal {
        uint64 d = _deadline();
        bytes32 a = keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m"), bytes32("d")));
        reg.createRoom(alice, ROOM, "m", "d", d, _sig(reg, alice, d, a));
    }

    function callRegister(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.register, (alice, "aria", "card", SECRET, d, s));
    }

    function test_register() public {
        _commit("aria", alice);
        _check(
            Case(
                "register",
                reg,
                alice,
                keccak256(abi.encode(keccak256("register"), keccak256("aria"), bytes32("card"))),
                callRegister,
                keccak256(abi.encode(keccak256("register"), keccak256("aria"), bytes32("other card")))
            )
        );
    }

    function callClaim(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.claimName, (alice, "mila", true, SECRET, d, s));
    }

    function test_claimName() public {
        _commit("mila", alice);
        _check(
            Case(
                "claimName",
                reg,
                alice,
                keccak256(abi.encode(keccak256("claimName"), keccak256("mila"), true)),
                callClaim,
                keccak256(abi.encode(keccak256("claimName"), keccak256("mila"), false))
            )
        );
    }

    function callRelease(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.releaseName, (alice, "aria", d, s));
    }

    function test_releaseName() public {
        _register(alice, "aria");
        _check(
            Case(
                "releaseName",
                reg,
                alice,
                keccak256(abi.encode(keccak256("releaseName"), keccak256("aria"))),
                callRelease,
                keccak256(abi.encode(keccak256("setPrimaryName"), keccak256("aria")))
            )
        );
    }

    function callPrimary(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.setPrimaryName, (alice, "aria", d, s));
    }

    function test_setPrimaryName() public {
        _register(alice, "aria");
        _check(
            Case(
                "setPrimaryName",
                reg,
                alice,
                keccak256(abi.encode(keccak256("setPrimaryName"), keccak256("aria"))),
                callPrimary,
                keccak256(abi.encode(keccak256("releaseName"), keccak256("aria")))
            )
        );
    }

    function callCard(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.setCard, (alice, "card", d, s));
    }

    function test_setCard() public {
        _check(
            Case(
                "setCard",
                reg,
                alice,
                keccak256(abi.encode(keccak256("setCard"), bytes32("card"))),
                callCard,
                keccak256(abi.encode(keccak256("setCard"), bytes32("other")))
            )
        );
    }

    function callPublish(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.publish, (alice, "form", "f1", "h", true, d, s));
    }

    function test_publish() public {
        _check(
            Case(
                "publish",
                reg,
                alice,
                keccak256(abi.encode(keccak256("publish"), bytes32("form"), bytes32("f1"), bytes32("h"), true)),
                callPublish,
                keccak256(abi.encode(keccak256("publish"), bytes32("form"), bytes32("f1"), bytes32("h"), false))
            )
        );
    }

    function callCreateRoom(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.createRoom, (alice, ROOM, "m", "d", d, s));
    }

    function test_createRoom() public {
        _check(
            Case(
                "createRoom",
                reg,
                alice,
                keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m"), bytes32("d"))),
                callCreateRoom,
                keccak256(abi.encode(keccak256("createRoom"), ROOM, bytes32("m"), bytes32("other")))
            )
        );
    }

    function callRotate(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.rotateRoom, (alice, ROOM, 2, "m2", "d2", "r", d, s));
    }

    function test_rotateRoom() public {
        _room();
        _check(
            Case(
                "rotateRoom",
                reg,
                alice,
                keccak256(
                    abi.encode(keccak256("rotateRoom"), ROOM, uint64(2), bytes32("m2"), bytes32("d2"), bytes32("r"))
                ),
                callRotate,
                keccak256(
                    abi.encode(keccak256("rotateRoom"), ROOM, uint64(2), bytes32("m2"), bytes32("d2"), bytes32("x"))
                )
            )
        );
    }

    function callRole(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.setRole, (alice, ROOM, bob, 2, d, s));
    }

    function test_setRole() public {
        _room();
        _check(
            Case(
                "setRole",
                reg,
                alice,
                keccak256(abi.encode(keccak256("setRole"), ROOM, bob, uint8(2))),
                callRole,
                keccak256(abi.encode(keccak256("setRole"), ROOM, bob, uint8(1)))
            )
        );
    }

    function callTransfer(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.transferRoom, (alice, ROOM, bob, d, s));
    }

    function test_transferRoom() public {
        _room();
        _check(
            Case(
                "transferRoom",
                reg,
                alice,
                keccak256(abi.encode(keccak256("transferRoom"), ROOM, bob)),
                callTransfer,
                keccak256(abi.encode(keccak256("transferRoom"), ROOM, carol))
            )
        );
    }

    function callClose(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(reg.closeRoom, (alice, ROOM, d, s));
    }

    function test_closeRoom() public {
        _room();
        _check(
            Case(
                "closeRoom",
                reg,
                alice,
                keccak256(abi.encode(keccak256("closeRoom"), ROOM)),
                callClose,
                keccak256(abi.encode(keccak256("closeRoom"), keccak256("another room")))
            )
        );
    }

    // ---- vault -----------------------------------------------------------------------------

    function _g() internal view returns (address[] memory g) {
        g = new address[](2);
        (g[0], g[1]) = (bob, carol);
    }

    function _aCreate(address[] memory g, uint8 t) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("create"),
                CAP,
                CapsuleVault.Mode.AfterWait,
                g,
                t,
                uint64(0),
                uint64(1 days),
                uint64(0),
                uint64(30 days),
                bytes32("plan")
            )
        );
    }

    function _capsule() internal {
        uint64 d = _deadline();
        address[] memory g = _g();
        v.create(
            alice,
            CAP,
            CapsuleVault.Mode.AfterWait,
            g,
            1,
            0,
            1 days,
            0,
            30 days,
            "plan",
            d,
            _sig(v, alice, d, _aCreate(g, 1))
        );
    }

    function _requested() internal {
        _capsule();
        uint64 d = _deadline();
        v.request(bob, CAP, d, _sig(v, bob, d, keccak256(abi.encode(keccak256("request"), CAP))));
    }

    function callCreate(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(
            v.create, (alice, CAP, CapsuleVault.Mode.AfterWait, _g(), 1, 0, 1 days, 0, 30 days, "plan", d, s)
        );
    }

    function test_create() public {
        _check(Case("create", v, alice, _aCreate(_g(), 1), callCreate, _aCreate(_g(), 2)));
    }

    function callGuardians(uint64 d, bytes memory s) internal view returns (bytes memory) {
        address[] memory g = new address[](1);
        g[0] = dave;
        return abi.encodeCall(v.setGuardians, (alice, CAP, g, 1, "plan2", d, s));
    }

    function test_setGuardians() public {
        _capsule();
        address[] memory g = new address[](1);
        g[0] = dave;
        _check(
            Case(
                "setGuardians",
                v,
                alice,
                keccak256(abi.encode(keccak256("setGuardians"), CAP, g, uint8(1), bytes32("plan2"))),
                callGuardians,
                keccak256(abi.encode(keccak256("setGuardians"), CAP, g, uint8(1), bytes32("plan3")))
            )
        );
    }

    function callCheckIn(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(v.checkIn, (alice, d, s));
    }

    function test_checkIn() public {
        _check(
            Case(
                "checkIn",
                v,
                alice,
                keccak256(abi.encode(keccak256("checkIn"))),
                callCheckIn,
                keccak256(abi.encode(keccak256("cancel"), CAP))
            )
        );
    }

    function callReject(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(v.reject, (alice, CAP, d, s));
    }

    function test_reject() public {
        _requested();
        _check(
            Case(
                "reject",
                v,
                alice,
                keccak256(abi.encode(keccak256("reject"), CAP)),
                callReject,
                keccak256(abi.encode(keccak256("cancel"), CAP))
            )
        );
    }

    function callReleaseNow(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(v.releaseNow, (alice, CAP, d, s));
    }

    function test_releaseNow() public {
        _requested();
        _check(
            Case(
                "releaseNow",
                v,
                alice,
                keccak256(abi.encode(keccak256("releaseNow"), CAP)),
                callReleaseNow,
                keccak256(abi.encode(keccak256("reject"), CAP))
            )
        );
    }

    function callCancel(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(v.cancel, (alice, CAP, d, s));
    }

    function test_cancel() public {
        _capsule();
        _check(
            Case(
                "cancel",
                v,
                alice,
                keccak256(abi.encode(keccak256("cancel"), CAP)),
                callCancel,
                keccak256(abi.encode(keccak256("releaseNow"), CAP))
            )
        );
    }

    function callRequest(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(v.request, (bob, CAP, d, s));
    }

    function test_request() public {
        _capsule();
        _check(
            Case(
                "request",
                v,
                bob,
                keccak256(abi.encode(keccak256("request"), CAP)),
                callRequest,
                keccak256(abi.encode(keccak256("request"), keccak256("another capsule")))
            )
        );
    }

    // ---- anchors ---------------------------------------------------------------------------

    function callAnchor(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(book.anchor, (alice, keccak256("doc"), "document", d, s));
    }

    function test_anchor() public {
        _check(
            Case(
                "anchor",
                book,
                alice,
                keccak256(abi.encode(keccak256("anchor"), keccak256("doc"), bytes32("document"))),
                callAnchor,
                keccak256(abi.encode(keccak256("anchor"), keccak256("doc"), bytes32("photo")))
            )
        );
    }
}
