// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Base} from "../Base.sol";
import {ShopEscrow} from "../../src/ShopEscrow.sol";
import {MockERC20, RejectsEth} from "../EscrowMocks.sol";
import {ShopHandler} from "./ShopHandler.sol";
import {console2} from "forge-std/console2.sol";

/// After every call of a random sequence (see ShopHandler) ShopEscrow's books equal the model, the money adds up to
/// the wei, no entry pays out more than was deposited, and no attack lands.
contract ShopInvariantsTest is Base {
    ShopEscrow internal esc;
    MockERC20 internal fusd;
    ShopHandler internal h;
    RejectsEth internal rejSeller;
    RejectsEth internal rejRefund;
    address internal eve = makeAddr("eve");
    address internal r1 = makeAddr("refund-1");
    address internal r2 = makeAddr("refund-2");

    function setUp() public override {
        super.setUp();
        fusd = new MockERC20();
        esc = new ShopEscrow(address(fusd));
        rejSeller = new RejectsEth();
        rejRefund = new RejectsEth();
        _key(eve);
        _key(address(rejSeller));
        h = new ShopHandler(
            esc,
            fusd,
            [bob, carol, address(rejSeller)],
            [r1, r2, address(rejRefund)],
            dave, // the delivery helper some orders name
            alice, // holds a key, is nobody's seller
            eve,
            [address(rejSeller), address(rejRefund)]
        );
        bytes4[] memory s = new bytes4[](13);
        s[0] = ShopHandler.warp.selector;
        s[1] = ShopHandler.arrive.selector;
        s[2] = ShopHandler.deposit.selector;
        s[3] = ShopHandler.redeposit.selector;
        s[4] = ShopHandler.claimRefund.selector;
        s[5] = ShopHandler.refundUndelivered.selector;
        s[6] = ShopHandler.release.selector;
        s[7] = ShopHandler.deliver.selector;
        s[8] = ShopHandler.refund.selector;
        s[9] = ShopHandler.attackSigned.selector;
        s[10] = ShopHandler.attackReplay.selector;
        s[11] = ShopHandler.attackSecret.selector;
        s[12] = ShopHandler.attackLate.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
        targetContract(address(h));
    }

    function _held(address token) internal view returns (uint256 sum) {
        for (uint256 i = 0; i < h.idCount(); i++) {
            ShopEscrow.Entry memory e = esc.entry(h.idAt(i));
            if (e.token == token) sum += e.held;
        }
    }

    function _raw(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : fusd.balanceOf(who);
    }

    /// heldTotal[token] == the sum of the open entries' held (QOR in wei), read from the contract's own entries.
    function invariant_01_heldTotal_is_the_sum_of_what_entries_hold() public view {
        assertEq(esc.heldTotal(address(0)), _held(address(0)) * 1e12, "QOR");
        assertEq(esc.heldTotal(address(fusd)), _held(address(fusd)), "fUSD");
        // and the model, which never reads the contract's totals, agrees
        assertEq(esc.heldTotal(address(0)), h.heldRaw(address(0)));
        assertEq(esc.heldTotal(address(fusd)), h.heldRaw(address(fusd)));
    }

    /// The escrow always holds at least what it owes, and every wei is accounted for: what arrived minus what was
    /// paid out is exactly what it holds.
    function invariant_02_the_balance_covers_the_books_and_every_wei_is_accounted_for() public view {
        assertGe(address(esc).balance, esc.heldTotal(address(0)), "QOR balance below what is held");
        assertGe(fusd.balanceOf(address(esc)), esc.heldTotal(address(fusd)), "fUSD balance below what is held");
        assertEq(address(esc).balance, h.arrived(address(0)) - h.paid(address(0)), "QOR: arrived - paid");
        assertEq(fusd.balanceOf(address(esc)), h.arrived(address(fusd)) - h.paid(address(fusd)), "fUSD: arrived - paid");
        // unheld is exactly the surplus, in the token's units
        assertEq(esc.unheld(address(0)), (address(esc).balance - esc.heldTotal(address(0))) / 1e12);
        assertEq(esc.unheld(address(fusd)), fusd.balanceOf(address(esc)) - esc.heldTotal(address(fusd)));
    }

    /// Every entry equals the model, and none ever pays out more than was deposited: what it holds, what it gave back
    /// and what it paid the seller add up to the deposit.
    function invariant_03_each_entry_matches_the_model_and_pays_out_no_more_than_deposited() public view {
        for (uint256 i = 0; i < h.idCount(); i++) {
            bytes32 id = h.idAt(i);
            ShopEscrow.Entry memory e = esc.entry(id);
            ShopHandler.M memory m = h.model(id);
            assertEq(uint8(e.status), uint8(m.status), "status");
            assertEq(e.held, m.held, "held");
            assertEq(e.refunded, m.refunded, "refunded");
            assertEq(e.token, m.token);
            assertEq(e.seller, m.seller);
            assertEq(e.refundTo, m.refundTo);
            assertEq(e.refundUntil, m.refundUntil);
            assertEq(e.deliverBy, m.deliverBy);
            assertEq(e.held + e.refunded + m.released, m.amount, "held + refunded + released == deposited");
            assertLe(e.refunded + m.released, m.amount, "an entry paid out more than was deposited");
            if (e.status == ShopEscrow.Status.Refunded || e.status == ShopEscrow.Status.Released) {
                assertEq(e.held, 0, "a finished entry holds nothing");
            }
            if (e.status == ShopEscrow.Status.Held) assertEq(e.deliveredAt, 0, "held, yet delivered");
            if (e.status == ShopEscrow.Status.Delivered || e.status == ShopEscrow.Status.Released) {
                assertTrue(e.deliveredAt != 0, "delivered, with no delivery time");
            }
            if (e.deliveredAt != 0) assertLe(e.deliveredAt, e.deliverBy, "a delivery was recorded after deliverBy");
            assertTrue(e.status != ShopEscrow.Status.None, "an entry vanished");
        }
    }

    /// The money that left the escrow is in the hands of recipients and nobody else's: the recipients' balances add up
    /// to exactly what the escrow paid.
    function invariant_04_payouts_reached_only_the_sellers_and_refund_addresses() public view {
        address[3] memory sellers = [bob, carol, address(rejSeller)];
        address[3] memory refunds = [r1, r2, address(rejRefund)];
        uint256 qor;
        uint256 stable;
        for (uint256 i = 0; i < 3; i++) {
            qor += sellers[i].balance + refunds[i].balance;
            stable += fusd.balanceOf(sellers[i]) + fusd.balanceOf(refunds[i]);
        }
        assertEq(qor, h.paid(address(0)), "QOR paid out went somewhere else");
        assertEq(stable, h.paid(address(fusd)), "fUSD paid out went somewhere else");
        assertEq(address(rejSeller).balance, 0, "the contract that refuses QOR holds none");
    }

    function invariant_05_nonces_count_exactly_the_signed_actions_that_landed() public view {
        address[5] memory who = h.signers();
        for (uint256 i = 0; i < 5; i++) {
            assertEq(esc.nonceOf(who[i]), h.nonceModel(who[i]));
        }
        assertEq(esc.nonceOf(eve), 0, "the attacker never acted");
        assertEq(esc.nonceOf(address(h)), 0, "the buyer never signed");
    }

    function invariant_06_no_attack_ever_lands() public view {
        assertEq(h.attacksLanded(), 0);
    }

    /// Coverage over the whole campaign, printed with -vv: how many honest calls of each kind the escrow took.
    function afterInvariant() public view {
        console2.log("landed", h.landed(), "refused", h.refused());
        console2.log("attacks", h.attacks(), "entries", h.idCount());
        console2.log(
            "deposit", h.landedBy(ShopEscrow.deposit.selector), "deliver", h.landedBy(ShopEscrow.deliver.selector)
        );
        console2.log(
            "refund",
            h.landedBy(ShopEscrow.refund.selector),
            "undelivered",
            h.landedBy(ShopEscrow.refundUndelivered.selector)
        );
        console2.log(
            "claim", h.landedBy(ShopEscrow.claimRefund.selector), "release", h.landedBy(ShopEscrow.release.selector)
        );
    }
}
