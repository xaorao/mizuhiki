// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "./Base.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {ShopEscrow} from "../src/ShopEscrow.sol";
import {RecoveryVault} from "../src/RecoveryVault.sol";
import {MockERC20} from "./EscrowMocks.sol";

/// Every signed function of ShopEscrow and RecoveryVault, the same five ways AuthorityTest checks the older
/// contracts: signed by another account's key, signed for another action, expired, too far ahead, the honest call
/// (which lands and moves only the signer's nonce), and that same call again. One table, so no function is left out.
contract W7AuthorityTest is Base {
    ShopEscrow internal esc;
    RecoveryVault internal vault;
    MockERC20 internal fusd;
    bytes32 internal ID; // the escrow entry or the attempt a case acts on
    bytes32 internal constant DELIVERY = keccak256("sealed envelope");
    bytes32 internal constant KEY = keccak256("one-time key of the new device");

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
        fusd = new MockERC20();
        esc = new ShopEscrow(address(fusd));
        vault = new RecoveryVault();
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

    // ---- ShopEscrow ------------------------------------------------------------------------

    function _entry(address deliverer) internal returns (bytes32 id) {
        ShopEscrow.Terms memory t = ShopEscrow.Terms({
            orderRef: keccak256("mzk:ord:o-1"),
            seller: bob,
            deliverer: deliverer,
            token: address(0),
            amount: 5_000_000,
            deliverBy: _now() + 3 days,
            refundSeconds: 0,
            refundTo: makeAddr("refundTo"),
            buyerSecretHash: bytes32(0),
            salt: bytes32(uint256(1))
        });
        vm.deal(address(esc), 5_000_000 * 1e12);
        id = esc.deposit(t);
    }

    function callDeliverBySeller(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(esc.deliver, (ID, bob, DELIVERY, d, s));
    }

    function test_deliver_by_the_seller() public {
        ID = _entry(address(0));
        _check(
            Case(
                "deliver (seller)",
                esc,
                bob,
                keccak256(abi.encode(keccak256("deliver"), ID, DELIVERY)),
                callDeliverBySeller,
                keccak256(abi.encode(keccak256("deliver"), ID, keccak256("another envelope")))
            )
        );
    }

    function callDeliverByHelper(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(esc.deliver, (ID, carol, DELIVERY, d, s));
    }

    function test_deliver_by_the_helper() public {
        ID = _entry(carol);
        _check(
            Case(
                "deliver (helper)",
                esc,
                carol,
                keccak256(abi.encode(keccak256("deliver"), ID, DELIVERY)),
                callDeliverByHelper,
                keccak256(abi.encode(keccak256("refund"), ID, uint256(1)))
            )
        );
    }

    function callRefund(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(esc.refund, (ID, bob, 1_000_000, d, s));
    }

    function test_refund_by_the_seller() public {
        ID = _entry(address(0));
        _check(
            Case(
                "refund",
                esc,
                bob,
                keccak256(abi.encode(keccak256("refund"), ID, uint256(1_000_000))),
                callRefund,
                keccak256(abi.encode(keccak256("refund"), ID, uint256(2_000_000)))
            )
        );
    }

    // ---- RecoveryVault ---------------------------------------------------------------------

    function _contacts() internal view returns (address[] memory c) {
        c = new address[](3);
        (c[0], c[1], c[2]) = (bob, carol, dave);
    }

    function callSetContacts(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(vault.setContacts, (alice, 1, _contacts(), 2, d, s));
    }

    function test_setContacts() public {
        _check(
            Case(
                "setContacts",
                vault,
                alice,
                keccak256(abi.encode(keccak256("setContacts"), uint32(1), _contacts(), uint8(2))),
                callSetContacts,
                keccak256(abi.encode(keccak256("setContacts"), uint32(1), _contacts(), uint8(3)))
            )
        );
    }

    function _attempt() internal returns (bytes32 id) {
        uint64 d = _deadline();
        vault.setContacts(
            alice,
            1,
            _contacts(),
            3,
            d,
            _sig(vault, alice, d, keccak256(abi.encode(keccak256("setContacts"), uint32(1), _contacts(), uint8(3))))
        );
        id = vault.open(alice, KEY);
    }

    function callApprove(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(vault.approve, (ID, bob, d, s));
    }

    function test_approve() public {
        ID = _attempt();
        _check(
            Case(
                "approve",
                vault,
                bob,
                keccak256(abi.encode(keccak256("approve"), ID, KEY)),
                callApprove,
                keccak256(abi.encode(keccak256("approve"), ID, keccak256("another key")))
            )
        );
    }

    function callVeto(uint64 d, bytes memory s) internal view returns (bytes memory) {
        return abi.encodeCall(vault.veto, (ID, alice, d, s));
    }

    function test_veto() public {
        ID = _attempt();
        _check(
            Case(
                "veto",
                vault,
                alice,
                keccak256(abi.encode(keccak256("veto"), ID)),
                callVeto,
                keccak256(abi.encode(keccak256("approve"), ID, KEY))
            )
        );
    }
}
