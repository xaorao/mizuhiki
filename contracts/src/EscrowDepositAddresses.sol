// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ShopEscrow} from "./ShopEscrow.sol";

/// @title One-time deposit addresses for ShopEscrow (QOR)
/// @notice A buyer whose wallet can sign only a plain send (QoreX signs no cross-VM call) pays an order into the escrow
/// through an address of its own. The address is fixed by the order's escrow terms (CREATE2, salt = the terms' escrow
/// id), so whatever is sent there can go only into that deposit or back to the buyer. Once the money has arrived,
/// anyone may `open` it: a DepositProxy is created at the address, hands exactly the order's amount to the escrow and
/// records the deposit in one call, and sends anything else to the buyer. Nothing is ever left at the address.
contract EscrowDepositAddresses {
    ShopEscrow public immutable escrow;

    event Opened(bytes32 indexed id, address indexed at, bool deposited, uint256 returned);
    event Swept(bytes32 indexed id, address indexed at, uint256 returned);

    error NotQor(address token);
    error WrongValue(uint256 sent, uint256 expected);

    constructor(ShopEscrow escrow_) {
        escrow = escrow_;
    }

    /// @notice The address a buyer pays `t` to. It holds no code until `open`.
    function addressOf(ShopEscrow.Terms calldata t) public view returns (address) {
        bytes32 initHash = keccak256(abi.encodePacked(type(DepositProxy).creationCode, abi.encode(this, t)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), escrow.idOf(t), initHash)))));
    }

    /// @notice Create the proxy at `addressOf(t)`: deposit `t` from what arrived there, return the rest to the buyer.
    /// Anyone may call it: the money can go nowhere but the escrow entry `t` describes or `t.refundTo`. Called again
    /// once the address is open, it returns whatever arrived there since to the buyer, so a late or second payment
    /// never needs the buyer's own key to come back.
    function open(ShopEscrow.Terms calldata t) external returns (address at) {
        bytes32 id = escrow.idOf(t);
        at = addressOf(t);
        uint256 arrived = at.balance;
        if (at.code.length > 0) {
            DepositProxy(payable(at)).sweep();
            emit Swept(id, at, arrived);
            return at;
        }
        at = address(new DepositProxy{salt: id}(this, t));
        bool deposited = escrow.entry(id).status != ShopEscrow.Status.None;
        emit Opened(id, at, deposited, deposited ? arrived - t.amount * escrow.WEI_PER_UQOR() : arrived);
    }

    /// @notice The deposit itself, called by a proxy with exactly the amount: the coins reach the escrow and the entry
    /// is recorded in one call, so the escrow never holds them unclaimed. Anyone else calling it simply deposits.
    function depositFor(ShopEscrow.Terms calldata t) external payable returns (bytes32 id) {
        if (t.token != address(0)) revert NotQor(t.token);
        uint256 units = t.amount * escrow.WEI_PER_UQOR();
        if (msg.value != units) revert WrongValue(msg.value, units);
        (bool ok, ) = address(escrow).call{value: msg.value}("");
        require(ok, "escrow refused the coins");
        id = escrow.deposit(t);
    }
}

/// @notice Lives at a one-time deposit address. Its constructor does all the work; afterwards it only returns strays.
contract DepositProxy {
    EscrowDepositAddresses public immutable factory;
    address payable public immutable refundTo;

    constructor(EscrowDepositAddresses factory_, ShopEscrow.Terms memory t) {
        factory = factory_;
        refundTo = payable(t.refundTo);
        uint256 have = address(this).balance;
        uint256 per = factory_.escrow().WEI_PER_UQOR();
        if (t.token == address(0) && t.refundTo != address(0) && t.amount <= type(uint256).max / per) {
            uint256 units = t.amount * per;
            if (units > 0 && have >= units) {
                // A refused deposit (the deadline passed, the entry exists) reverts as a unit: the coins stay here and
                // go back to the buyer below.
                try factory_.depositFor{value: units}(t) {} catch {}
            }
        }
        uint256 back = address(this).balance;
        if (back > 0) _send(payable(t.refundTo), back);
    }

    /// @notice Anything sent here after opening goes back to the buyer. Anyone may call it.
    function sweep() external {
        uint256 b = address(this).balance;
        if (b > 0) _send(refundTo, b);
    }

    function _send(address payable to, uint256 amount) private {
        (bool ok, ) = to.call{value: amount}("");
        require(ok, "refund failed");
    }
}
