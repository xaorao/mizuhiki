// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {stdError} from "forge-std/StdError.sol";
import {PqAuth} from "../src/PqAuth.sol";
import {ShopEscrow} from "../src/ShopEscrow.sol";
import {ShopBase} from "./ShopBase.sol";
import {
    MockERC20,
    MockERC20NoBool,
    MockERC20False,
    MockERC20Reverting,
    MockERC20Garbage,
    MockERC20Hook,
    RejectsEth,
    ReentrantActor
} from "./EscrowMocks.sol";

contract ShopEscrowTest is ShopBase {
    // =======================================================================================
    // the fixed numbers, ids and views
    // =======================================================================================

    function test_the_fixed_numbers() public view {
        assertEq(esc.QOR(), address(0));
        assertEq(esc.WEI_PER_UQOR(), 1e12);
        assertEq(esc.MAX_DELIVER_IN(), 90 days);
        assertEq(esc.MAX_REFUND_WINDOW(), 365 days);
        assertEq(esc.stable(), address(fusd));
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(esc.heldTotal(address(fusd)), 0);
        assertEq(esc.unheld(address(0)), 0);
        assertEq(esc.unheld(address(fusd)), 0);
    }

    function test_the_id_is_the_hash_of_the_encoded_terms() public {
        ShopEscrow.Terms memory t = _terms();
        assertEq(esc.idOf(t), keccak256(abi.encode(t)));
        _arrive(address(0), AMOUNT);
        assertEq(esc.deposit(t), keccak256(abi.encode(t)), "deposit returns the same id");
    }

    function _mutate(ShopEscrow.Terms memory t, uint256 which) internal view returns (ShopEscrow.Terms memory c) {
        c = _copy(t);
        if (which == 0) c.orderRef = bytes32(uint256(c.orderRef) ^ 1);
        else if (which == 1) c.seller = dave;
        else if (which == 2) c.deliverer = agent;
        else if (which == 3) c.token = address(fusd);
        else if (which == 4) c.amount += 1;
        else if (which == 5) c.deliverBy += 1;
        else if (which == 6) c.refundSeconds += 1;
        else if (which == 7) c.refundTo = dave;
        else if (which == 8) c.buyerSecretHash = bytes32(uint256(7));
        else c.salt = bytes32(uint256(2));
    }

    /// The id is the hash of all ten terms: whoever learns an order's reference cannot take its place, and the same
    /// order with a different salt is another entry.
    function test_every_field_is_part_of_the_id() public view {
        ShopEscrow.Terms memory t = _terms();
        bytes32[11] memory ids;
        ids[10] = esc.idOf(t);
        for (uint256 i = 0; i < 10; i++) {
            ids[i] = esc.idOf(_mutate(t, i));
            assertTrue(ids[i] != ids[10], "a changed field gave the same id");
        }
        for (uint256 i = 0; i < 11; i++) {
            for (uint256 j = i + 1; j < 11; j++) {
                assertTrue(ids[i] != ids[j], "two different terms share an id");
            }
        }
    }

    function test_an_unknown_entry_reads_as_empty() public view {
        ShopEscrow.Entry memory e = esc.entry(keccak256("none"));
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.None));
        assertEq(e.held, 0);
        assertEq(e.seller, address(0));
        assertEq(e.deliveredAt, 0);
    }

    // =======================================================================================
    // deposit: QOR
    // =======================================================================================

    function test_deposit_qor_after_a_bank_send() public {
        ShopEscrow.Terms memory t = _terms();
        vm.deal(address(esc), AMOUNT * WEI); // a bank send credits the contract inside the EVM
        assertEq(esc.unheld(address(0)), AMOUNT, "arrived, held for nobody");
        assertEq(esc.heldTotal(address(0)), 0);
        vm.prank(buyer);
        bytes32 id = esc.deposit(t);
        assertEq(id, keccak256(abi.encode(t)));
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Held));
        assertEq(e.seller, seller);
        assertEq(e.deliverer, address(0));
        assertEq(e.token, address(0));
        assertEq(e.refundTo, refundTo);
        assertEq(e.held, AMOUNT, "the entry is in uqor");
        assertEq(e.refunded, 0);
        assertEq(e.depositedAt, _now());
        assertEq(e.deliverBy, t.deliverBy);
        assertEq(e.refundUntil, 0, "no guarantee, no window");
        assertEq(e.deliveredAt, 0);
        assertEq(e.orderRef, REF);
        assertEq(e.buyerSecretHash, bytes32(0));
        assertEq(e.deliveryHash, bytes32(0));
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI, "the total is in wei");
        assertEq(esc.unheld(address(0)), 0);
        assertEq(address(esc).balance, AMOUNT * WEI);
    }

    /// The same, with a real value transfer to receive() and the deposit sent by someone else, in its own call.
    function test_deposit_qor_after_a_real_value_transfer() public {
        ShopEscrow.Terms memory t = _terms();
        vm.deal(buyer, 10 ether);
        vm.prank(buyer);
        (bool ok,) = address(esc).call{value: AMOUNT * WEI}("");
        assertTrue(ok, "receive() takes plain transfers");
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(esc.unheld(address(0)), AMOUNT);
        assertEq(esc.heldTotal(address(0)), 0, "a transfer alone holds nothing for anyone");
        vm.prank(relayer);
        bytes32 id = esc.deposit(t);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(esc.unheld(address(0)), 0);
    }

    function test_one_uqor_is_a_million_million_wei() public {
        ShopEscrow.Terms memory t = _terms();
        t.amount = 1;
        vm.deal(address(esc), 1e12 - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(1e12 - 1), uint256(1e12)));
        esc.deposit(t);
        assertEq(esc.unheld(address(0)), 0, "less than one uqor is nothing");
        vm.deal(address(esc), 1e12);
        assertEq(esc.unheld(address(0)), 1);
        bytes32 id = esc.deposit(t);
        assertEq(esc.entry(id).held, 1);
        assertEq(esc.heldTotal(address(0)), 1e12);
    }

    function test_a_part_of_a_uqor_is_never_counted() public {
        ShopEscrow.Terms memory t = _terms();
        vm.deal(address(esc), AMOUNT * WEI - 1);
        assertEq(esc.unheld(address(0)), AMOUNT - 1, "rounded down");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, AMOUNT * WEI - 1, AMOUNT * WEI));
        esc.deposit(t);
        // the dust above a whole uqor stays unheld and cannot be claimed
        vm.deal(address(esc), AMOUNT * WEI + 999_999_999_999);
        assertEq(esc.unheld(address(0)), AMOUNT);
        esc.deposit(t);
        assertEq(esc.unheld(address(0)), 0, "dust is not a uqor");
    }

    function test_not_arrived_when_nothing_or_too_little_arrived() public {
        ShopEscrow.Terms memory t = _terms();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), AMOUNT * WEI));
        esc.deposit(t);
        _arrive(address(0), AMOUNT - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, (AMOUNT - 1) * WEI, AMOUNT * WEI));
        esc.deposit(t);
        assertEq(uint8(_status(esc.idOf(t))), uint8(ShopEscrow.Status.None), "nothing was recorded");
        assertEq(esc.heldTotal(address(0)), 0);
        // the missing uqor arrives: it lands
        _arrive(address(0), 1);
        esc.deposit(t);
        assertEq(uint8(_status(esc.idOf(t))), uint8(ShopEscrow.Status.Held));
    }

    /// Coins that arrived for one entry cannot also count for another.
    function test_two_entries_cannot_claim_the_same_arrived_coins() public {
        ShopEscrow.Terms memory a = _terms();
        ShopEscrow.Terms memory b = _terms();
        b.salt = bytes32(uint256(2));
        _arrive(address(0), AMOUNT);
        bytes32 ida = esc.deposit(a);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, AMOUNT * WEI, 2 * AMOUNT * WEI));
        esc.deposit(b);
        assertEq(uint8(_status(esc.idOf(b))), uint8(ShopEscrow.Status.None));
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(esc.entry(ida).held, AMOUNT);
        // the same terms again are refused whatever has arrived
        _arrive(address(0), AMOUNT);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.EntryExists.selector, ida));
        esc.deposit(a);
        // and the second payment is there for the second entry
        bytes32 idb = esc.deposit(b);
        assertEq(esc.heldTotal(address(0)), 2 * AMOUNT * WEI);
        assertEq(esc.entry(idb).held, AMOUNT);
    }

    /// What arrived beyond an entry stays unheld: it backs no entry and a later deposit may claim it.
    function test_a_surplus_stays_unheld_and_a_later_deposit_claims_it() public {
        ShopEscrow.Terms memory a = _terms();
        ShopEscrow.Terms memory b = _terms();
        b.salt = bytes32(uint256(2));
        b.amount = 3_000_000;
        _arrive(address(0), AMOUNT + 3_000_000);
        esc.deposit(a);
        assertEq(esc.unheld(address(0)), 3_000_000, "the surplus is not held");
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        esc.deposit(b);
        assertEq(esc.unheld(address(0)), 0);
        assertEq(esc.heldTotal(address(0)), (AMOUNT + 3_000_000) * WEI);
        assertEq(address(esc).balance, esc.heldTotal(address(0)));
    }

    function test_a_partial_surplus_needs_the_rest_to_arrive() public {
        ShopEscrow.Terms memory a = _terms();
        ShopEscrow.Terms memory b = _terms();
        b.salt = bytes32(uint256(2));
        _arrive(address(0), AMOUNT + AMOUNT / 2);
        esc.deposit(a);
        assertEq(esc.unheld(address(0)), AMOUNT / 2);
        vm.expectRevert(
            abi.encodeWithSelector(ShopEscrow.NotArrived.selector, (AMOUNT + AMOUNT / 2) * WEI, 2 * AMOUNT * WEI)
        );
        esc.deposit(b);
        _arrive(address(0), AMOUNT / 2);
        esc.deposit(b);
        assertEq(esc.unheld(address(0)), 0);
    }

    /// Documented property, pinned: coins that arrive without a deposit in the same transaction belong to whoever
    /// deposits first, with their own refundTo. This is why the app sends the payment and the call as one transaction.
    function test_unheld_coins_go_to_whoever_deposits_first() public {
        _arrive(address(0), AMOUNT); // the buyer's payment, with no deposit after it
        ShopEscrow.Terms memory mine = _terms();
        mine.refundTo = stranger;
        mine.seller = dave;
        vm.prank(stranger);
        bytes32 id = esc.deposit(mine);
        vm.warp(mine.deliverBy + 1);
        esc.refundUndelivered(id);
        assertEq(stranger.balance, AMOUNT * WEI);
        assertEq(address(esc).balance, 0);
    }

    /// Donations and forced sends are unheld coins: they change no entry, and a payout takes exactly the entry's own.
    function test_a_donation_changes_no_entry_and_stays_out_of_payouts() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        vm.deal(address(esc), address(esc).balance + 7 ether); // a forced send
        assertEq(esc.unheld(address(0)), 7 ether / WEI);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        esc.release(id);
        assertEq(seller.balance, AMOUNT * WEI, "exactly the entry, not the donation");
        assertEq(address(esc).balance, 7 ether);
        assertEq(esc.unheld(address(0)), 7 ether / WEI);
    }

    function test_payouts_free_the_accounting_for_new_deposits() public {
        bytes32 id = _put(_terms());
        vm.warp(_now() + DELIVER_IN + 1);
        esc.refundUndelivered(id);
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(address(esc).balance, 0);
        assertEq(esc.unheld(address(0)), 0, "a payout leaves no phantom unheld coins");
        ShopEscrow.Terms memory again = _terms();
        again.salt = bytes32(uint256(5));
        _put(again);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
    }

    /// A QOR amount whose wei would overflow is a bad term, not an arithmetic panic; the largest amount that fits is
    /// let through to the arrival check.
    function test_a_huge_qor_amount_is_bad_terms_and_the_largest_that_fits_is_not() public {
        ShopEscrow.Terms memory t = _terms();
        uint256 biggest = type(uint256).max / WEI;
        t.amount = biggest + 1;
        _expectBad(t);
        t.amount = type(uint256).max;
        _expectBad(t);
        t.amount = biggest;
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), biggest * WEI));
        esc.deposit(t);
        // the stable coin has no wei factor: its amounts are limited only by what arrived
        ShopEscrow.Terms memory s = _stableTerms();
        s.amount = type(uint256).max;
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), type(uint256).max));
        esc.deposit(s);
    }

    /// A buyer who names the escrow as refundTo gives the coins back to the unheld pool: pinned so nobody is
    /// surprised, and the books still balance.
    function test_a_refundTo_of_the_escrow_itself_returns_the_coins_to_the_unheld_pool() public {
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(esc);
        bytes32 id = _put(t);
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(esc.unheld(address(0)), AMOUNT);
    }

    // =======================================================================================
    // deposit: the stable ERC-20
    // =======================================================================================

    function test_deposit_stable_after_coins_arrive() public {
        ShopEscrow.Terms memory t = _stableTerms();
        fusd.mint(buyer, AMOUNT);
        vm.prank(buyer);
        fusd.transfer(address(esc), AMOUNT); // a real transfer to the escrow first
        assertEq(esc.unheld(address(fusd)), AMOUNT);
        assertEq(esc.heldTotal(address(fusd)), 0);
        vm.prank(relayer);
        bytes32 id = esc.deposit(t);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Held));
        assertEq(e.token, address(fusd));
        assertEq(e.held, AMOUNT, "fUSD is stated in its own six decimals");
        assertEq(esc.heldTotal(address(fusd)), AMOUNT, "no wei factor for a token");
        assertEq(esc.unheld(address(fusd)), 0);
        assertEq(esc.heldTotal(address(0)), 0, "QOR is untouched");
    }

    function test_stable_not_arrived_and_not_claimable_twice() public {
        ShopEscrow.Terms memory a = _stableTerms();
        ShopEscrow.Terms memory b = _stableTerms();
        b.salt = bytes32(uint256(2));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), AMOUNT));
        esc.deposit(a);
        _arrive(address(fusd), AMOUNT);
        esc.deposit(a);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, AMOUNT, 2 * AMOUNT));
        esc.deposit(b);
        _arrive(address(fusd), AMOUNT - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, 2 * AMOUNT - 1, 2 * AMOUNT));
        esc.deposit(b);
        _arrive(address(fusd), 1);
        esc.deposit(b);
        assertEq(esc.heldTotal(address(fusd)), 2 * AMOUNT);
    }

    function test_a_stable_surplus_stays_unheld() public {
        ShopEscrow.Terms memory a = _stableTerms();
        ShopEscrow.Terms memory b = _stableTerms();
        b.salt = bytes32(uint256(2));
        _arrive(address(fusd), AMOUNT + 123);
        esc.deposit(a);
        assertEq(esc.unheld(address(fusd)), 123);
        b.amount = 123;
        esc.deposit(b);
        assertEq(esc.unheld(address(fusd)), 0);
    }

    /// The two tokens are counted apart: QOR cannot pay for a fUSD order or the other way round.
    function test_the_tokens_are_counted_apart() public {
        _arrive(address(0), AMOUNT);
        ShopEscrow.Terms memory s = _stableTerms();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), AMOUNT));
        esc.deposit(s);
        _arrive(address(fusd), AMOUNT);
        ShopEscrow.Terms memory q = _terms();
        esc.deposit(s);
        esc.deposit(q);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(esc.heldTotal(address(fusd)), AMOUNT);
    }

    function test_a_huge_stable_amount_is_not_arrived_or_refused_not_wrapped() public {
        ShopEscrow.Terms memory t = _stableTerms();
        t.amount = type(uint256).max;
        _arrive(address(fusd), 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(1), type(uint256).max));
        esc.deposit(t);
        // with something already held the sum would wrap: refused too
        _put(_stableTerms());
        vm.expectRevert(stdError.arithmeticError);
        esc.deposit(t);
    }

    function test_unknown_tokens_are_refused() public {
        MockERC20 other = new MockERC20();
        address[3] memory bad = [address(other), address(0xdead), address(esc)];
        for (uint256 i = 0; i < bad.length; i++) {
            ShopEscrow.Terms memory t = _terms();
            t.token = bad[i];
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.UnknownToken.selector, bad[i]));
            esc.deposit(t);
        }
        // the token is checked first, before the terms
        ShopEscrow.Terms memory both = _terms();
        both.token = address(other);
        both.amount = 0;
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.UnknownToken.selector, address(other)));
        esc.deposit(both);
    }

    // =======================================================================================
    // deposit: the terms
    // =======================================================================================

    function _expectBad(ShopEscrow.Terms memory t) internal {
        vm.expectRevert(ShopEscrow.BadTerms.selector);
        esc.deposit(t);
    }

    function test_every_bad_terms_path() public {
        _arrive(address(0), 10 * AMOUNT); // plenty: only the terms are at fault
        ShopEscrow.Terms memory t;

        t = _terms();
        t.amount = 0;
        _expectBad(t);
        t = _terms();
        t.seller = address(0);
        _expectBad(t);
        t = _terms();
        t.refundTo = address(0);
        _expectBad(t);
        // a deliver-by that is not in the future
        t = _terms();
        t.deliverBy = 0;
        _expectBad(t);
        t = _terms();
        t.deliverBy = _now() - 1;
        _expectBad(t);
        t = _terms();
        t.deliverBy = _now();
        _expectBad(t);
        // and one too far ahead
        t = _terms();
        t.deliverBy = _now() + 90 days + 1;
        _expectBad(t);
        t.deliverBy = type(uint64).max;
        _expectBad(t);
        // a refund window longer than a year
        t = _guaranteed(_terms(), 365 days + 1);
        _expectBad(t);
        t = _guaranteed(_terms(), type(uint64).max);
        _expectBad(t);
        // a guarantee needs the buyer's secret hash
        t = _terms();
        t.refundSeconds = 1 days;
        _expectBad(t);
        assertEq(esc.heldTotal(address(0)), 0, "nothing was held by any refused call");
    }

    function test_bad_terms_come_before_the_arrival_check() public {
        ShopEscrow.Terms memory t = _terms();
        t.amount = 0;
        _expectBad(t); // nothing arrived either: BadTerms, not NotArrived
    }

    function test_the_limits_of_the_terms_are_accepted() public {
        _arrive(address(0), 10 * AMOUNT);
        ShopEscrow.Terms memory t = _terms();
        t.deliverBy = _now() + 1; // the earliest
        t.salt = bytes32(uint256(11));
        bytes32 id = esc.deposit(t);
        assertEq(esc.entry(id).deliverBy, _now() + 1);

        t = _terms();
        t.deliverBy = _now() + 90 days; // the latest
        t.salt = bytes32(uint256(12));
        id = esc.deposit(t);
        assertEq(esc.entry(id).deliverBy, _now() + 90 days);

        t = _guaranteed(_terms(), 365 days); // the longest window
        t.salt = bytes32(uint256(13));
        id = esc.deposit(t);
        assertEq(esc.entry(id).refundUntil, _now() + 365 days);

        t = _guaranteed(_terms(), 1); // the shortest
        t.salt = bytes32(uint256(14));
        id = esc.deposit(t);
        assertEq(esc.entry(id).refundUntil, _now() + 1);
    }

    function test_a_guarantee_records_its_window_and_the_secret_hash() public {
        ShopEscrow.Terms memory t = _guaranteed(_terms(), WINDOW);
        bytes32 id = _put(t);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(e.refundUntil, _now() + WINDOW);
        assertEq(e.buyerSecretHash, keccak256(abi.encode(SECRET)));
    }

    /// A secret hash with no guarantee is stored and does nothing.
    function test_a_secret_hash_without_a_guarantee_gives_no_window() public {
        ShopEscrow.Terms memory t = _terms();
        t.buyerSecretHash = keccak256(abi.encode(SECRET));
        bytes32 id = _put(t);
        assertEq(esc.entry(id).refundUntil, 0);
        vm.expectRevert(ShopEscrow.NoGuarantee.selector);
        esc.claimRefund(id, SECRET);
    }

    function test_the_same_terms_twice_are_one_entry_and_a_new_salt_is_another() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _arrive(address(0), AMOUNT); // a second payment that arrived
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.EntryExists.selector, id));
        esc.deposit(t);
        assertEq(esc.unheld(address(0)), AMOUNT, "the refused deposit held nothing");
        ShopEscrow.Terms memory t2 = _terms();
        t2.salt = bytes32(uint256(2));
        bytes32 id2 = esc.deposit(t2);
        assertTrue(id2 != id);
        assertEq(esc.unheld(address(0)), 0);
        assertEq(esc.entry(id).held, AMOUNT);
        assertEq(esc.entry(id2).held, AMOUNT);
    }

    /// An id is never reusable, even once its money is gone: no replayed deposit can open a finished order again.
    function test_a_finished_entrys_terms_can_never_be_deposited_again() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _deliver(id);
        esc.release(id);
        _arrive(address(0), AMOUNT);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.EntryExists.selector, id));
        esc.deposit(t);

        ShopEscrow.Terms memory r = _terms();
        r.salt = bytes32(uint256(3));
        bytes32 rid = _put(r);
        _sellerRefund(rid, AMOUNT);
        _arrive(address(0), AMOUNT);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.EntryExists.selector, rid));
        esc.deposit(r);
    }

    function test_two_orders_of_one_commission_are_two_entries() public {
        ShopEscrow.Terms memory first = _terms();
        ShopEscrow.Terms memory rest = _terms();
        rest.orderRef = REF2;
        rest.amount = 2_000_000;
        bytes32 a = _put(first);
        bytes32 b = _put(rest);
        assertTrue(a != b);
        _deliver(a);
        esc.release(a);
        assertEq(uint8(_status(a)), uint8(ShopEscrow.Status.Released));
        assertEq(uint8(_status(b)), uint8(ShopEscrow.Status.Held), "the other entry did not move");
        assertEq(esc.heldTotal(address(0)), 2_000_000 * WEI);
        assertEq(seller.balance, AMOUNT * WEI);
    }

    // =======================================================================================
    // deliver
    // =======================================================================================

    function test_the_seller_records_the_delivery() public {
        bytes32 id = _put(_terms());
        uint256 nonce = esc.nonceOf(seller);
        vm.warp(_now() + 1 hours);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aDeliver(id, DELIVERY));
        vm.prank(relayer); // anyone may carry a signed delivery
        esc.deliver(id, seller, DELIVERY, d, s);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Delivered));
        assertEq(e.deliveredAt, _now());
        assertEq(e.deliveryHash, DELIVERY);
        assertEq(e.held, AMOUNT, "a delivery moves no money");
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(esc.nonceOf(seller), nonce + 1);
    }

    function test_the_named_delivery_helper_may_record_it() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        _deliverAs(id, agent);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Delivered));
        assertEq(esc.nonceOf(agent), 1);
        assertEq(esc.nonceOf(seller), 0, "the seller's nonce did not move");
    }

    function test_the_seller_may_still_deliver_when_a_helper_is_named() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        _deliver(id);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Delivered));
    }

    function test_nobody_else_may_deliver() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        // dave holds a key, and signs with it correctly: still not the seller or the helper
        uint64 d = _deadline();
        bytes memory s = _sig(esc, dave, d, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSellerOrDeliverer.selector, dave));
        esc.deliver(id, dave, DELIVERY, d, s);
        // the buyer (or any EVM sender) is not it either
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSellerOrDeliverer.selector, buyer));
        esc.deliver(id, buyer, DELIVERY, d, s);
        assertEq(esc.nonceOf(dave), 0, "a refused call burns no nonce");
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
    }

    /// With no helper named, address(0) is not one: the zero "helper" cannot be used to skip the check.
    function test_with_no_helper_named_the_zero_address_is_not_one() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSellerOrDeliverer.selector, address(0)));
        esc.deliver(id, address(0), DELIVERY, d, hex"00");
        // and a helper named for another order is not one here
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSellerOrDeliverer.selector, agent));
        esc.deliver(id, agent, DELIVERY, d, hex"00");
    }

    function test_a_forged_delivery_is_refused() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes memory forged = _forged(esc, seller, d, _aDeliver(id, DELIVERY), dave);
        vm.prank(seller); // even from the seller's own EVM account the PQ signature is what counts
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, forged);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
        assertEq(esc.nonceOf(seller), 0);
        // the helper's signature is forged the same way
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        bytes memory forged2 = _forged(esc, agent, d, _aDeliver(id2, DELIVERY), seller);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, agent));
        esc.deliver(id2, agent, DELIVERY, d, forged2);
    }

    function test_a_signature_for_another_hash_or_entry_does_not_deliver() public {
        bytes32 id = _put(_terms());
        ShopEscrow.Terms memory t2 = _terms();
        t2.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t2);
        uint64 d = _deadline();
        bytes memory other = _sig(esc, seller, d, _aDeliver(id, keccak256("another envelope")));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, other);
        bytes memory forId2 = _sig(esc, seller, d, _aDeliver(id2, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, forId2);
        // a refund signature is not a delivery signature
        bytes memory aRefund = _sig(esc, seller, d, _aRefund(id, 1));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, aRefund);
    }

    function test_an_expired_or_too_distant_delivery_is_refused() public {
        bytes32 id = _put(_terms());
        uint64 past = _now() - 1;
        bytes memory expired = _sig(esc, seller, past, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, past));
        esc.deliver(id, seller, DELIVERY, past, expired);
        uint64 far = _now() + 1 hours + 1;
        bytes memory tooFar = _sig(esc, seller, far, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, far, _now() + 1 hours));
        esc.deliver(id, seller, DELIVERY, far, tooFar);
        // a delivery held back by a relay stops working when its deadline passes
        uint64 d = _deadline();
        bytes memory held = _sig(esc, seller, d, _aDeliver(id, DELIVERY));
        vm.warp(_now() + VALID + 1);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, d));
        esc.deliver(id, seller, DELIVERY, d, held);
    }

    function test_a_signature_cannot_be_replayed_once_the_nonce_moved() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes memory held = _sig(esc, seller, d, _aDeliver(id, DELIVERY)); // signed at nonce 0
        _sellerRefund(id, 1); // the seller's next action uses nonce 0
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, held);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
    }

    function test_a_signature_for_another_escrow_does_not_deliver_here() public {
        ShopEscrow other = new ShopEscrow(address(fusd));
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _arriveAt(other, address(0), AMOUNT);
        assertEq(other.deposit(t), id, "the same terms have the same id in both");
        uint64 d = _deadline();
        bytes memory theirs = _sig(other, seller, d, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.deliver(id, seller, DELIVERY, d, theirs);
        other.deliver(id, seller, DELIVERY, d, theirs); // it is good where it was made
    }

    function test_a_delivery_in_the_wrong_state_is_refused() public {
        bytes32 none = keccak256("none");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.deliver(none, seller, DELIVERY, d, hex"00");

        bytes32 id = _put(_terms());
        _deliver(id);
        uint64 d2 = _deadline();
        bytes memory again = _sig(esc, seller, d2, _aDeliver(id, DELIVERY));
        vm.expectRevert(_wrong(ShopEscrow.Status.Delivered));
        esc.deliver(id, seller, DELIVERY, d2, again);

        esc.release(id);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.deliver(id, seller, DELIVERY, d2, again);

        ShopEscrow.Terms memory t = _terms();
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id2);
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.deliver(id2, seller, DELIVERY, d2, again);
    }

    /// The hash of the sealed envelope is recorded as given.
    function test_the_delivery_hash_is_recorded_as_signed() public {
        bytes32 id = _put(_terms());
        bytes32 h = keccak256("another envelope");
        uint64 d = _deadline();
        esc.deliver(id, seller, h, d, _sig(esc, seller, d, _aDeliver(id, h)));
        assertEq(esc.entry(id).deliveryHash, h);
    }

    function test_a_delivery_at_deliverBy_lands_and_blocks_the_undelivered_refund() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.warp(t.deliverBy);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, t.deliverBy));
        esc.refundUndelivered(id);
        _deliver(id);
        vm.warp(t.deliverBy + 1);
        vm.expectRevert(_wrong(ShopEscrow.Status.Delivered));
        esc.refundUndelivered(id);
    }

    // ---- the deliver-by is a promise: a late delivery is refused -------------------------------

    /// The last second is still on time; one second later the delivery is refused, with a valid signature or without.
    function test_a_delivery_is_allowed_at_deliverBy_and_refused_one_second_later() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 onTime = _put(t);
        ShopEscrow.Terms memory t2 = _terms();
        t2.salt = bytes32(uint256(2));
        bytes32 late = _put(t2);
        vm.warp(t.deliverBy - 1);
        _deliverAs(onTime, seller);
        assertEq(uint8(_status(onTime)), uint8(ShopEscrow.Status.Delivered));

        vm.warp(t.deliverBy); // the last second
        assertEq(esc.entry(late).deliverBy, t.deliverBy);
        uint256 nonce = esc.nonceOf(seller);
        _deliver(late);
        assertEq(uint8(_status(late)), uint8(ShopEscrow.Status.Delivered));
        assertEq(esc.entry(late).deliveredAt, t.deliverBy);
        assertEq(esc.nonceOf(seller), nonce + 1);

        ShopEscrow.Terms memory t3 = _terms();
        t3.deliverBy = _now() + 1 hours;
        t3.salt = bytes32(uint256(3));
        bytes32 tooLate = _put(t3);
        vm.warp(t3.deliverBy + 1);
        uint64 d = _deadline();
        bytes memory good = _sig(esc, seller, d, _aDeliver(tooLate, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t3.deliverBy));
        esc.deliver(tooLate, seller, DELIVERY, d, good);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t3.deliverBy));
        esc.deliver(tooLate, seller, DELIVERY, d, hex"00"); // refused before any signature is looked at
        assertEq(esc.nonceOf(seller), nonce + 1, "a refused late delivery burns no nonce");
        assertEq(uint8(_status(tooLate)), uint8(ShopEscrow.Status.Held));
    }

    /// TooLate comes after the state check and before the check of who delivers: a late call from nobody in particular
    /// is late, and a call on an entry that is not Held is a wrong state, not a late one.
    function test_the_order_of_the_late_check() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        bytes32 none = keccak256("none");
        uint64 d = _deadline();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.deliver(none, seller, DELIVERY, d, hex"00");

        vm.warp(t.deliverBy + 1);
        // late, whoever asks: the seller, the helper, a stranger, the zero address
        address[4] memory who = [seller, agent, stranger, address(0)];
        for (uint256 i = 0; i < who.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t.deliverBy));
            esc.deliver(id, who[i], DELIVERY, d, hex"00");
        }
        // a delivery that was made on time is a wrong state when sent again late
        ShopEscrow.Terms memory t2 = _terms();
        t2.salt = bytes32(uint256(2));
        t2.deliverBy = _now() + 1 hours;
        bytes32 id2 = _put(t2);
        _deliver(id2);
        vm.warp(t2.deliverBy + 1);
        vm.expectRevert(_wrong(ShopEscrow.Status.Delivered));
        esc.deliver(id2, seller, DELIVERY, d, hex"00");
        // a refunded entry is a wrong state too
        ShopEscrow.Terms memory t3 = _terms();
        t3.salt = bytes32(uint256(3));
        t3.deliverBy = _now() + 1 hours;
        bytes32 id3 = _put(t3);
        _sellerRefund(id3, AMOUNT);
        vm.warp(t3.deliverBy + 1);
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.deliver(id3, seller, DELIVERY, d, hex"00");
    }

    /// W7.4: "if nothing was recorded as delivered by deliverBy" the buyer gets everything back. A late delivery can no
    /// longer take that away (this was the failing finding test, now a rule).
    function test_a_late_delivery_cannot_take_the_undelivered_refund_away() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.warp(t.deliverBy + 1); // nothing was recorded by deliverBy
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t.deliverBy));
        esc.deliver(id, seller, DELIVERY, d, s);
        esc.refundUndelivered(id);
        assertEq(refundTo.balance, AMOUNT * WEI, "the buyer was not given the money back");
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
    }

    /// The helper named in the order is held to the same time.
    function test_the_helper_is_held_to_the_same_time() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        vm.warp(t.deliverBy);
        _deliverAs(id, agent); // the last second
        ShopEscrow.Terms memory t2 = _terms();
        t2.deliverer = agent;
        t2.salt = bytes32(uint256(2));
        t2.deliverBy = _now() + 1 hours;
        bytes32 id2 = _put(t2);
        vm.warp(t2.deliverBy + 1);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, agent, d, _aDeliver(id2, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t2.deliverBy));
        esc.deliver(id2, agent, DELIVERY, d, s);
    }

    // =======================================================================================
    // refund by the seller
    // =======================================================================================

    function test_the_seller_refunds_a_part_and_then_the_rest() public {
        bytes32 id = _put(_terms());
        uint256 part = 2_000_000;
        _sellerRefund(id, part);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Held), "a part leaves it open");
        assertEq(e.held, AMOUNT - part);
        assertEq(e.refunded, part);
        assertEq(esc.heldTotal(address(0)), (AMOUNT - part) * WEI, "heldTotal fell by exactly the payout");
        assertEq(refundTo.balance, part * WEI);
        assertEq(address(esc).balance, (AMOUNT - part) * WEI);
        assertEq(seller.balance, 0, "the seller was not paid");

        _sellerRefund(id, AMOUNT - part);
        e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Refunded));
        assertEq(e.held, 0);
        assertEq(e.refunded, AMOUNT);
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(address(esc).balance, 0);
    }

    function test_a_seller_refund_of_a_stable_order() public {
        bytes32 id = _put(_stableTerms());
        _sellerRefund(id, 1_000_000);
        assertEq(fusd.balanceOf(refundTo), 1_000_000);
        assertEq(esc.heldTotal(address(fusd)), AMOUNT - 1_000_000);
        _sellerRefund(id, AMOUNT - 1_000_000);
        assertEq(fusd.balanceOf(refundTo), AMOUNT);
        assertEq(fusd.balanceOf(address(esc)), 0);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
    }

    function test_a_refund_of_more_than_is_held_or_of_nothing_is_refused() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes memory big = _sig(esc, seller, d, _aRefund(id, AMOUNT + 1));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooMuch.selector, AMOUNT));
        esc.refund(id, seller, AMOUNT + 1, d, big);
        bytes memory zero = _sig(esc, seller, d, _aRefund(id, 0));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooMuch.selector, AMOUNT));
        esc.refund(id, seller, 0, d, zero);
        bytes memory max = _sig(esc, seller, d, _aRefund(id, type(uint256).max));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooMuch.selector, AMOUNT));
        esc.refund(id, seller, type(uint256).max, d, max);
        assertEq(esc.nonceOf(seller), 0, "a refused refund burns no nonce");
        // after a part, "more than held" means more than what is left
        _sellerRefund(id, AMOUNT - 10);
        uint64 d2 = _deadline();
        bytes memory more = _sig(esc, seller, d2, _aRefund(id, 11));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooMuch.selector, uint256(10)));
        esc.refund(id, seller, 11, d2, more);
        assertEq(esc.entry(id).held, 10);
        assertEq(refundTo.balance, (AMOUNT - 10) * WEI);
    }

    function test_a_forged_refund_is_refused() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes memory forged = _forged(esc, seller, d, _aRefund(id, AMOUNT), dave);
        vm.prank(refundTo); // the buyer's own account cannot do it either
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id, seller, AMOUNT, d, forged);
        // the delivery helper holds a key, but the seller's refund is the seller's alone
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        bytes memory byAgent = _forged(esc, seller, d, _aRefund(id2, AMOUNT), agent);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id2, seller, AMOUNT, d, byAgent);
        bytes memory agentOwn = _sig(esc, agent, d, _aRefund(id2, AMOUNT));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id2, seller, AMOUNT, d, agentOwn);
        assertEq(esc.entry(id).held, AMOUNT);
        assertEq(refundTo.balance, 0);
    }

    /// The relay names the signer in the calldata: naming anyone but the entry's seller is refused, with the seller's
    /// good signature or the other account's own, and nothing changes.
    function test_a_refund_naming_another_seller_is_refused_and_changes_nothing() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        // a real other account (dave has a key) signs the refund as himself and names himself
        bytes memory byDave = _sig(esc, dave, d, _aRefund(id, 1_000_000));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, 1_000_000, d, byDave);
        // the seller's own good signature, with another account named
        bytes memory bySeller = _sig(esc, seller, d, _aRefund(id, 1_000_000));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, 1_000_000, d, bySeller);
        // the buyer: the refund address, the depositor, and the zero address
        address[3] memory who = [refundTo, buyer, address(0)];
        for (uint256 i = 0; i < who.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, who[i]));
            esc.refund(id, who[i], 1_000_000, d, bySeller);
            vm.prank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, who[i]));
            esc.refund(id, who[i], 1_000_000, d, bySeller);
        }
        // the delivery helper is not the seller for a refund
        bytes memory byAgent = _sig(esc, agent, d, _aRefund(id, 1_000_000));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, agent));
        esc.refund(id, agent, 1_000_000, d, byAgent);
        // nothing moved: the entry, the books, the coins, the nonces
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Held));
        assertEq(e.held, AMOUNT);
        assertEq(e.refunded, 0);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(refundTo.balance, 0);
        assertEq(esc.nonceOf(seller), 0);
        assertEq(esc.nonceOf(dave), 0);
        assertEq(esc.nonceOf(agent), 0);
        // the same signatures then land with the right seller named
        esc.refund(id, seller, 1_000_000, d, bySeller);
        assertEq(esc.entry(id).refunded, 1_000_000);
    }

    /// The order of the checks in refund: the entry (NoEntry, WrongState), then who is named (NotSeller), then the
    /// amount (TooMuch), then the deadline and the signature.
    function test_the_order_of_the_checks_in_refund() public {
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes32 none = keccak256("none");
        // no entry: NoEntry, whoever is named
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.refund(none, dave, 1, d, hex"00");
        // a wrong seller beats the amount: too much, zero, and a good amount all say NotSeller
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, AMOUNT + 1, d, hex"00");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, 0, d, hex"00");
        // and beats the deadline and the signature: expired, too far, garbage
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, 1, _now() - 1, hex"00");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, dave));
        esc.refund(id, dave, 1, _now() + 1 days, hex"00");
        // the right seller: the amount comes next, then the deadline, then the signature
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooMuch.selector, AMOUNT));
        esc.refund(id, seller, AMOUNT + 1, _now() - 1, hex"00");
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, _now() - 1));
        esc.refund(id, seller, 1, _now() - 1, hex"00");
        bytes memory forged = _forged(esc, seller, d, _aRefund(id, 1), dave);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id, seller, 1, d, forged);
        // an entry that is finished says so before anyone's name is looked at
        _sellerRefund(id, AMOUNT);
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.refund(id, dave, 1, d, hex"00");
        ShopEscrow.Terms memory t = _terms();
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        _deliver(id2);
        esc.release(id2);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.refund(id2, dave, 1, d, hex"00");
        assertEq(esc.nonceOf(dave), 0);
    }

    /// An entry whose seller is a contract: the contract's address is the one to name.
    function test_a_refund_names_the_entrys_own_seller_whoever_that_is() public {
        RejectsEth contractSeller = new RejectsEth();
        _key(address(contractSeller));
        ShopEscrow.Terms memory t = _terms();
        t.seller = address(contractSeller);
        bytes32 id = _put(t);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, address(contractSeller), d, _aRefund(id, 1));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, seller));
        esc.refund(id, seller, 1, d, s);
        esc.refund(id, address(contractSeller), 1, d, s);
        assertEq(esc.entry(id).refunded, 1);
    }

    function test_a_refund_signature_binds_the_amount_the_entry_and_the_nonce() public {
        bytes32 id = _put(_terms());
        ShopEscrow.Terms memory t2 = _terms();
        t2.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t2);
        uint64 d = _deadline();
        bytes memory forTen = _sig(esc, seller, d, _aRefund(id, 10));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id, seller, 11, d, forTen);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id2, seller, 10, d, forTen);
        esc.refund(id, seller, 10, d, forTen);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.BadSignature.selector, seller));
        esc.refund(id, seller, 10, d, forTen); // the same signature, again
        assertEq(esc.entry(id).held, AMOUNT - 10);
    }

    function test_an_expired_or_too_distant_refund_is_refused() public {
        bytes32 id = _put(_terms());
        uint64 past = _now() - 1;
        bytes memory expired = _sig(esc, seller, past, _aRefund(id, 1));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.Expired.selector, past));
        esc.refund(id, seller, 1, past, expired);
        uint64 far = _now() + 1 hours + 1;
        bytes memory tooFar = _sig(esc, seller, far, _aRefund(id, 1));
        vm.expectRevert(abi.encodeWithSelector(PqAuth.DeadlineTooFar.selector, far, _now() + 1 hours));
        esc.refund(id, seller, 1, far, tooFar);
    }

    function test_the_seller_may_refund_after_delivery_until_release() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        _sellerRefund(id, 1_000_000);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Delivered), "still delivered, with less held");
        assertEq(e.held, AMOUNT - 1_000_000);
        esc.release(id);
        assertEq(seller.balance, (AMOUNT - 1_000_000) * WEI, "the seller is paid what is left");
        assertEq(refundTo.balance, 1_000_000 * WEI);
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    function test_a_refund_after_release_or_after_a_full_refund_is_refused() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        esc.release(id);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aRefund(id, 1));
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.refund(id, seller, 1, d, s);

        ShopEscrow.Terms memory t = _terms();
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        _sellerRefund(id2, AMOUNT);
        bytes memory s2 = _sig(esc, seller, d, _aRefund(id2, 1));
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.refund(id2, seller, 1, d, s2);

        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.refund(none, seller, 1, d, s2);
        assertEq(seller.balance, AMOUNT * WEI, "only the first entry paid the seller");
    }

    function test_the_whole_deposit_is_always_accounted_for() public {
        bytes32 id = _put(_terms());
        _sellerRefund(id, 1_234_567);
        _deliver(id);
        _sellerRefund(id, 765_433);
        esc.release(id);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(seller.balance + refundTo.balance, AMOUNT * WEI, "everything went to the seller or the buyer");
        assertEq(e.refunded, 1_234_567 + 765_433);
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    // =======================================================================================
    // refundUndelivered
    // =======================================================================================

    function test_nothing_is_refunded_before_deliverBy_and_everything_after() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, t.deliverBy));
        esc.refundUndelivered(id);
        vm.warp(t.deliverBy - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, t.deliverBy));
        esc.refundUndelivered(id);
        vm.warp(t.deliverBy);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, t.deliverBy));
        esc.refundUndelivered(id);
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Refunded));
        assertEq(e.held, 0);
        assertEq(e.refunded, AMOUNT);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    /// Anyone may call it, and the money can go nowhere but refundTo.
    function test_the_undelivered_refund_goes_only_to_refundTo_whoever_calls() public {
        bytes32 id = _put(_terms());
        vm.warp(_now() + DELIVER_IN + 1);
        address[5] memory others = [seller, buyer, stranger, relayer, agent];
        uint256[5] memory before_;
        for (uint256 i = 0; i < others.length; i++) {
            before_[i] = others[i].balance;
        }
        vm.prank(stranger);
        esc.refundUndelivered(id);
        assertEq(refundTo.balance, AMOUNT * WEI);
        for (uint256 i = 0; i < others.length; i++) {
            assertEq(others[i].balance, before_[i], "nobody else was paid");
        }
        assertEq(address(esc).balance, 0);
    }

    function test_the_undelivered_refund_of_a_stable_order() public {
        bytes32 id = _put(_stableTerms());
        vm.warp(_now() + DELIVER_IN + 1);
        vm.prank(stranger);
        esc.refundUndelivered(id);
        assertEq(fusd.balanceOf(refundTo), AMOUNT);
        assertEq(fusd.balanceOf(stranger), 0);
        assertEq(fusd.balanceOf(address(esc)), 0);
        assertEq(esc.heldTotal(address(fusd)), 0);
    }

    function test_no_undelivered_refund_after_delivery() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _deliver(id);
        vm.warp(t.deliverBy + 30 days);
        vm.expectRevert(_wrong(ShopEscrow.Status.Delivered));
        esc.refundUndelivered(id);
        assertEq(refundTo.balance, 0);
    }

    function test_the_undelivered_refund_returns_what_is_left_after_a_part_was_given_back() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _sellerRefund(id, 2_000_000);
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id);
        assertEq(refundTo.balance, AMOUNT * WEI, "the part and the rest add up to the deposit");
        assertEq(esc.entry(id).refunded, AMOUNT);
        assertEq(address(esc).balance, 0);
    }

    function test_the_undelivered_refund_cannot_be_taken_twice() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        _put(_copyWithSalt(t, 2)); // another entry's money sits in the escrow too
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id);
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.refundUndelivered(id);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(address(esc).balance, AMOUNT * WEI, "the other entry's money is untouched");
        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.refundUndelivered(none);
    }

    function _copyWithSalt(ShopEscrow.Terms memory t, uint256 salt) internal pure returns (ShopEscrow.Terms memory c) {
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
            salt: bytes32(salt)
        });
    }

    // =======================================================================================
    // claimRefund: the guaranteed refund
    // =======================================================================================

    function test_a_guaranteed_refund_with_the_secret() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        vm.warp(_now() + 1 days);
        vm.prank(refundTo);
        esc.claimRefund(id, SECRET);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Refunded));
        assertEq(e.held, 0);
        assertEq(e.refunded, AMOUNT);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    function test_a_guaranteed_refund_of_a_stable_order() public {
        bytes32 id = _put(_guaranteed(_stableTerms(), WINDOW));
        esc.claimRefund(id, SECRET);
        assertEq(fusd.balanceOf(refundTo), AMOUNT);
        assertEq(esc.heldTotal(address(fusd)), 0);
    }

    function test_no_guarantee_means_no_claim() public {
        bytes32 id = _put(_terms());
        vm.expectRevert(ShopEscrow.NoGuarantee.selector);
        esc.claimRefund(id, SECRET);
        vm.expectRevert(ShopEscrow.NoGuarantee.selector);
        esc.claimRefund(id, bytes32(0));
        assertEq(esc.entry(id).held, AMOUNT);
    }

    function test_a_wrong_secret_takes_nothing() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        bytes32[4] memory wrong =
            [bytes32(0), keccak256("guess"), keccak256(abi.encode(SECRET)), bytes32(uint256(SECRET) + 1)];
        for (uint256 i = 0; i < wrong.length; i++) {
            vm.expectRevert(ShopEscrow.WrongSecret.selector);
            esc.claimRefund(id, wrong[i]);
        }
        assertEq(esc.entry(id).held, AMOUNT);
        assertEq(refundTo.balance, 0);
    }

    /// The secret is a 32-byte word hashed as is: keccak256 of its 32 bytes, what the app stores as buyerSecretHash.
    function test_the_secret_hash_is_keccak256_of_the_32_bytes() public {
        ShopEscrow.Terms memory t = _terms();
        t.refundSeconds = WINDOW;
        t.buyerSecretHash = keccak256(abi.encodePacked(SECRET));
        bytes32 id = _put(t);
        esc.claimRefund(id, SECRET);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
    }

    function test_the_window_closes_after_refundUntil() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        uint64 until = esc.entry(id).refundUntil;
        assertEq(until, _now() + WINDOW);
        vm.warp(until + 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.WindowClosed.selector, until));
        esc.claimRefund(id, SECRET);
        // a wrong secret after the window is a closed window first
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.WindowClosed.selector, until));
        esc.claimRefund(id, bytes32(0));
        assertEq(esc.entry(id).held, AMOUNT);
    }

    function test_the_last_second_of_the_window_still_works() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        vm.warp(esc.entry(id).refundUntil);
        esc.claimRefund(id, SECRET);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
    }

    function test_a_guaranteed_refund_works_after_delivery_within_the_window() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        _deliver(id);
        vm.warp(_now() + 2 days);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, esc.entry(id).refundUntil));
        esc.release(id);
        esc.claimRefund(id, SECRET);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(seller.balance, 0, "a delivered, guaranteed order that was claimed pays the seller nothing");
    }

    function test_a_guaranteed_refund_works_after_deliverBy_passed_undelivered() public {
        ShopEscrow.Terms memory t = _guaranteed(_terms(), 30 days);
        bytes32 id = _put(t);
        vm.warp(t.deliverBy + 5 days);
        esc.claimRefund(id, SECRET);
        assertEq(refundTo.balance, AMOUNT * WEI);
    }

    /// The secret is not a key: whoever knows it only ever sends the money to refundTo.
    function test_whoever_reveals_the_secret_pays_only_refundTo() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        vm.prank(stranger);
        esc.claimRefund(id, SECRET);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(stranger.balance, 0);
        assertEq(seller.balance, 0);
    }

    function test_a_guaranteed_refund_takes_what_is_left_after_a_seller_refund() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        _sellerRefund(id, 1_000_000);
        esc.claimRefund(id, SECRET);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(esc.entry(id).refunded, AMOUNT);
        assertEq(address(esc).balance, 0);
    }

    function test_a_guaranteed_refund_cannot_be_claimed_twice_or_after_release_or_for_nothing() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        esc.claimRefund(id, SECRET);
        vm.expectRevert(_wrong(ShopEscrow.Status.Refunded));
        esc.claimRefund(id, SECRET);

        ShopEscrow.Terms memory t = _guaranteed(_terms(), WINDOW);
        t.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t);
        _deliver(id2);
        vm.warp(_now() + WINDOW + 1);
        esc.release(id2);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.claimRefund(id2, SECRET);

        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.claimRefund(none, SECRET);
    }

    // =======================================================================================
    // release
    // =======================================================================================

    function test_release_pays_the_seller_exactly() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        vm.prank(stranger); // anyone may call it
        esc.release(id);
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Released));
        assertEq(e.held, 0);
        assertEq(e.refunded, 0);
        assertEq(seller.balance, AMOUNT * WEI);
        assertEq(stranger.balance, 0);
        assertEq(refundTo.balance, 0);
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    function test_release_of_a_stable_order_pays_the_seller_in_the_token() public {
        bytes32 id = _put(_stableTerms());
        _deliver(id);
        esc.release(id);
        assertEq(fusd.balanceOf(seller), AMOUNT);
        assertEq(fusd.balanceOf(address(esc)), 0);
        assertEq(esc.heldTotal(address(fusd)), 0);
    }

    function test_nothing_is_released_before_delivery() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.expectRevert(_wrong(ShopEscrow.Status.Held));
        esc.release(id);
        vm.warp(t.deliverBy + 365 days); // however long it waits
        vm.expectRevert(_wrong(ShopEscrow.Status.Held));
        esc.release(id);
        assertEq(seller.balance, 0);
        bytes32 none = keccak256("none");
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NoEntry.selector, none));
        esc.release(none);
    }

    function test_nothing_is_released_during_the_guarantee_window() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        uint64 until = esc.entry(id).refundUntil;
        _deliver(id);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, until));
        esc.release(id);
        vm.warp(until - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, until));
        esc.release(id);
        vm.warp(until); // the buyer's last second is not the seller's first
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, until));
        esc.release(id);
        assertEq(seller.balance, 0);
        vm.warp(until + 1);
        esc.release(id);
        assertEq(seller.balance, AMOUNT * WEI);
    }

    function test_without_a_guarantee_release_is_due_at_delivery() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        esc.release(id); // same second
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Released));
    }

    function test_a_delivery_after_the_window_releases_at_once() public {
        bytes32 id = _put(_guaranteed(_terms(), 1 days));
        vm.warp(_now() + 2 days);
        _deliver(id);
        esc.release(id);
        assertEq(seller.balance, AMOUNT * WEI);
    }

    function test_release_twice_pays_once() public {
        bytes32 id = _put(_terms());
        _put(_copyWithSalt(_terms(), 2)); // other money in the escrow
        _deliver(id);
        esc.release(id);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.release(id);
        assertEq(seller.balance, AMOUNT * WEI);
        assertEq(address(esc).balance, AMOUNT * WEI, "the other entry is still all there");
    }

    function test_after_release_nothing_else_moves_the_entry() public {
        bytes32 id = _put(_guaranteed(_terms(), 1 days));
        _deliver(id);
        vm.warp(_now() + 1 days + 1);
        esc.release(id);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.refundUndelivered(id);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.claimRefund(id, SECRET);
        vm.expectRevert(_wrong(ShopEscrow.Status.Released));
        esc.release(id);
    }

    function test_a_payout_to_a_contract_that_refuses_coins_fails_and_changes_nothing() public {
        RejectsEth rej = new RejectsEth();
        _key(address(rej));
        ShopEscrow.Terms memory t = _terms();
        t.seller = address(rej);
        bytes32 id = _put(t);
        _deliverAs(id, address(rej));
        ShopEscrow.Entry memory before_ = esc.entry(id);
        uint256 total = esc.heldTotal(address(0));
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        esc.release(id);
        ShopEscrow.Entry memory after_ = esc.entry(id);
        assertEq(uint8(after_.status), uint8(ShopEscrow.Status.Delivered), "state rolled back");
        assertEq(after_.held, before_.held);
        assertEq(esc.heldTotal(address(0)), total);
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(address(rej).balance, 0);
        // the seller can still give it back, signed: the money is not lost
        uint64 d = _deadline();
        bytes memory s = _sig(esc, address(rej), d, _aRefund(id, AMOUNT));
        esc.refund(id, address(rej), AMOUNT, d, s);
        assertEq(refundTo.balance, AMOUNT * WEI);
    }

    function test_a_refund_to_a_contract_that_refuses_coins_fails_and_changes_nothing() public {
        RejectsEth rej = new RejectsEth();
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(rej);
        bytes32 id = _put(t);
        // a part given back by the seller fails: the whole call reverts and burns no nonce
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aRefund(id, 1));
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        esc.refund(id, seller, 1, d, s);
        assertEq(esc.nonceOf(seller), 0);
        assertEq(esc.entry(id).held, AMOUNT);
        // delivery and release are not held up by a buyer whose refund address refuses coins
        _deliver(id);
        esc.release(id);
        assertEq(seller.balance, AMOUNT * WEI);
    }

    function test_an_undelivered_refund_to_a_contract_that_refuses_coins_fails_and_changes_nothing() public {
        RejectsEth rej = new RejectsEth();
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(rej);
        bytes32 id = _put(t);
        vm.warp(t.deliverBy + 1);
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        esc.refundUndelivered(id);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
        assertEq(esc.entry(id).held, AMOUNT);
        assertEq(esc.entry(id).refunded, 0);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(address(esc).balance, AMOUNT * WEI);
        // the deliver-by has passed: the seller can no longer deliver, so the entry stays Held, refundable by the seller
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aDeliver(id, DELIVERY));
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t.deliverBy));
        esc.deliver(id, seller, DELIVERY, d, s);
    }

    // =======================================================================================
    // the stable coin's own failures
    // =======================================================================================

    function test_a_token_that_returns_nothing_is_paid_out() public {
        MockERC20NoBool token = new MockERC20NoBool();
        ShopEscrow e = new ShopEscrow(address(token));
        ShopEscrow.Terms memory t = _terms();
        t.token = address(token);
        token.mint(address(e), AMOUNT);
        bytes32 id = e.deposit(t);
        vm.warp(t.deliverBy + 1);
        e.refundUndelivered(id);
        assertEq(token.balanceOf(refundTo), AMOUNT);
        assertEq(token.balanceOf(address(e)), 0);
        assertEq(e.heldTotal(address(token)), 0);
        assertEq(uint8(e.entry(id).status), uint8(ShopEscrow.Status.Refunded));
    }

    function test_a_token_that_returns_false_fails_the_payout_and_changes_nothing() public {
        MockERC20False token = new MockERC20False();
        ShopEscrow e = new ShopEscrow(address(token));
        ShopEscrow.Terms memory t = _terms();
        t.token = address(token);
        token.mint(address(e), AMOUNT);
        bytes32 id = e.deposit(t);
        vm.warp(t.deliverBy + 1);
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        e.refundUndelivered(id);
        assertEq(uint8(e.entry(id).status), uint8(ShopEscrow.Status.Held));
        assertEq(e.entry(id).held, AMOUNT);
        assertEq(e.heldTotal(address(token)), AMOUNT);
        assertEq(token.balanceOf(address(e)), AMOUNT);
    }

    function test_a_token_that_reverts_fails_the_payout_and_changes_nothing() public {
        MockERC20Reverting token = new MockERC20Reverting();
        ShopEscrow e = new ShopEscrow(address(token));
        ShopEscrow.Terms memory t = _terms();
        t.token = address(token);
        token.mint(address(e), AMOUNT);
        bytes32 id = e.deposit(t);
        uint64 d = _deadline();
        e.deliver(id, seller, DELIVERY, d, _sig(e, seller, d, _aDeliver(id, DELIVERY)));
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        e.release(id);
        assertEq(uint8(e.entry(id).status), uint8(ShopEscrow.Status.Delivered));
        assertEq(e.heldTotal(address(token)), AMOUNT);
    }

    /// A payout whose answer is not a bool (one byte, or a word that is neither 0 nor 1) does not pay out silently:
    /// it reverts, and the entry is untouched.
    function test_a_token_with_a_garbled_answer_does_not_pay_out() public {
        MockERC20Garbage token = new MockERC20Garbage();
        ShopEscrow e = new ShopEscrow(address(token));
        ShopEscrow.Terms memory t = _terms();
        t.token = address(token);
        token.mint(address(e), AMOUNT);
        bytes32 id = e.deposit(t);
        vm.warp(t.deliverBy + 1);
        for (uint8 mode = 0; mode < 2; mode++) {
            token.setMode(mode);
            vm.expectRevert();
            e.refundUndelivered(id);
            assertEq(uint8(e.entry(id).status), uint8(ShopEscrow.Status.Held));
            assertEq(token.balanceOf(address(e)), AMOUNT, "the transfer was rolled back with the revert");
            assertEq(e.heldTotal(address(token)), AMOUNT);
        }
    }

    /// If the escrow's tokens vanished (a token that burns or blocks), a payout fails rather than pay from others.
    function test_a_payout_the_escrow_cannot_cover_fails() public {
        bytes32 id = _put(_stableTerms());
        vm.prank(address(esc));
        fusd.transfer(stranger, AMOUNT); // the token takes the money away behind the escrow's back
        vm.warp(_now() + DELIVER_IN + 1);
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        esc.refundUndelivered(id);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
        assertEq(esc.heldTotal(address(fusd)), AMOUNT);
    }

    // =======================================================================================
    // re-entrancy
    // =======================================================================================

    /// Every way back in during a payout: all the money-moving functions and deposit.
    function _reentry(ShopEscrow e, bytes32 id) internal view returns (ReentrantActor.Call[] memory c) {
        ShopEscrow.Terms memory t = _terms();
        t.salt = bytes32(uint256(99));
        c = new ReentrantActor.Call[](5);
        c[0] = ReentrantActor.Call(address(e), abi.encodeCall(e.refund, (id, seller, 1, _now() + 1, hex"00")));
        c[1] = ReentrantActor.Call(address(e), abi.encodeCall(e.release, (id)));
        c[2] = ReentrantActor.Call(address(e), abi.encodeCall(e.claimRefund, (id, SECRET)));
        c[3] = ReentrantActor.Call(address(e), abi.encodeCall(e.refundUndelivered, (id)));
        c[4] = ReentrantActor.Call(address(e), abi.encodeCall(e.deposit, (t)));
    }

    function _assertAllRefused(ReentrantActor a) internal view {
        assertEq(a.hits(), 1, "the payout reached the account once");
        assertEq(a.count(), 5, "every way back in was tried");
        for (uint256 i = 0; i < 5; i++) {
            (bool ok, bytes memory ret) = a.answer(i);
            assertFalse(ok, "a re-entry landed");
            assertEq(ret, abi.encodeWithSelector(ShopEscrow.Reentrant.selector), "refused for another reason");
        }
    }

    function test_no_re_entry_during_the_undelivered_refund_payout() public {
        ReentrantActor actor = new ReentrantActor();
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(actor);
        bytes32 id = _put(t);
        actor.arm(_reentry(esc, id), false);
        vm.warp(t.deliverBy + 1);
        esc.refundUndelivered(id);
        _assertAllRefused(actor);
        assertEq(address(actor).balance, AMOUNT * WEI, "paid once, in full");
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Refunded));
        assertEq(esc.entry(id).refunded, AMOUNT);
        // the lock is released afterwards: the escrow works again
        _put(_copyWithSalt(_terms(), 7));
    }

    function test_no_re_entry_during_a_guaranteed_refund_payout() public {
        ReentrantActor actor = new ReentrantActor();
        ShopEscrow.Terms memory t = _guaranteed(_terms(), WINDOW);
        t.refundTo = address(actor);
        bytes32 id = _put(t);
        actor.arm(_reentry(esc, id), false);
        esc.claimRefund(id, SECRET);
        _assertAllRefused(actor);
        assertEq(address(actor).balance, AMOUNT * WEI);
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    function test_no_re_entry_during_a_seller_refund_payout() public {
        ReentrantActor actor = new ReentrantActor();
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(actor);
        bytes32 id = _put(t);
        actor.arm(_reentry(esc, id), false);
        _sellerRefund(id, 2_000_000);
        _assertAllRefused(actor);
        assertEq(address(actor).balance, 2_000_000 * WEI);
        assertEq(address(esc).balance, (AMOUNT - 2_000_000) * WEI, "the rest is still held");
        assertEq(esc.entry(id).held, AMOUNT - 2_000_000);
        assertEq(esc.heldTotal(address(0)), (AMOUNT - 2_000_000) * WEI);
    }

    function test_no_re_entry_during_the_release_payout() public {
        ReentrantActor actor = new ReentrantActor();
        _key(address(actor));
        ShopEscrow.Terms memory t = _terms();
        t.seller = address(actor);
        bytes32 id = _put(t);
        _deliverAs(id, address(actor));
        actor.arm(_reentry(esc, id), false);
        esc.release(id);
        _assertAllRefused(actor);
        assertEq(address(actor).balance, AMOUNT * WEI, "the seller was paid once");
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Released));
    }

    /// A recipient that passes the refusal on makes the payout fail: the entry stays as it was and the money stays in.
    function test_a_re_entry_the_recipient_cannot_use_fails_the_payout_and_conserves_funds() public {
        ReentrantActor actor = new ReentrantActor();
        ShopEscrow.Terms memory t = _terms();
        t.refundTo = address(actor);
        bytes32 id = _put(t);
        ReentrantActor.Call[] memory calls = _reentry(esc, id);
        actor.arm(calls, true);
        vm.warp(t.deliverBy + 1);
        vm.expectRevert(ShopEscrow.PayoutFailed.selector);
        esc.refundUndelivered(id);
        assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Held));
        assertEq(esc.entry(id).held, AMOUNT);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(address(actor).balance, 0);
        // disarmed, the same call pays out normally: nothing was lost or double counted
        actor.arm(new ReentrantActor.Call[](0), false);
        esc.refundUndelivered(id);
        assertEq(address(actor).balance, AMOUNT * WEI);
        assertEq(address(esc).balance, 0);
    }

    /// The same through a token with a receiver hook (ERC-777 style).
    function test_no_re_entry_through_a_token_hook() public {
        MockERC20Hook hook = new MockERC20Hook();
        ShopEscrow e = new ShopEscrow(address(hook));
        ReentrantActor actor = new ReentrantActor();
        ShopEscrow.Terms memory t = _terms();
        t.token = address(hook);
        t.refundTo = address(actor);
        hook.mint(address(e), AMOUNT);
        bytes32 id = e.deposit(t);
        actor.arm(_reentry(e, id), false);
        vm.warp(t.deliverBy + 1);
        e.refundUndelivered(id);
        _assertAllRefused(actor);
        assertEq(hook.balanceOf(address(actor)), AMOUNT);
        assertEq(hook.balanceOf(address(e)), 0);
        assertEq(e.heldTotal(address(hook)), 0);
        assertEq(uint8(e.entry(id).status), uint8(ShopEscrow.Status.Refunded));
    }

    // =======================================================================================
    // the escrow needs no post-quantum precompile to give money back
    // =======================================================================================

    /// Only the seller's own actions need a signature. If the precompiles are silent, the buyer's refunds and the
    /// release still work, and the seller's signed actions fail cleanly.
    function test_money_leaves_without_the_precompiles_and_signed_actions_fail_cleanly() public {
        ShopEscrow.Terms memory g = _guaranteed(_terms(), WINDOW);
        bytes32 idGuaranteed = _put(g);
        ShopEscrow.Terms memory u = _terms();
        u.salt = bytes32(uint256(2));
        bytes32 idUndelivered = _put(u);
        ShopEscrow.Terms memory r = _terms();
        r.salt = bytes32(uint256(3));
        bytes32 idRelease = _put(r);
        _deliver(idRelease);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aRefund(idUndelivered, 1));

        vm.etch(address(0x0A02), hex"");
        vm.etch(address(0x0A01), hex"");
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, seller));
        esc.refund(idUndelivered, seller, 1, d, s);
        vm.expectRevert(abi.encodeWithSelector(PqAuth.NoPqKey.selector, seller));
        esc.deliver(idUndelivered, seller, DELIVERY, d, s);

        esc.claimRefund(idGuaranteed, SECRET);
        esc.release(idRelease);
        vm.warp(u.deliverBy + 1);
        esc.refundUndelivered(idUndelivered);
        assertEq(address(esc).balance, 0);
        assertEq(refundTo.balance, 2 * AMOUNT * WEI);
        assertEq(seller.balance, AMOUNT * WEI);
    }

    // =======================================================================================
    // status transitions, in one table
    // =======================================================================================

    function test_the_status_path_of_each_ending() public {
        // None -> Held -> Delivered -> Released
        bytes32 a = _put(_terms());
        assertEq(uint8(_status(a)), uint8(ShopEscrow.Status.Held));
        _deliver(a);
        assertEq(uint8(_status(a)), uint8(ShopEscrow.Status.Delivered));
        esc.release(a);
        assertEq(uint8(_status(a)), uint8(ShopEscrow.Status.Released));
        // None -> Held -> Refunded (undelivered)
        ShopEscrow.Terms memory tb = _copyWithSalt(_terms(), 2);
        bytes32 b = _put(tb);
        vm.warp(tb.deliverBy + 1);
        esc.refundUndelivered(b);
        assertEq(uint8(_status(b)), uint8(ShopEscrow.Status.Refunded));
        // None -> Held -> Delivered -> Refunded (guaranteed claim)
        bytes32 c = _put(_guaranteed(_copyWithSalt(_terms(), 3), WINDOW));
        _deliver(c);
        esc.claimRefund(c, SECRET);
        assertEq(uint8(_status(c)), uint8(ShopEscrow.Status.Refunded));
        // None -> Held -> Refunded in two parts by the seller
        bytes32 d = _put(_copyWithSalt(_terms(), 4));
        _sellerRefund(d, 1);
        assertEq(uint8(_status(d)), uint8(ShopEscrow.Status.Held));
        _sellerRefund(d, AMOUNT - 1);
        assertEq(uint8(_status(d)), uint8(ShopEscrow.Status.Refunded));
        // every ending is final: nothing changes the entry again
        bytes32[4] memory ids = [a, b, c, d];
        for (uint256 i = 0; i < ids.length; i++) {
            ShopEscrow.Status st = _status(ids[i]);
            vm.expectRevert(_wrong(st));
            esc.release(ids[i]);
            vm.expectRevert(_wrong(st));
            esc.refundUndelivered(ids[i]);
            vm.expectRevert(_wrong(st));
            esc.claimRefund(ids[i], SECRET);
        }
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }
}

/// The exact events of every write, and nothing more. The indexer and the apps rebuild an order's history from these
/// logs alone.
contract ShopEscrowEventsTest is ShopBase {
    function _deposited(bytes32 id, ShopEscrow.Terms memory t, uint64 refundUntil) internal pure returns (Want memory) {
        return Want(
            _t(ShopEscrow.Deposited.selector, id, t.orderRef, _a(t.seller)),
            abi.encode(t.token, t.amount, t.refundTo, t.deliverBy, refundUntil)
        );
    }

    function _delivered(bytes32 id, address by, bytes32 h, uint64 at) internal pure returns (Want memory) {
        return Want(_t(ShopEscrow.Delivered.selector, id, _a(by)), abi.encode(h, at));
    }

    function _refunded(bytes32 id, address to, uint256 amount, bytes32 reason) internal pure returns (Want memory) {
        return Want(_t(ShopEscrow.Refunded.selector, id, _a(to)), abi.encode(amount, reason));
    }

    function _released(bytes32 id, address to, uint256 amount, uint64 at) internal pure returns (Want memory) {
        return Want(_t(ShopEscrow.Released.selector, id, _a(to)), abi.encode(amount, at));
    }

    function test_deposit_emits_exactly_deposited_for_qor() public {
        ShopEscrow.Terms memory t = _terms();
        _arrive(address(0), AMOUNT);
        bytes32 id = esc.idOf(t);
        vm.recordLogs();
        esc.deposit(t);
        _exactly(address(esc), _one(_deposited(id, t, 0)));
    }

    function test_deposit_emits_exactly_deposited_for_the_stable_coin_with_a_guarantee() public {
        ShopEscrow.Terms memory t = _guaranteed(_stableTerms(), WINDOW);
        t.deliverer = agent;
        _arrive(address(fusd), AMOUNT);
        bytes32 id = esc.idOf(t);
        vm.recordLogs();
        esc.deposit(t);
        _exactly(address(esc), _one(_deposited(id, t, _now() + WINDOW)));
    }

    function test_a_refused_deposit_emits_nothing() public {
        ShopEscrow.Terms memory t = _terms();
        vm.recordLogs();
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, uint256(0), AMOUNT * WEI));
        esc.deposit(t);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_deliver_emits_exactly_delivered_for_the_seller_and_the_helper() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverer = agent;
        bytes32 id = _put(t);
        vm.recordLogs();
        _deliver(id);
        _exactly(address(esc), _one(_delivered(id, seller, DELIVERY, _now())));

        ShopEscrow.Terms memory t2 = _terms();
        t2.deliverer = agent;
        t2.salt = bytes32(uint256(2));
        bytes32 id2 = _put(t2);
        vm.warp(_now() + 5 minutes);
        vm.recordLogs();
        _deliverAs(id2, agent);
        _exactly(address(esc), _one(_delivered(id2, agent, DELIVERY, _now())));
    }

    function test_a_seller_refund_emits_exactly_refunded_with_the_reason_seller() public {
        bytes32 id = _put(_terms());
        vm.recordLogs();
        _sellerRefund(id, 2_000_000);
        _exactly(address(esc), _one(_refunded(id, refundTo, 2_000_000, "seller")));
        vm.recordLogs();
        _sellerRefund(id, AMOUNT - 2_000_000);
        _exactly(address(esc), _one(_refunded(id, refundTo, AMOUNT - 2_000_000, "seller")));
    }

    function test_the_undelivered_refund_emits_exactly_refunded_with_the_reason_undelivered() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.warp(t.deliverBy + 1);
        vm.recordLogs();
        esc.refundUndelivered(id);
        _exactly(address(esc), _one(_refunded(id, refundTo, AMOUNT, "undelivered")));
    }

    function test_the_guaranteed_refund_emits_exactly_refunded_with_the_reason_guaranteed() public {
        bytes32 id = _put(_guaranteed(_terms(), WINDOW));
        vm.recordLogs();
        esc.claimRefund(id, SECRET);
        _exactly(address(esc), _one(_refunded(id, refundTo, AMOUNT, "guaranteed")));
    }

    function test_a_stable_payout_emits_only_the_escrows_own_event() public {
        bytes32 id = _put(_guaranteed(_stableTerms(), WINDOW));
        vm.recordLogs();
        esc.claimRefund(id, SECRET);
        _exactly(address(esc), _one(_refunded(id, refundTo, AMOUNT, "guaranteed")));
    }

    function test_release_emits_exactly_released() public {
        bytes32 id = _put(_terms());
        _deliver(id);
        vm.warp(_now() + 1 hours);
        vm.recordLogs();
        esc.release(id);
        _exactly(address(esc), _one(_released(id, seller, AMOUNT, _now())));
    }

    function test_release_after_a_part_refund_reports_what_was_paid() public {
        bytes32 id = _put(_terms());
        _sellerRefund(id, 1_000_000);
        _deliver(id);
        vm.recordLogs();
        esc.release(id);
        _exactly(address(esc), _one(_released(id, seller, AMOUNT - 1_000_000, _now())));
    }

    function test_failed_calls_emit_nothing() public {
        bytes32 id = _put(_terms());
        vm.recordLogs();
        vm.expectRevert(_wrong(ShopEscrow.Status.Held));
        esc.release(id);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, esc.entry(id).deliverBy));
        esc.refundUndelivered(id);
        vm.expectRevert(ShopEscrow.NoGuarantee.selector);
        esc.claimRefund(id, SECRET);
        assertEq(vm.getRecordedLogs().length, 0);
    }
}

/// Fuzz tests: amounts and times against rules stated independently of the code.
contract ShopEscrowFuzzTest is ShopBase {
    /// QOR amounts are uqor, 10^12 wei each: a deposit lands exactly when the balance holds the whole uqor.
    function testFuzz_qor_units(uint256 amount, uint256 dust) public {
        amount = bound(amount, 1, 1e15);
        dust = bound(dust, 0, WEI - 1);
        ShopEscrow.Terms memory t = _terms();
        t.amount = amount;
        vm.deal(address(esc), amount * WEI - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, amount * WEI - 1, amount * WEI));
        esc.deposit(t);
        vm.deal(address(esc), amount * WEI + dust);
        assertEq(esc.unheld(address(0)), amount);
        esc.deposit(t);
        assertEq(esc.heldTotal(address(0)), amount * WEI);
        assertEq(esc.unheld(address(0)), 0);
        assertEq(address(esc).balance, amount * WEI + dust);
    }

    function testFuzz_stable_units(uint256 amount, uint256 surplus) public {
        amount = bound(amount, 1, type(uint128).max);
        surplus = bound(surplus, 0, type(uint128).max);
        ShopEscrow.Terms memory t = _stableTerms();
        t.amount = amount;
        _arrive(address(fusd), amount - 1);
        vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotArrived.selector, amount - 1, amount));
        esc.deposit(t);
        _arrive(address(fusd), 1 + surplus);
        esc.deposit(t);
        assertEq(esc.heldTotal(address(fusd)), amount);
        assertEq(esc.unheld(address(fusd)), surplus);
    }

    /// A second entry lands exactly when the coins that arrived cover both.
    function testFuzz_two_entries_never_overdraw(uint256 a, uint256 b, uint256 arrived, bool qor) public {
        a = bound(a, 1, 1e12);
        b = bound(b, 1, 1e12);
        arrived = bound(arrived, a, a + b + 1);
        address token = qor ? address(0) : address(fusd);
        ShopEscrow.Terms memory ta = _terms();
        ta.token = token;
        ta.amount = a;
        ShopEscrow.Terms memory tb = _copyOf(ta);
        tb.amount = b;
        tb.salt = bytes32(uint256(2));
        _arrive(token, arrived);
        esc.deposit(ta);
        if (arrived >= a + b) {
            esc.deposit(tb);
            assertEq(esc.heldTotal(token), _units(token, a + b));
        } else {
            vm.expectRevert(
                abi.encodeWithSelector(ShopEscrow.NotArrived.selector, _units(token, arrived), _units(token, a + b))
            );
            esc.deposit(tb);
            assertEq(esc.heldTotal(token), _units(token, a));
        }
        assertGe(_bal(token, address(esc)), esc.heldTotal(token));
    }

    function _copyOf(ShopEscrow.Terms memory t) internal pure returns (ShopEscrow.Terms memory c) {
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

    /// The terms rule, written out: deliverBy in (now, now + 90 days], a window of at most a year, a secret hash for
    /// any window, an amount, a seller and a refund address.
    function testFuzz_the_terms_rule(
        uint64 deliverIn,
        uint64 refundSeconds,
        bytes32 secretHash,
        uint256 amount,
        bool zeroSeller,
        bool zeroRefundTo
    ) public {
        deliverIn = uint64(bound(deliverIn, 0, 91 days));
        refundSeconds = uint64(bound(refundSeconds, 0, 366 days));
        amount = bound(amount, 0, 1e12);
        ShopEscrow.Terms memory t = _terms();
        t.deliverBy = _now() + deliverIn; // deliverIn 0 is "now": refused
        t.refundSeconds = refundSeconds;
        t.buyerSecretHash = secretHash;
        t.amount = amount;
        if (zeroSeller) t.seller = address(0);
        if (zeroRefundTo) t.refundTo = address(0);
        bool valid = amount != 0 && !zeroSeller && !zeroRefundTo && deliverIn >= 1 && deliverIn <= 90 days
            && refundSeconds <= 365 days && (refundSeconds == 0 || secretHash != bytes32(0));
        _arrive(address(0), amount + 1);
        if (!valid) {
            vm.expectRevert(ShopEscrow.BadTerms.selector);
            esc.deposit(t);
            assertEq(esc.heldTotal(address(0)), 0);
        } else {
            bytes32 id = esc.deposit(t);
            assertEq(esc.entry(id).refundUntil, refundSeconds == 0 ? 0 : _now() + refundSeconds);
            assertEq(esc.entry(id).deliverBy, _now() + deliverIn);
        }
    }

    /// The undelivered refund is open exactly after deliverBy, and nothing before it.
    function testFuzz_the_undelivered_refund_window(uint64 wait) public {
        wait = uint64(bound(wait, 0, 2 * DELIVER_IN));
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.warp(_now() + wait);
        if (_now() <= t.deliverBy) {
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, t.deliverBy));
            esc.refundUndelivered(id);
            assertEq(esc.entry(id).held, AMOUNT);
        } else {
            esc.refundUndelivered(id);
            assertEq(refundTo.balance, AMOUNT * WEI);
        }
    }

    /// A delivery lands exactly while the deliver-by has not passed; if it is refused, the undelivered refund is open.
    function testFuzz_the_delivery_window(uint64 wait) public {
        wait = uint64(bound(wait, 0, 2 * DELIVER_IN));
        ShopEscrow.Terms memory t = _terms();
        bytes32 id = _put(t);
        vm.warp(_now() + wait);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aDeliver(id, DELIVERY));
        if (_now() > t.deliverBy) {
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.TooLate.selector, t.deliverBy));
            esc.deliver(id, seller, DELIVERY, d, s);
            esc.refundUndelivered(id);
            assertEq(refundTo.balance, AMOUNT * WEI);
        } else {
            esc.deliver(id, seller, DELIVERY, d, s);
            assertEq(uint8(_status(id)), uint8(ShopEscrow.Status.Delivered));
            vm.expectRevert(_wrong(ShopEscrow.Status.Delivered));
            esc.refundUndelivered(id);
        }
    }

    /// After a delivery, at every instant exactly one of "the buyer may claim" and "the seller may be paid" is open:
    /// the buyer up to and including refundUntil, the seller from the next second. Never both, never neither.
    function testFuzz_claim_and_release_never_overlap(uint64 window, uint64 wait, bool guaranteed) public {
        window = uint64(bound(window, 1, 365 days));
        wait = uint64(bound(wait, 0, 400 days));
        ShopEscrow.Terms memory t = guaranteed ? _guaranteed(_terms(), window) : _terms();
        t.deliverBy = _now() + 90 days;
        bytes32 id = _put(t);
        _deliver(id);
        vm.warp(_now() + wait);
        uint64 until = esc.entry(id).refundUntil;
        bool claimOpen = guaranteed && _now() <= until;
        bool releaseOpen = !guaranteed || _now() > until;
        assertTrue(claimOpen != releaseOpen);
        uint256 snap = vm.snapshotState();
        if (guaranteed) {
            if (claimOpen) {
                esc.claimRefund(id, SECRET);
                assertEq(refundTo.balance, AMOUNT * WEI);
            } else {
                vm.expectRevert(abi.encodeWithSelector(ShopEscrow.WindowClosed.selector, until));
                esc.claimRefund(id, SECRET);
            }
        }
        vm.revertToState(snap);
        if (releaseOpen) {
            esc.release(id);
            assertEq(seller.balance, AMOUNT * WEI);
        } else {
            vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotYet.selector, until));
            esc.release(id);
            assertEq(seller.balance, 0);
        }
    }

    /// Any split of a deposit into seller refunds and a last release adds up to the deposit, to the wei.
    function testFuzz_refunds_and_release_add_up_to_the_deposit(uint256 amount, uint256 p1, uint256 p2, bool qor)
        public
    {
        amount = bound(amount, 2, 1e12);
        p1 = bound(p1, 1, amount - 1);
        p2 = bound(p2, 0, amount - p1);
        address token = qor ? address(0) : address(fusd);
        ShopEscrow.Terms memory t = _terms();
        t.token = token;
        t.amount = amount;
        bytes32 id = _put(t);
        _sellerRefund(id, p1);
        if (p2 != 0) _sellerRefund(id, p2);
        uint256 left = amount - p1 - p2;
        ShopEscrow.Entry memory e = esc.entry(id);
        assertEq(e.held, left);
        assertEq(e.refunded, p1 + p2);
        assertEq(esc.heldTotal(token), _units(token, left), "heldTotal fell by exactly what was paid");
        assertEq(_bal(token, refundTo), _units(token, p1 + p2));
        if (left != 0) {
            _deliver(id);
            esc.release(id);
            assertEq(_bal(token, seller), _units(token, left));
        } else {
            assertEq(uint8(e.status), uint8(ShopEscrow.Status.Refunded));
        }
        assertEq(_bal(token, seller) + _bal(token, refundTo), _units(token, amount));
        assertEq(_bal(token, address(esc)), 0);
        assertEq(esc.heldTotal(token), 0);
    }

    /// A refund lands only when it names the entry's own seller (and is signed by that seller).
    function testFuzz_a_refund_must_name_the_entrys_seller(address named, uint256 amount) public {
        amount = bound(amount, 1, AMOUNT);
        bytes32 id = _put(_terms());
        uint64 d = _deadline();
        bytes memory s = _sig(esc, seller, d, _aRefund(id, amount));
        if (named != seller) vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSeller.selector, named));
        esc.refund(id, named, amount, d, s);
        assertEq(esc.entry(id).refunded, named == seller ? amount : 0);
        assertEq(esc.nonceOf(seller), named == seller ? 1 : 0);
    }

    /// Only the seller and the named helper may record a delivery, whoever else holds a key.
    function testFuzz_only_the_seller_or_the_helper_deliver(uint256 who, bool helperNamed) public {
        address[4] memory all = [seller, agent, dave, alice];
        address by = all[bound(who, 0, 3)];
        ShopEscrow.Terms memory t = _terms();
        if (helperNamed) t.deliverer = agent;
        bytes32 id = _put(t);
        uint64 d = _deadline();
        bytes memory s = _sig(esc, by, d, _aDeliver(id, DELIVERY));
        bool allowed = by == seller || (helperNamed && by == agent);
        if (!allowed) vm.expectRevert(abi.encodeWithSelector(ShopEscrow.NotSellerOrDeliverer.selector, by));
        esc.deliver(id, by, DELIVERY, d, s);
        assertEq(uint8(_status(id)), uint8(allowed ? ShopEscrow.Status.Delivered : ShopEscrow.Status.Held));
    }

    /// The id changes with any one term.
    function testFuzz_the_id_covers_every_term(uint8 which, uint256 x) public view {
        ShopEscrow.Terms memory t = _terms();
        ShopEscrow.Terms memory c = _copyOf(t);
        which = uint8(bound(which, 0, 9));
        x = bound(x, 1, type(uint64).max);
        if (which == 0) c.orderRef = bytes32(uint256(c.orderRef) ^ x);
        else if (which == 1) c.seller = address(uint160(uint160(c.seller) ^ uint160(x)));
        else if (which == 2) c.deliverer = address(uint160(uint160(c.deliverer) ^ uint160(x)));
        else if (which == 3) c.token = address(uint160(uint160(c.token) ^ uint160(x)));
        else if (which == 4) c.amount ^= x;
        else if (which == 5) c.deliverBy ^= uint64(x);
        else if (which == 6) c.refundSeconds ^= uint64(x);
        else if (which == 7) c.refundTo = address(uint160(uint160(c.refundTo) ^ uint160(x)));
        else if (which == 8) c.buyerSecretHash = bytes32(uint256(c.buyerSecretHash) ^ x);
        else c.salt = bytes32(uint256(c.salt) ^ x);
        assertTrue(esc.idOf(c) != esc.idOf(t));
        assertEq(esc.idOf(c), keccak256(abi.encode(c)));
    }
}
