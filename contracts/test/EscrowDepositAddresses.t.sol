// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ShopEscrow} from "../src/ShopEscrow.sol";
import {DepositProxy, EscrowDepositAddresses} from "../src/EscrowDepositAddresses.sol";
import {ShopBase} from "./ShopBase.sol";

/// One-time deposit addresses (ARCHITECTURE 8s, W8.1). Coins "arrive" at an address the way a bank send does: the
/// balance goes up and no code runs (vm.deal). Whatever arrives ends in the escrow entry the terms describe or with the
/// buyer, never anywhere else and never left behind.
contract EscrowDepositAddressesTest is ShopBase {
    EscrowDepositAddresses internal addrs;

    function setUp() public override {
        super.setUp();
        addrs = new EscrowDepositAddresses(esc);
    }

    function _land(address at, uint256 wei_) internal {
        vm.deal(at, at.balance + wei_);
    }

    function test_the_address_is_create2_of_the_proxy_with_the_escrow_id_as_salt() public {
        ShopEscrow.Terms memory t = _terms();
        bytes32 init = keccak256(abi.encodePacked(type(DepositProxy).creationCode, abi.encode(addrs, t)));
        address want = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(addrs), esc.idOf(t), init)))));
        assertEq(addrs.addressOf(t), want);
        // A different order (another salt) has another address.
        ShopEscrow.Terms memory u = _copy(t);
        u.salt = bytes32(uint256(2));
        assertTrue(addrs.addressOf(u) != want);
    }

    function test_exact_payment_becomes_the_escrow_entry_and_nothing_is_left() public {
        ShopEscrow.Terms memory t = _terms();
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI);
        vm.expectEmit(true, true, false, true, address(addrs));
        emit EscrowDepositAddresses.Opened(esc.idOf(t), at, true, 0);
        vm.prank(stranger); // anyone may open it
        assertEq(addrs.open(t), at);
        ShopEscrow.Entry memory e = esc.entry(esc.idOf(t));
        assertEq(uint8(e.status), uint8(ShopEscrow.Status.Held));
        assertEq(e.refundTo, refundTo);
        assertEq(e.held, AMOUNT);
        assertEq(at.balance, 0);
        assertEq(address(esc).balance, AMOUNT * WEI);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
    }

    function test_an_overpayment_deposits_the_amount_and_returns_the_rest_to_the_buyer() public {
        ShopEscrow.Terms memory t = _terms();
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI + 7e12);
        addrs.open(t);
        assertEq(esc.entry(esc.idOf(t)).held, AMOUNT);
        assertEq(refundTo.balance, 7e12);
        assertEq(at.balance, 0);
    }

    function test_an_underpayment_goes_back_to_the_buyer_and_no_entry_is_made() public {
        ShopEscrow.Terms memory t = _terms();
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI - 1);
        addrs.open(t);
        assertEq(uint8(esc.entry(esc.idOf(t)).status), uint8(ShopEscrow.Status.None));
        assertEq(refundTo.balance, AMOUNT * WEI - 1);
        assertEq(at.balance, 0);
        assertEq(address(esc).balance, 0);
    }

    function test_terms_the_escrow_refuses_send_everything_back() public {
        ShopEscrow.Terms memory t = _terms();
        t.deliverBy = _now(); // already past: ShopEscrow.deposit reverts BadTerms
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI);
        addrs.open(t);
        assertEq(uint8(esc.entry(esc.idOf(t)).status), uint8(ShopEscrow.Status.None));
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(address(esc).balance, 0);
        assertEq(esc.heldTotal(address(0)), 0);
    }

    function test_fusd_terms_are_not_for_this_path_and_any_qor_sent_goes_back() public {
        ShopEscrow.Terms memory t = _stableTerms();
        address at = addrs.addressOf(t);
        _land(at, 3e12);
        addrs.open(t);
        assertEq(uint8(esc.entry(esc.idOf(t)).status), uint8(ShopEscrow.Status.None));
        assertEq(refundTo.balance, 3e12);
    }

    function test_an_address_opens_once_and_a_later_send_is_swept_back_to_the_buyer() public {
        ShopEscrow.Terms memory t = _terms();
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI);
        addrs.open(t);
        bytes32 id = esc.idOf(t);
        // Opened again with nothing new there: nothing moves, the entry stays as it was.
        vm.prank(stranger);
        assertEq(addrs.open(t), at);
        assertEq(refundTo.balance, 0);
        // A later send: opening again (anyone, through the factory) returns it to the buyer; so does the proxy's sweep.
        _land(at, 2e12);
        vm.expectEmit(true, true, false, true, address(addrs));
        emit EscrowDepositAddresses.Swept(id, at, 2e12);
        vm.prank(stranger);
        addrs.open(t);
        assertEq(refundTo.balance, 2e12);
        assertEq(at.balance, 0);
        _land(at, 3e12);
        vm.prank(stranger);
        DepositProxy(payable(at)).sweep();
        assertEq(refundTo.balance, 5e12);
        assertEq(at.balance, 0);
        assertEq(uint8(esc.entry(id).status), uint8(ShopEscrow.Status.Held));
    }

    function test_an_entry_already_made_for_the_terms_sends_the_second_payment_back() public {
        ShopEscrow.Terms memory t = _terms();
        // The same terms deposited directly first (the buyer paid the usual way too).
        vm.deal(address(esc), AMOUNT * WEI);
        esc.deposit(t);
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI);
        addrs.open(t);
        assertEq(refundTo.balance, AMOUNT * WEI);
        assertEq(esc.heldTotal(address(0)), AMOUNT * WEI);
    }

    function test_deposit_for_takes_only_the_exact_value() public {
        ShopEscrow.Terms memory t = _terms();
        vm.deal(stranger, 10 * AMOUNT * WEI);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowDepositAddresses.WrongValue.selector, AMOUNT * WEI - 1, AMOUNT * WEI));
        addrs.depositFor{value: AMOUNT * WEI - 1}(t);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowDepositAddresses.NotQor.selector, address(fusd)));
        addrs.depositFor{value: AMOUNT * WEI}(_stableTerms());
    }

    function test_a_stranger_cannot_redirect_the_money_by_changing_the_terms() public {
        ShopEscrow.Terms memory t = _terms();
        address at = addrs.addressOf(t);
        _land(at, AMOUNT * WEI);
        // Terms naming the stranger as refundTo or seller live at another address, which holds nothing.
        ShopEscrow.Terms memory u = _copy(t);
        u.refundTo = stranger;
        address other = addrs.addressOf(u);
        assertTrue(other != at);
        addrs.open(u);
        assertEq(stranger.balance, 0);
        assertEq(at.balance, AMOUNT * WEI);
        addrs.open(t);
        assertEq(esc.entry(esc.idOf(t)).held, AMOUNT);
    }

    function testFuzz_whatever_arrives_ends_in_the_entry_or_with_the_buyer(uint96 arrived, uint64 amount) public {
        vm.assume(amount > 0);
        ShopEscrow.Terms memory t = _terms();
        t.amount = amount;
        address at = addrs.addressOf(t);
        _land(at, arrived);
        addrs.open(t);
        bool held = esc.entry(esc.idOf(t)).status == ShopEscrow.Status.Held;
        uint256 units = uint256(amount) * WEI;
        assertEq(held, uint256(arrived) >= units);
        assertEq(at.balance, 0);
        assertEq(address(esc).balance + refundTo.balance, arrived);
        assertEq(address(esc).balance, held ? units : 0);
    }
}
