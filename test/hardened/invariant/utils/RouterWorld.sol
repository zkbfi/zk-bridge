// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../../../mocks/MockERC20.sol";
import {MockWrappedNative} from "../../../mocks/MockWrappedNative.sol";
import {TokenMediator} from "../../../../src/hardened/mediator/TokenMediator.sol";
import {DeliveryRouter} from "../../../../src/hardened/mediator/DeliveryRouter.sol";
import {ITokenMediator} from "../../../../src/hardened/mediator/ITokenMediator.sol";
import {IWETH} from "../../../../src/hardened/mediator/IWETH.sol";
import {Multicall3} from "../../../../src/hardened/vendor/multicall3/Multicall3.sol";
import {
    MediatorFixture,
    MockAMB,
    CoinRefuser,
    GasBurner,
    ContractWallet,
    RecordingReceiver
} from "../../mediator/utils/MediatorSupport.sol";
import {MedHookedDenyListToken} from "../../mediator/utils/MedMocks.sol";

/// @title RouterWorld
/// @notice The two chains of the invariant suite: two mediators, each joined to a mock bridge, and on
/// each chain a wrapped native token, three delivery routers and one Multicall3. It holds the
/// lists that the handler and the invariants both read: the native tokens, the bridged copies, and every account that can
/// hold a token. The two chains live in one test chain, as in `MediatorFixture`.
/// @dev Chain 0 is chain A (identifier 1) and chain 1 is chain B (identifier 369). Five native tokens exist. Tokens 0 and
/// 1 are native to A (a plain token and the wrapped native token of A), tokens 2 and 3 are native to B (a plain token and
/// the wrapped native token of B), and token 4 is native to A and refuses transfers to accounts on a deny list. The
/// universe has ten tokens: index `u` below 5 is the native token, and index `u + 5` is its bridged copy. The deny list
/// token goes through the delivery routers too: a router records a payout that the token refuses, and the invariants check
/// that it holds exactly what it recorded.
abstract contract RouterWorld is MediatorFixture {
    uint256 internal constant NATIVE_COUNT = 5;
    uint256 internal constant UNIVERSE = 10;
    uint256 internal constant ROUTERS_PER_CHAIN = 3;
    uint256 internal constant RECIPIENT_COUNT = 9;

    /// @dev Outside accounts that execute messages through a router. Any account may do it, and none of them may ever
    /// hold a token: the tip goes to the reward address and never to the caller.
    address[] internal callers;
    address internal stranger = makeAddr("stranger");
    /// @dev The account that sends the coin to a router in an attack. It is a holder, so the coin that it keeps counts.
    address internal attacker = makeAddr("attacker");
    /// @dev The failed delivery address of every delivery router. It is a holder and it can be denied on the deny list token,
    /// so a hand-off to it may fail and leave a record in the router. It differs from every reward address, so a tip
    /// and a hand-off never mix in the checks.
    address internal failedSink = makeAddr("failed delivery");
    address[] internal actors;
    /// @dev Four actors, then a contract that refuses the coin, a contract that burns its gas, a contract wallet, a
    /// receiver that records callbacks and a receiver that refuses them. Nine accounts that a message may name.
    address[] internal recipients;
    /// @dev The reward address of router `k` of each chain is `rewards[k]`: an account, a contract that refuses the
    /// coin, and a contract that burns its gas.
    address[] internal rewards;
    /// @dev Every account that may hold a token or a claim.
    address[] internal holders;

    MockWrappedNative[2] internal wrapped;
    DeliveryRouter[6] internal deliveryRouters;
    Multicall3 internal multicall;
    MedHookedDenyListToken internal denyToken;
    /// @dev The recipient whose payout hook makes the bridge deliver another message. It is a holder, and no message names
    /// it except the ones of `deliverReentrant`.
    address internal reenterer = makeAddr("reentering recipient");
    RecordingReceiver internal refusingReceiver;

    address[] internal natives;
    address[] internal copies;
    uint256[] internal homes;

    /// @dev The account that holds the seed of every copy (`_seedCopies`). It is no actor and no holder, and it never moves.
    address internal seedHolder = makeAddr("seed holder");
    /// @dev The coin that the seed of the wrapped native tokens created.
    uint256 internal seededCoin;
    /// @dev The seed of each copy: far above any amount of an action, so the default forgery bound of the test mediators
    /// (the whole supply of a copy, or the whole record of a native token, per window; `MediatorBuild`) never holds a
    /// delivery of this world back. The bound itself is tested in `TokenMediatorBound.t.sol` and
    /// `ForgeryBoundInvariant.t.sol`.
    uint256 internal constant SEED = 1e30;

    constructor() {
        _deployMediators(_noTerms(), _noTerms());
        _deployTokens();
        _deployRouters();
        _listAccounts();
        _listCopies();
        _seedCopies();
    }

    /// @dev Relays `SEED` of each native token to `seedHolder` on the other chain and delivers it.
    function _seedCopies() private {
        for (uint256 i = 0; i < natives.length; i++) {
            uint256 home = homes[i];
            address native = natives[i];
            if (native == address(wrapped[0]) || native == address(wrapped[1])) {
                vm.deal(seedHolder, SEED);
                seededCoin += SEED;
                vm.prank(seedHolder);
                MockWrappedNative(native).deposit{value: SEED}();
            } else {
                IMintableSeed(native).mint(seedHolder, SEED);
            }
            vm.startPrank(seedHolder);
            IERC20(native).approve(address(mediatorOf(home)), SEED);
            mediatorOf(home).relayTokens(native, seedHolder, SEED);
            vm.stopPrank();
            MockAMB source = bridgeOf(home);
            bridgeOf(1 - home).deliver(source, source.sentCount() - 1);
        }
    }

    // ---------------------------------------------------------------------------------------------------- views

    function mediatorOf(uint256 chain) public view returns (TokenMediator) {
        return chain == 0 ? mediatorA : mediatorB;
    }

    function bridgeOf(uint256 chain) public view returns (MockAMB) {
        return chain == 0 ? ambA : ambB;
    }

    function nativeAt(uint256 index) external view returns (address) {
        return natives[index];
    }

    function copyAt(uint256 index) external view returns (address) {
        return copies[index];
    }

    function homeOf(uint256 index) public view returns (uint256) {
        return homes[index];
    }

    function callerCount() external view returns (uint256) {
        return callers.length;
    }

    function callerAt(uint256 index) external view returns (address) {
        return callers[index];
    }

    function strangerAddress() external view returns (address) {
        return stranger;
    }

    function failedSinkAddress() external view returns (address) {
        return failedSink;
    }

    function holderCount() external view returns (uint256) {
        return holders.length;
    }

    function holderAt(uint256 index) external view returns (address) {
        return holders[index];
    }

    function rewardAt(uint256 index) external view returns (address) {
        return rewards[index];
    }

    function deliveryRouterAt(uint256 chain, uint256 index) public view returns (DeliveryRouter) {
        return deliveryRouters[chain * ROUTERS_PER_CHAIN + index];
    }

    function wrappedAt(uint256 chain) external view returns (MockWrappedNative) {
        return wrapped[chain];
    }

    /// @notice The token of the universe: a native token below 5, and the bridged copy of `index - 5` from 5.
    function tokenAt(uint256 universeIndex) public view returns (address) {
        return universeIndex < NATIVE_COUNT ? natives[universeIndex] : copies[universeIndex - NATIVE_COUNT];
    }

    /// @notice The chain where the token of the universe lives.
    function chainOfToken(uint256 universeIndex) public view returns (uint256) {
        uint256 home = homes[universeIndex % NATIVE_COUNT];
        return universeIndex < NATIVE_COUNT ? home : 1 - home;
    }

    /// @notice Whether the token of the universe is the wrapped native token of its own chain. A holder of it also
    /// holds the coin, because the routers unwrap.
    function isWrappedNativeOfItsChain(uint256 universeIndex) public pure returns (bool) {
        return universeIndex == 1 || universeIndex == 3;
    }

    /// @notice The balance of a token that may not exist yet. A copy has no code before its first delivery.
    function balanceOrZero(address token, address account) public view returns (uint256) {
        if (token.code.length == 0) return 0;
        return IERC20(token).balanceOf(account);
    }

    function supplyOrZero(address token) public view returns (uint256) {
        if (token.code.length == 0) return 0;
        return IERC20(token).totalSupply();
    }

    /// @notice What `account` holds of a token of the universe, counting the coin for the wrapped native token of its
    /// chain: a payout may arrive as the token or as the coin, and the sum is the same value.
    function holding(uint256 universeIndex, address account) public view returns (uint256) {
        uint256 amount = balanceOrZero(tokenAt(universeIndex), account);
        if (isWrappedNativeOfItsChain(universeIndex)) amount += account.balance;
        return amount;
    }

    /// @notice What the delivery routers of the chain of a token of the universe hold of it. A router keeps no record:
    /// what it holds is a hand-off that the token refused, or a stray amount.
    function heldByRouters(uint256 universeIndex) public view returns (uint256 total) {
        uint256 chain = chainOfToken(universeIndex);
        for (uint256 k = 0; k < ROUTERS_PER_CHAIN; k++) {
            total += balanceOrZero(tokenAt(universeIndex), address(deliveryRouterAt(chain, k)));
        }
    }

    /// @notice What the holders hold of a token of the universe, in the sense of `holding`. The routers are holders, so
    /// a refused hand-off that stays in a router counts: a delivery splits its value between the holders and the failed
    /// releases, with nothing left over.
    function heldByHolders(uint256 universeIndex) public view returns (uint256 total) {
        for (uint256 i = 0; i < holders.length; i++) {
            total += holding(universeIndex, holders[i]);
        }
    }

    /// @notice What `account` has of a token of the universe: what it holds, and for the failed delivery address what
    /// the routers hold, because a router that cannot hand a value off to that address keeps it for that address.
    function standing(uint256 universeIndex, address account) public view returns (uint256) {
        uint256 ownedByRouters = account == failedSink ? heldByRouters(universeIndex) : 0;
        return holding(universeIndex, account) + ownedByRouters;
    }

    // ------------------------------------------------------------------------------------------------ deployment

    function _deployTokens() private {
        wrapped[0] = new MockWrappedNative();
        wrapped[1] = new MockWrappedNative();
        denyToken = new MedHookedDenyListToken();
        _addNative(address(new MockERC20("Plain A", "PLA")), 0);
        _addNative(address(wrapped[0]), 0);
        _addNative(address(new MockERC20("Plain B", "PLB")), 1);
        _addNative(address(wrapped[1]), 1);
        _addNative(address(denyToken), 0);
    }

    function _deployRouters() private {
        multicall = new Multicall3();
        callers.push(makeAddr("caller one"));
        callers.push(makeAddr("caller two"));
        callers.push(makeAddr("caller three"));
        rewards.push(makeAddr("reward account"));
        rewards.push(address(new CoinRefuser()));
        rewards.push(address(new GasBurner()));
        for (uint256 chain = 0; chain < 2; chain++) {
            for (uint256 k = 0; k < ROUTERS_PER_CHAIN; k++) {
                deliveryRouters[chain * ROUTERS_PER_CHAIN + k] = new DeliveryRouter(
                    ITokenMediator(address(mediatorOf(chain))), IWETH(address(wrapped[chain])), rewards[k], failedSink
                );
            }
        }
    }

    function _listAccounts() private {
        for (uint256 i = 0; i < 4; i++) {
            actors.push(address(uint160(0x1000 + i)));
            recipients.push(actors[i]);
        }
        refusingReceiver = new RecordingReceiver();
        refusingReceiver.setRefuse(true);
        recipients.push(address(new CoinRefuser()));
        recipients.push(address(new GasBurner()));
        recipients.push(address(new ContractWallet()));
        recipients.push(address(new RecordingReceiver()));
        recipients.push(address(refusingReceiver));
        for (uint256 i = 0; i < recipients.length; i++) {
            holders.push(recipients[i]);
        }
        for (uint256 i = 0; i < rewards.length; i++) {
            holders.push(rewards[i]);
        }
        for (uint256 i = 0; i < callers.length; i++) {
            holders.push(callers[i]);
        }
        holders.push(reenterer);
        holders.push(stranger);
        holders.push(attacker);
        holders.push(failedSink);
        for (uint256 i = 0; i < deliveryRouters.length; i++) {
            holders.push(address(deliveryRouters[i]));
        }
    }

    /// @dev The address where the copy of each native token will be, from the factory of the other chain. The copy has no
    /// code until its first delivery.
    function _listCopies() private {
        for (uint256 i = 0; i < natives.length; i++) {
            TokenMediator away = mediatorOf(1 - homes[i]);
            copies.push(away.tokenFactory().predictAddress(away.remoteChainId(), natives[i]));
        }
    }

    function _addNative(address token, uint256 home) private {
        natives.push(token);
        homes.push(home);
    }
}

interface IMintableSeed {
    function mint(address to, uint256 amount) external;
}
