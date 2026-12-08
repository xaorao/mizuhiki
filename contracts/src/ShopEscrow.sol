// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {PqAuth} from "./PqAuth.sol";

interface IERC20Min {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title ShopEscrow
/// @notice Holds a buyer's payment until the seller delivers, so a refund is a rule, not a promise.
/// The buyer pays in one hybrid-signed native QoreChain transaction: the coins move to this contract (a bank send of
/// QOR, or a bank-to-ERC-20 conversion of fUSD with this contract as receiver) and the next message of the same
/// transaction calls deposit(), which accepts only what has arrived and is not yet held for anyone. Nobody can come
/// between the two messages of one transaction.
///
/// What happens to the money:
/// - The seller (or the delivery helper named in the order) records the delivery by `deliverBy`, signed with their
///   ML-DSA-87 key.
/// - Not delivered by `deliverBy`: anyone may send it all back to the buyer's `refundTo` (it can go nowhere else).
/// - A "guaranteed refund" product: until `refundUntil` the buyer takes it back with the secret their device kept.
/// - The seller may give back any part at any time before release, signed.
/// - Delivered, and the refund window (if any) over: anyone may release it to the seller.
///
/// The terms come from the seller's signed product record and the order; the id of an entry is the hash of all of
/// them, so whoever learns an order's reference cannot take its place. A buyer who deposits terms the seller's record
/// does not allow is simply not delivered to, and gets the money back after `deliverBy`.
/// @dev QOR is the chain's native coin: inside the EVM 1 uqor is 10^12 wei (checked on testnet, 2026-12-08), and an
/// amount is stated in uqor. fUSD is an ERC-20 whose bank form converts to it (MsgConvertCoin); amounts in its own
/// six decimals.
contract ShopEscrow is PqAuth {
    /// @notice The native coin, as a token address.
    address public constant QOR = address(0);
    /// @notice Wei per uqor inside the EVM.
    uint256 public constant WEI_PER_UQOR = 1e12;
    /// @notice The latest a delivery may be promised, and the longest refund window.
    uint64 public constant MAX_DELIVER_IN = 90 days;
    uint64 public constant MAX_REFUND_WINDOW = 365 days;

    /// @notice The one ERC-20 this escrow holds besides QOR (fUSD on testnet).
    address public immutable stable;

    enum Status {
        None,
        Held,
        Delivered,
        Refunded,
        Released
    }

    /// @notice What the buyer deposits for: every field is part of the entry's id.
    struct Terms {
        /// @dev keccak256 of the order reference ("mzk:ord:" ++ ref): the payment memo names the same order.
        bytes32 orderRef;
        address seller;
        /// @dev The delivery helper allowed to record the delivery besides the seller (address(0): none).
        address deliverer;
        address token;
        uint256 amount;
        uint64 deliverBy;
        /// @dev For a guaranteed refund: how long after the deposit the buyer may take it back (0: no guarantee).
        uint64 refundSeconds;
        address refundTo;
        /// @dev keccak256 of a secret only the buyer's device holds; used only for a guaranteed refund.
        bytes32 buyerSecretHash;
        /// @dev The buyer's own nonce, so two identical orders are two entries.
        bytes32 salt;
    }

    struct Entry {
        Status status;
        address seller;
        address deliverer;
        address token;
        address refundTo;
        uint256 held;
        uint256 refunded;
        uint64 depositedAt;
        uint64 deliverBy;
        uint64 refundUntil;
        uint64 deliveredAt;
        bytes32 orderRef;
        bytes32 buyerSecretHash;
        bytes32 deliveryHash;
    }

    mapping(bytes32 => Entry) internal _entries;
    /// @notice What is held for entries, per token (QOR in wei): anything above this has not been deposited yet.
    mapping(address => uint256) public heldTotal;
    bool private _locked;

    event Deposited(
        bytes32 indexed id,
        bytes32 indexed orderRef,
        address indexed seller,
        address token,
        uint256 amount,
        address refundTo,
        uint64 deliverBy,
        uint64 refundUntil
    );
    event Delivered(bytes32 indexed id, address indexed by, bytes32 deliveryHash, uint64 at);
    event Refunded(bytes32 indexed id, address indexed to, uint256 amount, bytes32 reason);
    event Released(bytes32 indexed id, address indexed seller, uint256 amount, uint64 at);

    error BadTerms();
    error UnknownToken(address token);
    error EntryExists(bytes32 id);
    error NoEntry(bytes32 id);
    error WrongState(Status status);
    error NotArrived(uint256 have, uint256 need);
    error NotSellerOrDeliverer(address account);
    error NotSeller(address account);
    error TooMuch(uint256 held);
    error NotYet(uint64 at);
    error WindowClosed(uint64 at);
    error TooLate(uint64 deliverBy);
    error WrongSecret();
    error NoGuarantee();
    error PayoutFailed();
    error Reentrant();

    constructor(address stableToken) {
        stable = stableToken;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrant();
        _locked = true;
        _;
        _locked = false;
    }

    // ---- views ------------------------------------------------------------------------------

    function idOf(Terms calldata t) public pure returns (bytes32) {
        return keccak256(abi.encode(t));
    }

    function entry(bytes32 id) external view returns (Entry memory) {
        return _entries[id];
    }

    /// @notice What has arrived for `token` and is not held for anyone yet, in the token's units (uqor for QOR).
    function unheld(address token) public view returns (uint256) {
        uint256 have = _balance(token);
        uint256 held = heldTotal[token];
        if (have <= held) return 0;
        return token == QOR ? (have - held) / WEI_PER_UQOR : have - held;
    }

    // ---- buyer -------------------------------------------------------------------------------

    /// @notice Hold what the buyer just sent for these terms. Needs no signature: the money is the caller's own, and the
    /// terms are the id. It accepts only coins that have arrived and are not held for another entry.
    function deposit(Terms calldata t) external nonReentrant returns (bytes32 id) {
        if (t.token != QOR && t.token != stable) revert UnknownToken(t.token);
        if (t.amount == 0 || t.seller == address(0) || t.refundTo == address(0)) revert BadTerms();
        if (t.token == QOR && t.amount > type(uint256).max / WEI_PER_UQOR) revert BadTerms();
        if (t.deliverBy <= block.timestamp || t.deliverBy > block.timestamp + MAX_DELIVER_IN) revert BadTerms();
        if (t.refundSeconds > MAX_REFUND_WINDOW) revert BadTerms();
        if (t.refundSeconds != 0 && t.buyerSecretHash == bytes32(0)) revert BadTerms();
        id = idOf(t);
        if (_entries[id].status != Status.None) revert EntryExists(id);
        uint256 units = t.token == QOR ? t.amount * WEI_PER_UQOR : t.amount;
        uint256 have = _balance(t.token);
        uint256 need = heldTotal[t.token] + units;
        if (have < need) revert NotArrived(have, need);
        heldTotal[t.token] = need;
        uint64 refundUntil = t.refundSeconds == 0 ? 0 : uint64(block.timestamp) + t.refundSeconds;
        _entries[id] = Entry({
            status: Status.Held,
            seller: t.seller,
            deliverer: t.deliverer,
            token: t.token,
            refundTo: t.refundTo,
            held: t.amount,
            refunded: 0,
            depositedAt: uint64(block.timestamp),
            deliverBy: t.deliverBy,
            refundUntil: refundUntil,
            deliveredAt: 0,
            orderRef: t.orderRef,
            buyerSecretHash: t.buyerSecretHash,
            deliveryHash: bytes32(0)
        });
        emit Deposited(id, t.orderRef, t.seller, t.token, t.amount, t.refundTo, t.deliverBy, refundUntil);
    }

    /// @notice A guaranteed refund, taken by the buyer before `refundUntil`, delivered or not. The secret proves it is
    /// the buyer's device; the money goes only to `refundTo`.
    function claimRefund(bytes32 id, bytes32 secret) external nonReentrant {
        Entry storage e = _open(id);
        if (e.refundUntil == 0) revert NoGuarantee();
        if (block.timestamp > e.refundUntil) revert WindowClosed(e.refundUntil);
        if (keccak256(abi.encode(secret)) != e.buyerSecretHash) revert WrongSecret();
        _refund(id, e, e.held, "guaranteed");
    }

    /// @notice Not delivered in time: the whole deposit goes back to the buyer. Anyone may call it once `deliverBy` has
    /// passed, since the money can go nowhere but `refundTo`.
    function refundUndelivered(bytes32 id) external nonReentrant {
        Entry storage e = _open(id);
        if (e.status != Status.Held) revert WrongState(e.status);
        if (block.timestamp <= e.deliverBy) revert NotYet(e.deliverBy);
        _refund(id, e, e.held, "undelivered");
    }

    // ---- seller ------------------------------------------------------------------------------

    /// @notice Record the delivery: the hash of the sealed envelope that was sent to the buyer. Signed by the seller or
    /// the delivery helper the order named.
    function deliver(bytes32 id, address by, bytes32 deliveryHash, uint64 deadline, bytes calldata pqSignature)
        external
    {
        Entry storage e = _open(id);
        if (e.status != Status.Held) revert WrongState(e.status);
        // The promised time is the promise: after it the buyer may take the money back, and a late record cannot
        // take that away.
        if (block.timestamp > e.deliverBy) revert TooLate(e.deliverBy);
        if (by != e.seller && (e.deliverer == address(0) || by != e.deliverer)) revert NotSellerOrDeliverer(by);
        _authorise(by, deadline, keccak256(abi.encode(keccak256("deliver"), id, deliveryHash)), pqSignature);
        e.status = Status.Delivered;
        e.deliveredAt = uint64(block.timestamp);
        e.deliveryHash = deliveryHash;
        emit Delivered(id, by, deliveryHash, uint64(block.timestamp));
    }

    /// @notice The seller gives back `amount` (all or part) before release, signed with the seller's key. The seller is
    /// named in the call, as every signer is, so a relay can tell whose action it carries without reading the entry.
    function refund(bytes32 id, address seller, uint256 amount, uint64 deadline, bytes calldata pqSignature)
        external
        nonReentrant
    {
        Entry storage e = _open(id);
        if (seller != e.seller) revert NotSeller(seller);
        if (amount == 0 || amount > e.held) revert TooMuch(e.held);
        _authorise(e.seller, deadline, keccak256(abi.encode(keccak256("refund"), id, amount)), pqSignature);
        _refund(id, e, amount, "seller");
    }

    /// @notice Pay the seller: delivered, and any guaranteed-refund window over. Anyone may call it.
    function release(bytes32 id) external nonReentrant {
        Entry storage e = _open(id);
        if (e.status != Status.Delivered) revert WrongState(e.status);
        if (e.refundUntil != 0 && block.timestamp <= e.refundUntil) revert NotYet(e.refundUntil);
        uint256 amount = e.held;
        e.held = 0;
        e.status = Status.Released;
        _payOut(e.token, e.seller, amount);
        emit Released(id, e.seller, amount, uint64(block.timestamp));
    }

    // ---- internal ----------------------------------------------------------------------------

    function _open(bytes32 id) internal view returns (Entry storage e) {
        e = _entries[id];
        if (e.status == Status.None) revert NoEntry(id);
        if (e.status != Status.Held && e.status != Status.Delivered) revert WrongState(e.status);
    }

    function _refund(bytes32 id, Entry storage e, uint256 amount, bytes32 reason) internal {
        e.held -= amount;
        e.refunded += amount;
        if (e.held == 0) e.status = Status.Refunded;
        _payOut(e.token, e.refundTo, amount);
        emit Refunded(id, e.refundTo, amount, reason);
    }

    /// @dev Effects are done before this is called; heldTotal drops with the payment.
    function _payOut(address token, address to, uint256 amount) internal {
        if (token == QOR) {
            uint256 wei_ = amount * WEI_PER_UQOR;
            heldTotal[QOR] -= wei_;
            (bool ok,) = payable(to).call{value: wei_}("");
            if (!ok) revert PayoutFailed();
        } else {
            heldTotal[token] -= amount;
            (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Min.transfer, (to, amount)));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert PayoutFailed();
        }
    }

    function _balance(address token) internal view returns (uint256) {
        return token == QOR ? address(this).balance : IERC20Min(token).balanceOf(address(this));
    }

    /// @notice QOR sent with no deposit stays unheld until a deposit claims it; plain transfers are accepted.
    receive() external payable {}
}
