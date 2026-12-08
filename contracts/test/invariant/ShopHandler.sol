// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {ShopEscrow} from "../../src/ShopEscrow.sol";
import {PqFixture} from "../PqStandIn.sol";
import {MockERC20} from "../EscrowMocks.sol";

/// Drives ShopEscrow with random sequences of every action, in both tokens, from three sellers (one a contract that
/// refuses QOR), a delivery helper and an attacker, and keeps its own model of what the state must be. Before every
/// call the model says whether the contract must take it; a disagreement either way stops the run (fail_on_revert).
/// Every payout is checked against the recipient's real balance. Attacks (forged, replayed, expired, from the wrong
/// account, for more than is held) must all be refused and change nothing.
contract ShopHandler is CommonBase, StdCheats, StdUtils {
    ShopEscrow public esc;
    MockERC20 public fusd;
    MockERC20 public other; // a token the escrow does not know

    uint64 internal constant VALID = 10 minutes;
    uint256 internal constant WEI = 1e12;

    address[3] public sellers; // bob, carol, and a contract that refuses QOR
    address[3] public refundTos; // two accounts and a contract that refuses QOR
    address public helper; // the delivery helper some orders name
    address public outsider; // holds a key, is nobody's seller or helper
    address public eve; // the attacker
    mapping(address => bool) public rejects; // contracts that refuse QOR
    mapping(address => bytes32) internal seedOf;

    struct M {
        address token;
        address seller;
        address deliverer;
        address refundTo;
        uint256 amount;
        uint64 deliverBy;
        uint64 refundUntil;
        bytes32 secretHash;
        ShopEscrow.Status status;
        uint256 held;
        uint256 refunded;
        uint256 released;
    }

    bytes32[] internal ids;
    mapping(bytes32 => M) internal m;
    mapping(bytes32 => bool) public exists;
    mapping(bytes32 => bytes32) internal secretOf;
    mapping(bytes32 => ShopEscrow.Terms) internal termsOf;
    mapping(address => uint256) public nonceModel;
    /// Raw units (wei for QOR) that arrived at the escrow, and that it paid out, per token.
    mapping(address => uint256) public arrived;
    mapping(address => uint256) public paid;

    uint256 public landed;
    uint256 public refused;
    uint256 public attacks;
    uint256 public attacksLanded; // must stay 0
    mapping(bytes4 => uint256) public landedBy;
    address internal lastTarget;
    bytes internal lastCall;

    constructor(
        ShopEscrow e,
        MockERC20 stable,
        address[3] memory sellers_,
        address[3] memory refundTos_,
        address helper_,
        address outsider_,
        address eve_,
        address[2] memory rejecters
    ) {
        (esc, fusd, sellers, refundTos, helper, outsider, eve) =
        (e, stable, sellers_, refundTos_, helper_, outsider_, eve_);
        other = new MockERC20();
        rejects[rejecters[0]] = true;
        rejects[rejecters[1]] = true;
        address[7] memory keyed = [sellers_[0], sellers_[1], sellers_[2], helper_, outsider_, eve_, address(0)];
        for (uint256 i = 0; i < 6; i++) {
            seedOf[keyed[i]] = keccak256(abi.encode("mzk:test:seed", keyed[i]));
        }
    }

    // ---- helpers -------------------------------------------------------------------------------

    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    function _steer(uint256 s) internal pure returns (bool) {
        return s % 4 != 0;
    }

    function _warpBy(uint256 dt) internal {
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _units(address token, uint256 amount) internal pure returns (uint256) {
        return token == address(0) ? amount * WEI : amount;
    }

    function _raw(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : MockERC20(token).balanceOf(who);
    }

    function _canReceive(address to, address token) internal view returns (bool) {
        return !(token == address(0) && rejects[to]);
    }

    /// What the model says is held for entries, in raw units.
    function heldRaw(address token) public view returns (uint256 sum) {
        for (uint256 i = 0; i < ids.length; i++) {
            if (m[ids[i]].token == token) sum += _units(token, m[ids[i]].held);
        }
    }

    function _sign(address signer, address as_, uint64 d, bytes32 a) internal view returns (bytes memory) {
        return PqFixture.quickSig(seedOf[signer], bytes.concat(esc.SIGNED_PREFIX(), esc.actionDigest(as_, d, a)));
    }

    function _aDeliver(bytes32 id, bytes32 h) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("deliver"), id, h));
    }

    function _aRefund(bytes32 id, uint256 amount) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("refund"), id, amount));
    }

    /// Run a call and check the contract agreed with the model.
    function _expect(bytes memory data, bool shouldLand) internal returns (bool ok) {
        (ok,) = address(esc).call(data);
        require(
            ok == shouldLand,
            ok ? "the contract took a call the model refuses" : "the contract refused a call the model takes"
        );
        if (ok) {
            landed++;
            landedBy[bytes4(data)]++;
            if (bytes4(data) == ShopEscrow.deliver.selector || bytes4(data) == ShopEscrow.refund.selector) {
                lastCall = data;
            }
        } else {
            refused++;
        }
    }

    /// A call that pays `to`: if it lands, `to` was paid exactly `amount` and nobody else's balance of this token
    /// moved by it beyond the escrow's own.
    function _paying(bytes32 id, address to, uint256 amount, bytes memory data, bool should, address caller)
        internal
        returns (bool ok)
    {
        address token = m[id].token;
        uint256 before_ = _raw(token, to);
        uint256 escBefore = _raw(token, address(esc));
        if (caller != address(0)) vm.prank(caller);
        ok = _expect(data, should);
        if (ok) {
            uint256 units = _units(token, amount);
            require(_raw(token, to) == before_ + units, "the recipient was not paid exactly");
            require(_raw(token, address(esc)) + units == escBefore, "the escrow's balance fell by something else");
            paid[token] += units;
        }
    }

    function _openFrom(uint256 from, bool needGuarantee, bool needHeldOnly, bool needDelivered)
        internal
        view
        returns (bool found, bytes32 id)
    {
        for (uint256 i = 0; i < ids.length; i++) {
            id = ids[(from % ids.length + i) % ids.length];
            M storage e = m[id];
            bool open = e.status == ShopEscrow.Status.Held || e.status == ShopEscrow.Status.Delivered;
            if (!open) continue;
            if (needGuarantee && e.refundUntil == 0) continue;
            if (needHeldOnly && e.status != ShopEscrow.Status.Held) continue;
            if (needDelivered && e.status != ShopEscrow.Status.Delivered) continue;
            return (true, id);
        }
    }

    function _pick(uint256 seed, uint256 steer, bool needGuarantee, bool needHeldOnly, bool needDelivered)
        internal
        view
        returns (bool any, bytes32 id)
    {
        if (ids.length == 0) return (false, 0);
        if (_steer(steer)) {
            (bool found, bytes32 k) = _openFrom(seed, needGuarantee, needHeldOnly, needDelivered);
            if (found) return (true, k);
        }
        return (true, ids[seed % ids.length]);
    }

    // ---- time and coins ------------------------------------------------------------------------

    function warp(uint256 seconds_) external {
        uint256 dt = bound(seconds_, 0, 6 days);
        vm.warp(_now() + dt);
        vm.roll(vm.getBlockNumber() + 1 + dt / 2);
    }

    /// Coins arrive with no call, as a bank send does; QOR sometimes with less than a uqor of dust on top.
    function arrive(uint256 tokenSeed, uint256 amount, uint256 dust) external {
        _arrive(tokenSeed % 2 == 0 ? address(0) : address(fusd), bound(amount, 0, 3_000_000), dust % WEI);
    }

    function _arrive(address token, uint256 amount, uint256 dust) internal {
        if (token == address(0)) {
            uint256 raw = amount * WEI + dust;
            vm.deal(address(esc), address(esc).balance + raw);
            arrived[token] += raw;
        } else {
            fusd.mint(address(esc), amount);
            arrived[token] += amount;
        }
    }

    // ---- the buyer -----------------------------------------------------------------------------

    function deposit(
        uint256 sellerSeed,
        uint256 tokenSeed,
        uint256 amount,
        uint256 deliverIn,
        uint256 refundSecs,
        uint256 refundSeed,
        uint256 helperSeed,
        uint256 salt,
        uint256 steer
    ) external {
        bool steered = _steer(steer);
        ShopEscrow.Terms memory t;
        t.seller = sellers[sellerSeed % 3];
        t.refundTo = refundTos[refundSeed % 3];
        t.deliverer = helperSeed % 3 == 0 ? helper : address(0);
        uint256 k = tokenSeed % 6;
        t.token = k < 2 ? address(0) : k < 5 ? address(fusd) : address(other);
        t.amount = steered ? 1 + amount % 2_000_000 : bound(amount, 0, 3_000_000);
        t.deliverBy =
            steered ? _now() + uint64(1 hours + deliverIn % 10 days) : _now() + uint64(deliverIn % 100 days) - 1;
        t.refundSeconds = steered
            ? (refundSecs % 3 == 0 ? 0 : uint64(1 hours + refundSecs % 20 days))
            : uint64(bound(refundSecs, 0, 400 days));
        bytes32 secret = keccak256(abi.encode("secret", salt % 4));
        if (!steered && sellerSeed % 17 == 0) t.seller = address(0);
        if (!steered && refundSeed % 19 == 0) t.refundTo = address(0);
        t.buyerSecretHash = (steered || refundSecs % 2 == 0) ? keccak256(abi.encode(secret)) : bytes32(0);
        t.orderRef = keccak256(abi.encode("ref", salt % 3));
        t.salt = bytes32(salt % 4); // few salts: the same terms come round again

        bool known = t.token == address(0) || t.token == address(fusd);
        uint256 units = known ? _units(t.token, t.amount) : 0;
        if (steered && known) {
            // the payment arrives just before the call, as in the app's one transaction
            uint256 need = heldRaw(t.token) + units;
            uint256 have = _raw(t.token, address(esc));
            if (have < need) {
                uint256 missing = need - have;
                _arrive(t.token, t.token == address(0) ? (missing + WEI - 1) / WEI : missing, 0);
            }
        }
        bytes32 id = keccak256(abi.encode(t));
        bool termsOk = t.amount != 0 && t.seller != address(0) && t.refundTo != address(0) && t.deliverBy > _now()
            && t.deliverBy <= _now() + 90 days && t.refundSeconds <= 365 days
            && (t.refundSeconds == 0 || t.buyerSecretHash != bytes32(0));
        bool ok = known && termsOk && !exists[id] && _raw(t.token, address(esc)) >= heldRaw(t.token) + units;
        if (_expect(abi.encodeCall(esc.deposit, (t)), ok)) {
            exists[id] = true;
            ids.push(id);
            secretOf[id] = secret;
            termsOf[id] = t;
            m[id] = M({
                token: t.token,
                seller: t.seller,
                deliverer: t.deliverer,
                refundTo: t.refundTo,
                amount: t.amount,
                deliverBy: t.deliverBy,
                refundUntil: t.refundSeconds == 0 ? 0 : _now() + t.refundSeconds,
                secretHash: t.buyerSecretHash,
                status: ShopEscrow.Status.Held,
                held: t.amount,
                refunded: 0,
                released: 0
            });
        }
    }

    /// The terms of an existing entry deposited again, with the money for it arrived: always refused (the id is used,
    /// or its deliver-by has passed), and the money stays unheld.
    function redeposit(uint256 idxSeed) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        ShopEscrow.Terms memory t = termsOf[id];
        uint256 need = heldRaw(t.token) + _units(t.token, t.amount);
        uint256 have = _raw(t.token, address(esc));
        if (have < need) {
            uint256 missing = need - have;
            _arrive(t.token, t.token == address(0) ? (missing + WEI - 1) / WEI : missing, 0);
        }
        _expect(abi.encodeCall(esc.deposit, (t)), false);
    }

    function claimRefund(uint256 idxSeed, bool wrong, uint256 steer) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, true, false, false);
        if (!any) return;
        M storage e = m[id];
        bytes32 secret = wrong ? keccak256("a wrong secret") : secretOf[id];
        bool open = e.status == ShopEscrow.Status.Held || e.status == ShopEscrow.Status.Delivered;
        bool ok = open && e.refundUntil != 0 && _now() <= e.refundUntil && keccak256(abi.encode(secret)) == e.secretHash
            && _canReceive(e.refundTo, e.token);
        uint256 amount = e.held;
        if (_paying(id, e.refundTo, amount, abi.encodeCall(esc.claimRefund, (id, secret)), ok, address(0))) {
            e.refunded += amount;
            e.held = 0;
            e.status = ShopEscrow.Status.Refunded;
        }
    }

    // ---- anyone --------------------------------------------------------------------------------

    function refundUndelivered(uint256 idxSeed, address caller, uint256 steer) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, false, true, false);
        if (!any) return;
        M storage e = m[id];
        if (_steer(steer) && e.status == ShopEscrow.Status.Held && _now() <= e.deliverBy) {
            _warpBy(e.deliverBy - _now() + 1);
        }
        bool ok = e.status == ShopEscrow.Status.Held && _now() > e.deliverBy && _canReceive(e.refundTo, e.token);
        uint256 amount = e.held;
        if (_paying(id, e.refundTo, amount, abi.encodeCall(esc.refundUndelivered, (id)), ok, caller)) {
            e.refunded += amount;
            e.held = 0;
            e.status = ShopEscrow.Status.Refunded;
        }
    }

    function release(uint256 idxSeed, address caller, uint256 steer) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, false, false, true);
        if (!any) return;
        M storage e = m[id];
        if (_steer(steer) && e.status == ShopEscrow.Status.Delivered && e.refundUntil != 0 && _now() <= e.refundUntil) {
            _warpBy(e.refundUntil - _now() + 1);
        }
        bool ok = e.status == ShopEscrow.Status.Delivered && (e.refundUntil == 0 || _now() > e.refundUntil)
            && _canReceive(e.seller, e.token);
        uint256 amount = e.held;
        if (_paying(id, e.seller, amount, abi.encodeCall(esc.release, (id)), ok, caller)) {
            e.released += amount;
            e.held = 0;
            e.status = ShopEscrow.Status.Released;
        }
    }

    // ---- the seller and the helper -------------------------------------------------------------

    function deliver(uint256 idxSeed, uint256 byChoice, bytes32 h, uint256 steer) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, false, true, false);
        if (!any) return;
        M storage e = m[id];
        address by;
        if (_steer(steer)) by = (e.deliverer != address(0) && byChoice % 2 == 0) ? e.deliverer : e.seller;
        else by = byChoice % 3 == 0 ? e.seller : byChoice % 3 == 1 ? helper : outsider;
        // on time (up to and including deliverBy), and by the seller or the helper the order named
        bool ok = e.status == ShopEscrow.Status.Held && _now() <= e.deliverBy
            && (by == e.seller || (e.deliverer != address(0) && by == e.deliverer));
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(by, by, d, _aDeliver(id, h));
        if (_expect(abi.encodeCall(esc.deliver, (id, by, h, d, sig)), ok)) {
            e.status = ShopEscrow.Status.Delivered;
            nonceModel[by]++;
        }
    }

    function refund(uint256 idxSeed, uint256 amountSeed, uint256 steer) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, false, false, false);
        if (!any) return;
        M storage e = m[id];
        uint256 amount = (_steer(steer) && e.held != 0) ? 1 + amountSeed % e.held : bound(amountSeed, 0, e.held + 2);
        bool open = e.status == ShopEscrow.Status.Held || e.status == ShopEscrow.Status.Delivered;
        bool ok = open && amount >= 1 && amount <= e.held && _canReceive(e.refundTo, e.token);
        uint64 d = _now() + VALID;
        bytes memory sig = _sign(e.seller, e.seller, d, _aRefund(id, amount));
        if (_paying(id, e.refundTo, amount, abi.encodeCall(esc.refund, (id, e.seller, amount, d, sig)), ok, address(0)))
        {
            e.held -= amount;
            e.refunded += amount;
            if (e.held == 0) e.status = ShopEscrow.Status.Refunded;
            nonceModel[e.seller]++;
        }
    }

    // ---- attacks -------------------------------------------------------------------------------

    function _attack(bytes memory data, address sender) internal {
        attacks++;
        if (sender != address(0)) vm.prank(sender);
        (bool ok,) = address(esc).call(data);
        if (ok) attacksLanded++;
        require(!ok, "an attack landed");
    }

    /// Eve signs the seller's action with her own key, or someone signs what they may not, or a good signature is
    /// sent expired, too far ahead, or for more than is held. Sent by anyone, or from the seller's own address.
    function attackSigned(uint256 idxSeed, uint8 which, address sender) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        M storage e = m[id];
        uint64 d = _now() + VALID;
        which = uint8(bound(which, 0, 9));
        address from = sender == address(0) ? e.seller : sender;
        if (which == 0) {
            _attack(
                abi.encodeCall(
                    esc.deliver, (id, e.seller, bytes32("x"), d, _sign(eve, e.seller, d, _aDeliver(id, "x")))
                ),
                from
            );
        } else if (which == 1) {
            _attack(abi.encodeCall(esc.refund, (id, e.seller, 1, d, _sign(eve, e.seller, d, _aRefund(id, 1)))), from);
        } else if (which == 2) {
            // the helper signs a refund as if it were the seller
            _attack(abi.encodeCall(esc.refund, (id, e.seller, 1, d, _sign(helper, e.seller, d, _aRefund(id, 1)))), from);
        } else if (which == 3) {
            // an outsider with a valid key signs a delivery in their own name
            _attack(
                abi.encodeCall(
                    esc.deliver, (id, outsider, bytes32("x"), d, _sign(outsider, outsider, d, _aDeliver(id, "x")))
                ),
                from
            );
        } else if (which == 4) {
            uint64 past = _now() - 1;
            _attack(
                abi.encodeCall(esc.refund, (id, e.seller, 1, past, _sign(e.seller, e.seller, past, _aRefund(id, 1)))),
                from
            );
        } else if (which == 5) {
            uint64 far = _now() + 1 hours + 1;
            _attack(
                abi.encodeCall(
                    esc.deliver, (id, e.seller, bytes32("x"), far, _sign(e.seller, e.seller, far, _aDeliver(id, "x")))
                ),
                from
            );
        } else if (which == 6) {
            // the seller's own good signature for more than is held
            uint256 more = e.held + 1;
            _attack(
                abi.encodeCall(esc.refund, (id, e.seller, more, d, _sign(e.seller, e.seller, d, _aRefund(id, more)))),
                from
            );
        } else if (which == 7) {
            // a good delivery signature, deadline changed after signing
            _attack(
                abi.encodeCall(
                    esc.deliver, (id, e.seller, bytes32("x"), d + 1, _sign(e.seller, e.seller, d, _aDeliver(id, "x")))
                ),
                from
            );
        } else if (which == 8) {
            // someone else names themselves as the seller of the refund and signs it with their own good key
            _attack(
                abi.encodeCall(esc.refund, (id, outsider, 1, d, _sign(outsider, outsider, d, _aRefund(id, 1)))), from
            );
        } else {
            // the seller's own good signature, with the buyer's address named as the seller
            _attack(
                abi.encodeCall(esc.refund, (id, e.refundTo, 1, d, _sign(e.seller, e.seller, d, _aRefund(id, 1)))), from
            );
        }
    }

    /// A delivery with the seller's (or the helper's) own good signature, after deliverBy: it must be refused, so a
    /// late record can never take the undelivered refund away. Half the time the clock is moved past deliverBy first.
    function attackLate(uint256 idxSeed, uint256 steer, bool byHelper) external {
        (bool any, bytes32 id) = _pick(idxSeed, steer, false, true, false);
        if (!any) return;
        M storage e = m[id];
        if (e.status != ShopEscrow.Status.Held) return;
        if (steer % 2 == 0 && _now() <= e.deliverBy) _warpBy(e.deliverBy - _now() + 1);
        if (_now() <= e.deliverBy) return; // still on time: an honest delivery, not an attack
        address by = byHelper && e.deliverer != address(0) ? e.deliverer : e.seller;
        uint64 d = _now() + VALID;
        _attack(
            abi.encodeCall(esc.deliver, (id, by, bytes32("late"), d, _sign(by, by, d, _aDeliver(id, "late")))),
            address(0)
        );
    }

    /// The last signed call that landed, sent again.
    function attackReplay() external {
        if (lastCall.length == 0) return;
        _attack(lastCall, address(0));
    }

    /// Someone reveals a wrong secret, or the right one after the window: nothing is paid.
    function attackSecret(uint256 idxSeed) external {
        if (ids.length == 0) return;
        bytes32 id = ids[idxSeed % ids.length];
        _attack(abi.encodeCall(esc.claimRefund, (id, keccak256("guess"))), address(0));
    }

    // ---- reads for the invariants ---------------------------------------------------------------

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function idAt(uint256 i) external view returns (bytes32) {
        return ids[i];
    }

    function model(bytes32 id) external view returns (M memory) {
        return m[id];
    }

    function signers() external view returns (address[5] memory) {
        return [sellers[0], sellers[1], sellers[2], helper, outsider];
    }
}
