// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ShopEscrow} from "../src/ShopEscrow.sol";
import {ExactLogs} from "./ExactLogs.sol";
import {MockERC20} from "./EscrowMocks.sol";

/// What every ShopEscrow test shares: one escrow whose stable coin is a plain ERC-20, a seller (bob) and a delivery
/// helper (carol) with ML-DSA-87 keys, a buyer who needs none, and the helpers that make coins "arrive" the way a
/// bank send or a bank-to-ERC-20 conversion does (balance up, no call), then sign the seller's actions.
abstract contract ShopBase is ExactLogs {
    ShopEscrow internal esc;
    MockERC20 internal fusd;
    address internal seller;
    address internal agent;
    address internal buyer = makeAddr("buyer");
    address internal refundTo = makeAddr("refundTo");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant REF = keccak256("mzk:ord:o-1");
    bytes32 internal constant REF2 = keccak256("mzk:ord:o-1-2");
    bytes32 internal constant DELIVERY = keccak256("sealed envelope");
    bytes32 internal constant SECRET = keccak256("the buyer device's secret");
    /// 5 QOR in uqor; as fUSD (six decimals) it reads 5 fUSD.
    uint256 internal constant AMOUNT = 5_000_000;
    uint256 internal constant WEI = 1e12;
    uint64 internal constant DELIVER_IN = 3 days;
    uint64 internal constant WINDOW = 7 days;

    function setUp() public virtual override {
        super.setUp();
        seller = bob;
        agent = carol;
        fusd = new MockERC20();
        esc = new ShopEscrow(address(fusd));
    }

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    // ---- terms and coins ---------------------------------------------------------------------

    /// A QOR order of 5 QOR, no helper, no guarantee.
    function _terms() internal view returns (ShopEscrow.Terms memory) {
        return ShopEscrow.Terms({
            orderRef: REF,
            seller: seller,
            deliverer: address(0),
            token: address(0),
            amount: AMOUNT,
            deliverBy: _now() + DELIVER_IN,
            refundSeconds: 0,
            refundTo: refundTo,
            buyerSecretHash: bytes32(0),
            salt: bytes32(uint256(1))
        });
    }

    function _stableTerms() internal view returns (ShopEscrow.Terms memory t) {
        t = _terms();
        t.token = address(fusd);
    }

    /// The same order as a guaranteed-refund product: the buyer's secret opens a refund for `secs` after the deposit.
    function _guaranteed(ShopEscrow.Terms memory t, uint64 secs) internal pure returns (ShopEscrow.Terms memory) {
        t.refundSeconds = secs;
        t.buyerSecretHash = keccak256(abi.encode(SECRET));
        return t;
    }

    function _copy(ShopEscrow.Terms memory t) internal pure returns (ShopEscrow.Terms memory c) {
        c = ShopEscrow.Terms({
            orderRef: t.orderRef,
            seller: t.seller,
            deliverer: t.deliverer,
            token: t.token,
            amount: t.amount,
            deliverBy: t.deliverBy,
            refundSeconds: t.refundSeconds,
            refundTo: t.refundTo,
            buyerSecretHash: t.buyerSecretHash,
            salt: t.salt
        });
    }

    /// `amount` (uqor for QOR) arrives at the escrow with no call: a bank send, or a conversion of fUSD to its ERC-20.
    function _arriveAt(ShopEscrow e, address token, uint256 amount) internal {
        if (token == address(0)) vm.deal(address(e), address(e).balance + amount * WEI);
        else MockERC20(token).mint(address(e), amount);
    }

    function _arrive(address token, uint256 amount) internal {
        _arriveAt(esc, token, amount);
    }

    /// The buyer's one transaction: the coins arrive, then deposit() in the next message.
    function _put(ShopEscrow.Terms memory t) internal returns (bytes32 id) {
        _arrive(t.token, t.amount);
        vm.prank(buyer);
        id = esc.deposit(t);
    }

    /// The escrow's own holdings of `token` (wei for QOR), and anyone's balance of it (wei for QOR).
    function _bal(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : MockERC20(token).balanceOf(who);
    }

    function _units(address token, uint256 amount) internal pure returns (uint256) {
        return token == address(0) ? amount * WEI : amount;
    }

    // ---- the seller's signed actions -----------------------------------------------------------

    function _aDeliver(bytes32 id, bytes32 h) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("deliver"), id, h));
    }

    function _aRefund(bytes32 id, uint256 amount) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("refund"), id, amount));
    }

    function _deliverAs(bytes32 id, address by) internal {
        uint64 d = _deadline();
        esc.deliver(id, by, DELIVERY, d, _sig(esc, by, d, _aDeliver(id, DELIVERY)));
    }

    function _deliver(bytes32 id) internal {
        _deliverAs(id, seller);
    }

    function _sellerRefund(bytes32 id, uint256 amount) internal {
        uint64 d = _deadline();
        esc.refund(id, seller, amount, d, _sig(esc, seller, d, _aRefund(id, amount)));
    }

    function _status(bytes32 id) internal view returns (ShopEscrow.Status) {
        return esc.entry(id).status;
    }

    function _wrong(ShopEscrow.Status s) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(ShopEscrow.WrongState.selector, s);
    }
}
