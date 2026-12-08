// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// Stand-ins for the tokens and accounts ShopEscrow meets. The stable coin on QoreChain (fUSD) is an ERC-20 whose bank
/// form converts to it; these mocks keep only the surface the escrow touches (balanceOf, transfer) and add the ways
/// real tokens and real accounts misbehave: no return value, a false return, a revert, a garbled return, a hook that
/// calls the receiver, and receivers that refuse coins or try to come back in.

/// A plain ERC-20: transfer reverts on a short balance and returns true.
contract MockERC20 {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Tokens such as the old USDT: transfer moves the money and returns nothing at all.
contract MockERC20NoBool {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// A token whose transfer says false and moves nothing.
contract MockERC20False {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

/// A token whose transfer always reverts.
contract MockERC20Reverting {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address, uint256) external pure returns (bool) {
        revert("no");
    }
}

/// A token whose transfer moves the money and then answers with something that is not a bool: one byte (mode 0), or a
/// 32-byte word that is neither 0 nor 1 (mode 1).
contract MockERC20Garbage {
    mapping(address => uint256) public balanceOf;
    uint8 public mode;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    fallback() external {
        // only transfer(address,uint256) is ever sent here
        (address to, uint256 amount) = abi.decode(msg.data[4:], (address, uint256));
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (mode == 0) {
            assembly {
                mstore(0, shl(248, 1))
                return(0, 1)
            }
        }
        assembly {
            mstore(0, 2)
            return(0, 32)
        }
    }
}

interface IHookReceiver {
    function onTokenReceived() external;
}

/// An ERC-777-style token: after the balances move, a contract receiver is called.
contract MockERC20Hook is MockERC20 {
    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (to.code.length != 0) IHookReceiver(to).onTokenReceived();
        return true;
    }
}

/// A contract with no receive and no fallback: it refuses any coin sent to it.
contract RejectsEth {}

/// An account that comes back into the escrow while it is being paid. When armed, the first coin it receives (or the
/// first token hook) fires every stored call, keeps each answer, and either swallows a failure (the payout then goes
/// through) or passes it on by reverting (the payout then fails).
contract ReentrantActor {
    struct Call {
        address target;
        bytes data;
    }

    Call[] internal calls;
    bool public armed;
    bool public bubble;
    uint256 public hits;
    bool[] public oks;
    bytes[] internal rets;

    function arm(Call[] calldata c, bool bubbleFailure) external {
        delete calls;
        delete oks;
        delete rets;
        for (uint256 i = 0; i < c.length; i++) {
            calls.push(c[i]);
        }
        armed = true;
        bubble = bubbleFailure;
        hits = 0;
    }

    function count() external view returns (uint256) {
        return oks.length;
    }

    function answer(uint256 i) external view returns (bool ok, bytes memory ret) {
        return (oks[i], rets[i]);
    }

    receive() external payable {
        _go();
    }

    function onTokenReceived() external {
        _go();
    }

    function _go() internal {
        if (!armed) return;
        armed = false;
        hits++;
        bool anyFailed;
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].data);
            oks.push(ok);
            rets.push(ret);
            if (!ok) anyFailed = true;
        }
        if (bubble && anyFailed) revert("the re-entry was refused");
    }
}

/// Stand-ins for a post-quantum precompile that is not working properly (RecoveryVault, like CapsuleVault, reads that
/// as an outage): one that answers with too little data, and one that reverts.
contract ShortAnswer {
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(uint256(1));
    }
}

/// One byte short of what pqcVerify's answer must be.
contract ShortAnswer31 {
    fallback(bytes calldata) external returns (bytes memory) {
        return new bytes(31);
    }
}

contract RevertingPrecompile {
    fallback(bytes calldata) external returns (bytes memory) {
        revert("down");
    }
}
