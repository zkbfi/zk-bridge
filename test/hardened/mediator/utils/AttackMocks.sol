// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {DeliveryRouter} from "../../../../src/hardened/mediator/DeliveryRouter.sol";

/// @notice Test doubles for the router and deposit attack tests (`RouterAttacks.t.sol`, `DepositAccountingAttacks.t.sol`,
/// `RouterDepositMutants.t.sol`). Never deployed.

/// @notice A follow-up call target that, when called, relays its own coin through the router that is delivering:
/// `wrapAndRelayTokens(receiver)` with `amount` of coin. It records the outcome and never reverts.
contract CoinRelayer {
    address public immutable router;
    address public immutable receiver;
    uint256 public immutable amount;
    bool public ok;
    bytes public returned;
    uint256 public runs;

    constructor(address router_, address receiver_, uint256 amount_) {
        router = router_;
        receiver = receiver_;
        amount = amount_;
    }

    fallback() external {
        runs++;
        (ok, returned) = router.call{value: amount}(abi.encodeWithSignature("wrapAndRelayTokens(address)", receiver));
    }
}

/// @notice A "token" that an attacker hands to `sweep`. It reports a balance of 1 for anyone, and its `transfer` tries to
/// sweep a real token of the router from inside the sweep. It records the inner outcome and returns true.
contract SweepHookToken {
    DeliveryRouter public immutable router;
    address public immutable realToken;
    bool public innerOk;
    bytes public innerReturned;
    uint256 public transfers;

    constructor(DeliveryRouter router_, address realToken_) {
        router = router_;
        realToken = realToken_;
    }

    function balanceOf(address) external pure returns (uint256) {
        return 1;
    }

    function transfer(address, uint256) external returns (bool) {
        transfers++;
        (innerOk, innerReturned) = address(router).call(abi.encodeCall(DeliveryRouter.sweep, (realToken)));
        return true;
    }
}

/// @notice A token whose `transferFrom` reports success and moves nothing.
contract LazyToken is ERC20 {
    constructor() ERC20("Lazy", "LAZY") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

/// @notice A token with an ERC-677 entry that calls `onTokenTransfer` on the receiver WITHOUT moving any tokens: a token
/// that reports a transfer that never happened.
contract PhantomTransferToken is ERC20 {
    constructor() ERC20("Phantom", "PHM") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function phantomTransferAndCall(address to, uint256 value, bytes calldata data) external returns (bool) {
        (bool ok, bytes memory returned) =
            to.call(abi.encodeWithSignature("onTokenTransfer(address,uint256,bytes)", msg.sender, value, data));
        if (!ok) {
            assembly {
                revert(add(returned, 32), mload(returned))
            }
        }
        return true;
    }
}

/// @notice A minimal token with a name, a symbol and a `decimals()` that the test sets to any word, including values that
/// do not fit in a byte. `transferFrom` needs no allowance.
contract WordDecimalsToken {
    string public name;
    string public symbol;
    uint256 public decimals;
    mapping(address => uint256) public balanceOf;

    constructor(string memory name_, string memory symbol_, uint256 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function setDecimals(uint256 decimals_) external {
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}
