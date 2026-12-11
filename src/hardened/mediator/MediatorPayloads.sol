// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TokenReader} from "./TokenReader.sol";
import {TokenFactory} from "./TokenFactory.sol";
import {IBurnableMintableERC677Token} from "./IBurnableMintableERC677Token.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ExactGasCall} from "./ExactGasCall.sol";
import {IERC20Receiver} from "./IERC20Receiver.sol";
import {IAMB} from "../IAMB.sol";

/// @dev The name and the symbol rule of a bridged copy, one copy for this library and the public constants of
/// `TokenMediator` (`NAME_CONNECTOR`, `SYMBOL_PREFIX`).
string constant COPY_NAME_CONNECTOR = " from ";
string constant COPY_SYMBOL_PREFIX = "z";

/// @dev The largest callback gas that a relay may state, one copy for this library and the public constant of
/// `TokenMediator` (`MAX_CALLBACK_GAS`). See `TokenMediator.MAX_CALLBACK_GAS` for the figure.
uint256 constant CALLBACK_GAS_MAXIMUM = 10_468_731;

/// @dev The gas that a release keeps back when it calls a native token, one copy for this library and the public
/// constant of `TokenMediator` (`TRANSFER_GAS_RESERVE`). See there for the figure.
uint256 constant TRANSFER_GAS_RESERVE_AMOUNT = 60_000;

/// @dev The gas that a release keeps after the callback, one copy for this library and the public constant of
/// `TokenMediator` (`CALLBACK_GAS_RESERVE`).
uint256 constant CALLBACK_GAS_RESERVE_AMOUNT = 10_000;

/// @dev K of the forgery bound: an inflow counts toward the base only once it is this many full windows old (owner's
/// decision of 2026-12-04, "smallest matured base over the last 7 windows"; see `MediatorPayloads._base`). One copy for
/// this library and the public constant of `TokenMediator` (`BOUND_MATURITY_WINDOWS`).
uint256 constant MATURITY_WINDOWS = 7;

/// @dev What `BoundScheduleLib.scheduledShareBps` returns for an uncapped age: no share, no cap.
uint256 constant UNCAPPED_SHARE_BPS = 0;

/// @title IMediatorHandlers
/// @notice The handlers of `TokenMediator` that a message of the other mediator calls. `TokenMediator` implements this
/// interface, so the selectors that `MediatorPayloads` encodes are checked against the mediator by the compiler.
interface IMediatorHandlers {
    function handleNativeTokens(address token, address recipient, uint256 value) external;

    function handleNativeTokensAndCall(
        address token,
        address recipient,
        uint256 value,
        bytes memory data,
        uint256 callbackGas
    ) external;

    function handleBridgedTokens(address token, address recipient, uint256 value) external;

    function handleBridgedTokensAndCall(
        address token,
        address recipient,
        uint256 value,
        bytes memory data,
        uint256 callbackGas
    ) external;

    function deployAndHandleBridgedTokens(
        address token,
        string memory name,
        string memory symbol,
        uint8 decimals,
        address recipient,
        uint256 value
    ) external;

    function deployAndHandleBridgedTokensAndCall(
        address token,
        string memory name,
        string memory symbol,
        uint8 decimals,
        address recipient,
        uint256 value,
        bytes memory data,
        uint256 callbackGas
    ) external;
}

/// @title MediatorPayloads
/// @notice The messages that `TokenMediator` sends to the mediator on the other chain, the reading of the ERC-677
/// data of a transfer (an internal function, compiled into the mediator), and the receiving side under the forgery
/// bound: the admission of a release, the queue and every payout (`deliverRelease`, `payQueue`). It reads the name, the
/// symbol and the decimals of a native token for its first message (`TokenReader`).
/// @dev An external library, linked into `TokenMediator`, so that the creation of the mediator stays under the
/// per-transaction gas cap of EIP-7825 (16,777,216). It has no owner and no storage, and its address is fixed in the
/// bytecode of the mediator, so the mediator stays immutable. On the sending side it builds every message; on the
/// receiving side every release runs through it, in the storage of the mediator (the bound and the queue are `storage`
/// arguments). A relay with a call always carries `callbackGas` after `data`.
library MediatorPayloads {
    /// @notice The record of a native token in `TokenMediator`, in one storage slot.
    /// @param balance What the mediator owes to the other chain in this token.
    /// @param registered The token was relayed at least once.
    /// @param deployAcknowledged The other chain proved that the bridged copy exists, by sending tokens back.
    struct NativeRecord {
        uint240 balance;
        bool registered;
        bool deployAcknowledged;
    }

    /// @notice What the sender asks for in one relay. `callbackGas` is the gas of the callback, zero for a plain relay.
    struct Relay {
        address token;
        address receiver;
        bytes data;
        bool withCall;
        uint256 callbackGas;
    }

    /// @notice A release that waits in the queue of its token (the forgery bound, see `TokenMediator`).
    /// @param recipient The recipient of the release.
    /// @param withCall The release calls `onTokenBridged` on the recipient once it is complete.
    /// @param value What the entry owes: the queued part of a plain release, the whole value of a release with a call.
    /// @param remaining The part of `value` that no window allowance has counted yet. A plain entry pays each counted
    /// part at once; an entry with a call moves its whole `value` when `remaining` reaches zero.
    /// @param messageId The message of the release.
    /// @param callbackGas The gas of the callback, zero for a plain entry.
    /// @param data The data of the callback.
    struct QueuedRelease {
        address recipient;
        bool withCall;
        /// @dev True once a native payment was refused: the entry left the line and waits in place for `releaseParked`.
        bool parked;
        uint256 value;
        uint256 remaining;
        bytes32 messageId;
        uint256 callbackGas;
        bytes data;
    }

    /// @notice The bound of one token: its current window and its queue.
    /// @param windowPlusOne `block.timestamp / boundWindowSeconds + 1` of the window that `allowanceLeft` belongs to;
    /// zero before the first release.
    /// @param head The index of the first entry of the queue.
    /// @param tail The index after the last entry of the queue.
    /// @param allowanceLeft What the current window may still release.
    /// @param queuedTotal What the queue still owes: for a native token, part of `mediatorBalance`.
    /// @param inflows What came in during each of the latest `MATURITY_WINDOWS + 1` windows (deposits of a native
    /// token, counted mints of a copy), a ring of one bucket per window (`inflows[window % (MATURITY_WINDOWS + 1)]`),
    /// each in one word: the amount above the low 16 bits, and the window (`block.timestamp / boundWindowSeconds`)
    /// modulo 2**16 in the low 16 bits. An inflow counts toward the base of the bound only once it is at least
    /// `MATURITY_WINDOWS` full windows old: the base leaves out the buckets of the current window and of the
    /// `MATURITY_WINDOWS` windows before (`_base`).
    struct TokenBound {
        uint64 windowPlusOne;
        uint64 head;
        uint64 tail;
        /// @dev `block.timestamp` of the first relay of the token on this mediator (`TokenMediator` sets it), zero before
        /// it. It is set once and never reset, so a token that burns to zero keeps its age.
        uint64 firstSeen;
        uint256 allowanceLeft;
        uint256 queuedTotal;
        /// @dev What the parked entries of the token still owe. Parked entries are part of `mediatorBalance`, as queued ones are.
        uint256 parkedTotal;
        uint256[MATURITY_WINDOWS + 1] inflows;
        mapping(uint256 index => QueuedRelease) queue;
    }

    /// @notice The bound of one token now, and the token that a call is about. `shareBps` is the share in force for the
    /// token at this time (`BoundScheduleLib` reads the schedule), or `UNCAPPED_SHARE_BPS` while the token is young.
    struct Bound {
        uint256 shareBps;
        uint256 windowSeconds;
        address token;
        bool bridged;
    }

    /// @notice What a release asks for, as the mediator hands it to `admit`.
    struct Release {
        address recipient;
        uint256 value;
        bytes32 messageId;
        bool withCall;
        uint256 callbackGas;
        bytes data;
    }

    /// @notice The basis points of a whole.
    uint256 internal constant BPS = 10_000;

    /// @notice The same errors as those of `TokenMediator`, with the same signatures.
    error InvalidReceiver(address receiver);
    error ZeroAmount();
    error ZeroCallbackGas();
    /// @notice The callback gas of a relay is above the largest that a delivery can give. The same error as
    /// `TokenMediator.CallbackGasTooHigh`.
    error CallbackGasTooHigh(uint256 callbackGas, uint256 maximum);
    error MediatorBalanceOverflow(address token);
    /// @notice A token has neither a name nor a symbol, so the other chain could not name its copy. The same error as
    /// `TokenMediator.NoTokenName`.
    error NoTokenName(address token);
    /// @notice The ERC-677 data is longer than a receiver and shorter than a receiver and the callback gas. The same error
    /// as `TokenMediator.MalformedTransferData`.
    error MalformedTransferData(uint256 length);
    /// @notice The record of a native token, less what its queue owes, holds less than a release asks for. The same
    /// error as `TokenMediator.InsufficientMediatorBalance`.
    error InsufficientMediatorBalance(address token, uint256 balance, uint256 value);
    /// @notice The same error as `TokenMediator.ReleaseOutOfGas`.
    error ReleaseOutOfGas(address token);
    /// @notice The recipient refuses a native payment. A direct release reverts with it, so the message stays undelivered,
    /// and a retry of a parked entry reverts with it, so the entry stays parked. The same error as `TokenMediator`.
    error ReleaseRefused(address token, address recipient, uint256 value);
    /// @notice No parked entry at `index` for `token`. The same error as `TokenMediator`.
    error NotParked(address token, uint256 index);

    /// @notice Emitted when the mediator deploys the bridged copy of a native token. The same event as
    /// `TokenMediator.NewTokenRegistered`; the library runs in the mediator, so the mediator emits it.
    event NewTokenRegistered(address indexed nativeToken, address indexed bridgedToken);
    /// @notice The same event as `TokenMediator.TokensBridgingInitiated`, emitted by the mediator.
    event TokensBridgingInitiated(
        address indexed token, address indexed sender, uint256 value, bytes32 indexed messageId
    );

    /// @notice The same event as `TokenMediator.ReleaseQueued`, emitted by the mediator.
    event ReleaseQueued(
        address indexed token, address indexed recipient, uint256 value, bytes32 indexed messageId, uint256 queueIndex
    );
    /// @notice The same event as `TokenMediator.QueuedReleasePaid`, emitted by the mediator.
    event QueuedReleasePaid(
        address indexed token, address indexed recipient, uint256 value, bytes32 indexed messageId, uint256 remaining
    );

    /// @notice The same events as those of `TokenMediator`, emitted by the mediator.
    event TokensBridged(address indexed token, address indexed recipient, uint256 value, bytes32 indexed messageId);
    event ReleaseFailed(address indexed token, address indexed recipient, uint256 value, bytes32 indexed messageId);
    event CallbackFailed(address indexed token, address indexed recipient, bytes32 indexed messageId);
    /// @notice The same event as `TokenMediator.ReleaseParked`, emitted by the mediator.
    event ReleaseParked(
        address indexed token, address indexed recipient, uint256 value, bytes32 indexed messageId, uint256 queueIndex
    );

    /// @dev The length of the receiver at the start of the ERC-677 data.
    uint256 internal constant RECEIVER_LENGTH = 20;
    /// @dev Where the callback data starts in the ERC-677 data: after the receiver and the callback gas word.
    uint256 internal constant CALL_DATA_START = 52;

    /// @notice The sending side of `TokenMediator`, after the tokens arrived: checks the receiver, the amount and the
    /// callback gas (not zero for a relay with a call, never above `CALLBACK_GAS_MAXIMUM`), locks a native token (or
    /// burns a bridged copy), and sends the message to the mediator on the other chain. The message asks the bridge for
    /// no gas.
    /// @dev Runs with DELEGATECALL in the storage of the mediator: the record of the native tokens and the map of the
    /// bridged copies are `storage` arguments. The mediator passes its bridge and its twin.
    function send(
        mapping(address => NativeRecord) storage native,
        TokenBound storage tokenBound,
        uint256 windowSeconds,
        mapping(address => address) storage nativeTokenAddress,
        IAMB bridge,
        address remoteMediator,
        Relay memory relay,
        address from,
        uint256 value
    ) external {
        if (relay.receiver == address(0) || relay.receiver == remoteMediator) {
            revert InvalidReceiver(relay.receiver);
        }
        if (value == 0) revert ZeroAmount();
        if (relay.withCall && relay.callbackGas == 0) revert ZeroCallbackGas();
        if (relay.callbackGas > CALLBACK_GAS_MAXIMUM) {
            revert CallbackGasTooHigh(relay.callbackGas, CALLBACK_GAS_MAXIMUM);
        }

        address nativeToken = nativeTokenAddress[relay.token];
        bytes memory payload;
        if (nativeToken == address(0)) {
            payload = _lockAndEncode(native, relay, value);
            _recordInflow(tokenBound, windowSeconds, value);
        } else {
            payload = _burnAndEncode(relay, nativeToken, value);
        }
        bytes32 messageId = bridge.requireToPassMessage(remoteMediator, payload, 0);
        emit TokensBridgingInitiated(relay.token, from, value, messageId);
    }

    /// @dev A native token: records the lock and builds the message that mints, or unlocks, on the other chain. Until
    /// the other chain proves that the copy exists, it is the first message form, which carries the name, the symbol and
    /// the decimals; then the short form, which without a call is the OmniBridge payload, byte for byte. `send` then
    /// records the deposit as an inflow of the bound (`_recordInflow`).
    function _lockAndEncode(mapping(address => NativeRecord) storage native, Relay memory relay, uint256 value)
        private
        returns (bytes memory)
    {
        NativeRecord memory record = native[relay.token];
        uint256 newBalance = record.balance + value;
        if (newBalance > type(uint240).max) revert MediatorBalanceOverflow(relay.token);
        native[relay.token] = NativeRecord(uint240(newBalance), true, record.deployAcknowledged);

        if (record.deployAcknowledged) {
            if (relay.withCall) {
                return abi.encodeCall(
                    IMediatorHandlers.handleBridgedTokensAndCall,
                    (relay.token, relay.receiver, value, relay.data, relay.callbackGas)
                );
            }
            return abi.encodeCall(IMediatorHandlers.handleBridgedTokens, (relay.token, relay.receiver, value));
        }
        (string memory name, string memory symbol, uint8 decimals) = readMetadata(relay.token);
        if (relay.withCall) {
            return abi.encodeCall(
                IMediatorHandlers.deployAndHandleBridgedTokensAndCall,
                (relay.token, name, symbol, decimals, relay.receiver, value, relay.data, relay.callbackGas)
            );
        }
        return abi.encodeCall(
            IMediatorHandlers.deployAndHandleBridgedTokens, (relay.token, name, symbol, decimals, relay.receiver, value)
        );
    }

    /// @dev A bridged copy: burns it and builds the message that unlocks `nativeToken` on the other chain.
    function _burnAndEncode(Relay memory relay, address nativeToken, uint256 value) private returns (bytes memory) {
        IBurnableMintableERC677Token(relay.token).burn(value);
        if (relay.withCall) {
            return abi.encodeCall(
                IMediatorHandlers.handleNativeTokensAndCall,
                (nativeToken, relay.receiver, value, relay.data, relay.callbackGas)
            );
        }
        return abi.encodeCall(IMediatorHandlers.handleNativeTokens, (nativeToken, relay.receiver, value));
    }

    /// @notice Reads the ERC-677 data of a transfer of `token`: nothing (the receiver is `from`, no call), a receiver (no
    /// call), or a receiver, one 32 byte word with the gas of the callback, and the bytes passed to `onTokenBridged`
    /// (they may be empty). Data between 21 and 51 bytes reverts with `MalformedTransferData`.
    function readTransferData(address token, address from, bytes memory data)
        internal
        pure
        returns (Relay memory relay)
    {
        relay.token = token;
        if (data.length < RECEIVER_LENGTH) {
            relay.receiver = from;
            return relay;
        }
        relay.receiver = address(bytes20(data));
        if (data.length == RECEIVER_LENGTH) return relay;
        if (data.length < CALL_DATA_START) revert MalformedTransferData(data.length);
        uint256 callbackGas;
        assembly ("memory-safe") {
            callbackGas := mload(add(data, add(32, RECEIVER_LENGTH)))
        }
        bytes memory callData = new bytes(data.length - CALL_DATA_START);
        for (uint256 i = 0; i < callData.length; i++) {
            callData[i] = data[i + CALL_DATA_START];
        }
        relay.data = callData;
        relay.withCall = true;
        relay.callbackGas = callbackGas;
    }

    // ---------------------------------------------------------------------------------------------------------
    // The forgery bound (docs/decisions/2026-11-25-forgery-bound-design.md)
    // ---------------------------------------------------------------------------------------------------------

    /// @notice The receiving side of `TokenMediator`: admits a release under the bound (`_admit`) and pays what fits.
    /// A payment of a native token that the recipient refuses reverts the delivery with `ReleaseRefused`, so the message
    /// stays undelivered and nothing is counted or queued. A bridged copy whose mint is refused ends its release with
    /// `ReleaseFailed`, as it always did.
    /// @dev Runs with DELEGATECALL in the storage of the mediator, under the release guard of the mediator.
    function deliverRelease(
        mapping(address => TokenBound) storage bounds,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        Release memory request
    ) external {
        uint256 value = request.value;
        uint256 payNow = _admit(bounds, native, bound, request);
        if (payNow == 0 && value != 0) return;
        request.value = payNow;
        if (_pay(native, bound, request)) return;
        if (!bound.bridged) revert ReleaseRefused(bound.token, request.recipient, payNow);
        if (payNow != value) _leaveHead(bounds[bound.token]);
        emit ReleaseFailed(bound.token, request.recipient, value, request.messageId);
    }

    /// @notice Pays the queue of a token from the allowance of the current window, head first, for at most
    /// `maxEntries` entries (`TokenMediator.releaseQueued`). It stops at an entry that the window cannot complete. A
    /// native payment that the recipient refuses parks its entry (`ReleaseParked`), gives back the allowance it counted,
    /// and the line goes on with the next entry in the same call. A parked entry keeps its slot but no longer holds the
    /// line: a new release may take the window allowance ahead of it, and nothing gives it priority (owner's decision of
    /// 2026-12-11), so a recipient that stays refused never blocks the others. While a token is paused every payout is
    /// refused, so this call parks each entry it reaches.
    /// @dev Runs with DELEGATECALL in the storage of the mediator, under the release guard of the mediator.
    function payQueue(
        mapping(address => TokenBound) storage bounds,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 maxEntries
    ) external {
        TokenBound storage b = bounds[bound.token];
        for (uint256 i = 0; i < maxEntries; i++) {
            if (b.head == b.tail) break;
            if (!_payEntry(b, native, bound, b.head)) break;
        }
    }

    /// @notice Pays a parked release again (`TokenMediator.releaseParked`). A parked plain entry holds no allowance: the
    /// window of this call counts its whole uncounted value, so the payment is at most what that window allows. An
    /// entry with a call keeps the count it reached and moves its whole value once nothing is left uncounted. A refusal
    /// reverts with `ReleaseRefused`, and the entry stays parked.
    /// @dev Runs with DELEGATECALL in the storage of the mediator, under the release guard of the mediator.
    function releaseParked(
        mapping(address => TokenBound) storage bounds,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 index
    ) external {
        TokenBound storage b = bounds[bound.token];
        if (!b.queue[index].parked) revert NotParked(bound.token, index);
        _payEntry(b, native, bound, index);
    }

    /// @dev Checks the record of a native token, opens the window when it is new, and decides what the mediator pays
    /// now. What the window does not allow goes to the end of the queue. A release behind a queue waits whole (no
    /// overtaking). A plain release pays the part within the allowance now; a release with a call pays now only when all
    /// of it fits, else the part within the allowance counts against its entry. The record less what the queue and the
    /// parked entries owe is what a new release may take.
    /// @return payNow What the mediator releases now. A release of zero value returns zero at once and is paid as
    /// one, so it never queues (a queued entry of zero would never leave the head).
    function _admit(
        mapping(address => TokenBound) storage bounds,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        Release memory release
    ) private returns (uint256 payNow) {
        uint256 value = release.value;
        if (value == 0) return 0;
        TokenBound storage b = bounds[bound.token];
        if (!bound.bridged) {
            uint256 available = native[bound.token].balance - (b.queuedTotal + b.parkedTotal);
            if (available < value) revert InsufficientMediatorBalance(bound.token, available, value);
        }
        uint256 counted;
        if (b.head == b.tail) {
            counted = _count(b, native, bound, value);
            if (counted == value) return value;
            if (!release.withCall) payNow = counted;
        }
        uint256 owed = value - payNow;
        uint64 index = b.tail;
        b.tail = index + 1;
        b.queuedTotal += owed;
        b.queue[index] = QueuedRelease(
            release.recipient,
            release.withCall,
            false,
            owed,
            value - counted,
            release.messageId,
            release.callbackGas,
            release.data
        );
        emit ReleaseQueued(bound.token, release.recipient, owed, release.messageId, index);
    }

    /// @dev Counts the allowance of the current window against the entry at `index` and pays what the count allows.
    /// Returns true when the entry left the line (paid whole, or parked after a refusal), so the next entry may follow.
    /// A refusal of a native entry that is not parked yet parks it. A refusal of a parked entry reverts. A refused copy
    /// ends its entry with `ReleaseFailed`, as a refused mint always did.
    function _payEntry(
        TokenBound storage b,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 index
    ) private returns (bool complete) {
        QueuedRelease storage entry = b.queue[index];
        uint256 counted = _count(b, native, bound, entry.remaining);
        entry.remaining -= counted;
        complete = entry.remaining == 0;
        uint256 payNow = entry.withCall ? (complete ? entry.value : 0) : counted;
        if (payNow != 0 && !_pay(native, bound, _releaseOf(entry, payNow))) {
            if (entry.parked) revert ReleaseRefused(bound.token, entry.recipient, payNow);
            _refuseHead(b, bound, counted, index);
            return true;
        }
        if (counted != 0) {
            emit QueuedReleasePaid(bound.token, entry.recipient, counted, entry.messageId, entry.remaining);
        }
        if (payNow == 0) return false;
        bool parked = entry.parked;
        if (parked) b.parkedTotal -= payNow;
        else b.queuedTotal -= payNow;
        entry.value -= payNow;
        if (!complete) return false;
        delete b.queue[index];
        if (!parked) b.head = uint64(index) + 1;
        return true;
    }

    /// @dev A refused payment at the head of a queue. A native entry is parked: it keeps everything it owes and leaves the
    /// line. A plain entry gives back the allowance it counted (nothing left the mediator), so it waits uncounted, and the
    /// next entry may use that allowance in the same call. An entry with a call keeps its count (its value moves whole
    /// once complete, so the count of an earlier window stays spent). A bridged copy's entry ends with `ReleaseFailed`.
    /// The writes here stay within `TRANSFER_GAS_RESERVE_AMOUNT`, so a refusal always leaves the gas to park.
    function _refuseHead(TokenBound storage b, Bound memory bound, uint256 counted, uint256 index) private {
        QueuedRelease storage entry = b.queue[index];
        uint256 owed = entry.value;
        address recipient = entry.recipient;
        bytes32 messageId = entry.messageId;
        if (bound.bridged) {
            _leaveHead(b);
            emit ReleaseFailed(bound.token, recipient, owed, messageId);
            return;
        }
        if (!entry.withCall) {
            b.allowanceLeft += counted;
            entry.remaining = owed;
        }
        entry.parked = true;
        _leaveHead(b);
        b.parkedTotal += owed;
        emit ReleaseParked(bound.token, recipient, owed, messageId, index);
    }

    /// @dev Moves the head past its entry. The entry's value leaves the queued total; the entry keeps its slot, and an
    /// index below the head is never read for a payout.
    function _leaveHead(TokenBound storage b) private {
        uint64 head = b.head;
        b.queuedTotal -= b.queue[head].value;
        b.head = head + 1;
    }

    /// @dev The payment of `payNow` from a queued entry, as a release.
    function _releaseOf(QueuedRelease storage entry, uint256 payNow) private view returns (Release memory) {
        return Release(entry.recipient, payNow, entry.messageId, entry.withCall, entry.callbackGas, entry.data);
    }

    /// @dev Pays a release and calls the account that received the tokens, when the release asks for a call. Returns
    /// false when the recipient refuses (`_tryRelease`); the caller then decides (revert, park, or end the copy's
    /// release). The record of a native token falls only by what is paid, so a refusal leaves it as it was. Only a
    /// contract is called back. It reverts on a lack of gas, so an executor cannot turn a lack of gas into a refusal.
    function _pay(mapping(address => NativeRecord) storage native, Bound memory bound, Release memory request)
        private
        returns (bool paid)
    {
        address token = bound.token;
        uint256 value = request.value;
        // A callback reports what arrived, not what the message names (HB-07): a native token may take a cut on the way.
        bool measure = !bound.bridged && request.withCall && request.recipient.code.length != 0;
        bool known;
        uint256 balanceBefore;
        if (measure) (known, balanceBefore) = _balanceOf(token, request.recipient);
        if (!_tryRelease(bound.bridged, token, request.recipient, value)) return false;
        if (!bound.bridged) _lowerRecord(native[token], value);
        emit TokensBridged(token, request.recipient, value, request.messageId);
        if (!request.withCall) return true;
        if (measure) request.value = _arrived(token, request.recipient, known, balanceBefore, value);
        _callback(token, request);
        return true;
    }

    /// @dev What a native release added to the balance of `recipient`, at most `value`. A copy is minted by its own
    /// `BridgedToken`, so it arrives whole and is not measured. A balance that the token does not report (a revert, or
    /// an answer shorter than 32 bytes) counts as nothing arrived: the callback then reports 0 and the tokens stay with
    /// the recipient. It never reports more than arrived, so a recipient that pays from its balance (`DeliveryRouter`)
    /// cannot pay this delivery from tokens that other deliveries left there. For a queued release with a call the
    /// measure is taken around the one transfer of its whole value, when the entry is complete.
    function _arrived(address token, address recipient, bool knownBefore, uint256 balanceBefore, uint256 value)
        private
        view
        returns (uint256)
    {
        (bool knownAfter, uint256 balanceAfter) = _balanceOf(token, recipient);
        if (!knownBefore || !knownAfter || balanceAfter <= balanceBefore) return 0;
        uint256 arrived = balanceAfter - balanceBefore;
        return arrived < value ? arrived : value;
    }

    /// @dev `balanceOf(account)` of a token, read without copying more than 32 bytes of the answer. A failed read that
    /// used up its gas reverts with `ReleaseOutOfGas`, so an executor cannot turn a lack of gas into a report of 0.
    /// @return known Whether the token answered with at least 32 bytes.
    function _balanceOf(address token, address account) private view returns (bool known, uint256 amount) {
        uint256 gasBefore = gasleft();
        bytes4 selector = IERC20.balanceOf.selector;
        assembly ("memory-safe") {
            mstore(0x00, selector)
            mstore(0x04, and(account, shr(96, not(0))))
            // The call runs first: Yul evaluates the arguments of `and` from right to left, so a `returndatasize()` in
            // the same expression would read the answer of the call before this one.
            let answered := staticcall(gas(), token, 0x00, 0x24, 0x00, 0x20)
            known := and(answered, gt(returndatasize(), 31))
            amount := mload(0x00)
        }
        if (!known) _revertIfOutOfGas(token, gasBefore, 0);
    }

    function _lowerRecord(NativeRecord storage record, uint256 value) private {
        record.balance = uint240(record.balance - value);
    }

    /// @dev Moves a release to `to`. A bridged copy is minted. A native token is transferred, within the reserve.
    /// @return Whether `to` received the tokens.
    function _tryRelease(bool bridged, address token, address to, uint256 value) private returns (bool) {
        if (!bridged) return _transferWithinReserve(token, to, value);
        uint256 gasBefore = gasleft();
        try IBurnableMintableERC677Token(token).mint(to, value) returns (bool minted) {
            return minted;
        } catch {
            _revertIfOutOfGas(token, gasBefore, 0);
            return false;
        }
    }

    /// @dev A transfer that cannot take the gas that the release needs afterwards. The call gets the gas that is left,
    /// less `TRANSFER_GAS_RESERVE_AMOUNT`, and fails when the token needs more. It reads the answer as `SafeERC20`
    /// does: the token must return true, or return nothing and have code. It reads 32 bytes of the answer at most, so a
    /// token cannot spend the reserve on a large answer. A gas left that is not above the reserve, and a failed call
    /// that used up its gas, revert the delivery with `ReleaseOutOfGas`.
    function _transferWithinReserve(address token, address to, uint256 value) private returns (bool success) {
        uint256 available = gasleft();
        if (available <= TRANSFER_GAS_RESERVE_AMOUNT) revert ReleaseOutOfGas(token);
        uint256 gasCap = available - TRANSFER_GAS_RESERVE_AMOUNT;
        bytes4 selector = IERC20.transfer.selector;
        assembly ("memory-safe") {
            let freePointer := mload(0x40)
            mstore(0x00, selector)
            mstore(0x04, and(to, shr(96, not(0))))
            mstore(0x24, value)
            success := call(gasCap, token, 0, 0x00, 0x44, 0x00, 0x20)
            if iszero(and(success, eq(mload(0x00), 1))) {
                success := and(success, and(iszero(returndatasize()), gt(extcodesize(token), 0)))
            }
            mstore(0x40, freePointer)
        }
        if (!success) _revertIfOutOfGas(token, available, TRANSFER_GAS_RESERVE_AMOUNT);
    }

    /// @dev Tells a lack of gas from a refusal, after a call that failed. A call that runs out of gas leaves the caller
    /// one 64th of the gas before the call, or the part that the caller held back (`reserve`), whichever is larger.
    /// A call that refused with gas to spare leaves more. So a gas left at or below `gasBefore / 64 + reserve` reverts
    /// with `ReleaseOutOfGas`: the callee used up what it got, and more gas may change the outcome.
    function _revertIfOutOfGas(address token, uint256 gasBefore, uint256 reserve) private view {
        if (gasleft() <= gasBefore / 64 + reserve) revert ReleaseOutOfGas(token);
    }

    /// @dev Calls `onTokenBridged` on the account that received the tokens, as OmniBridge does: only a contract is
    /// called. The call gets exactly the gas of the message (`ExactGasCall`): not enough gas reverts the delivery, and
    /// a callback that fails with its gas emits `CallbackFailed` and changes nothing else.
    function _callback(address token, Release memory request) private {
        address receiver = request.recipient;
        if (receiver.code.length == 0) return;
        bytes memory callData =
            abi.encodeWithSelector(IERC20Receiver.onTokenBridged.selector, token, request.value, request.data);
        if (!ExactGasCall.callWithExactGas(receiver, request.callbackGas, CALLBACK_GAS_RESERVE_AMOUNT, callData, 0)) {
            emit CallbackFailed(token, receiver, request.messageId);
        }
    }

    /// @notice What the current window may still release for a token, as `admit` would see it now. A bridged copy
    /// with no supply returns the largest number: its window opens with the value of the release that opens it.
    function allowanceRemaining(
        mapping(address => TokenBound) storage bounds,
        mapping(address => NativeRecord) storage native,
        Bound memory bound
    ) external view returns (uint256) {
        TokenBound storage b = bounds[bound.token];
        if (b.windowPlusOne == _windowPlusOne(bound)) return b.allowanceLeft;
        return _allowanceOf(b, native, bound, type(uint256).max);
    }

    /// @dev The allowance left in the current window. Every caller writes `allowanceLeft` with what it counted, so this
    /// function writes only the window. A new window takes a snapshot: `shareBps` of the matured base (`_base`),
    /// rounded up. A copy that holds nothing allows `firstValue`, the release that opens the window.
    function _openWindow(
        TokenBound storage b,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 firstValue
    ) private returns (uint256) {
        uint64 current = _windowPlusOne(bound);
        if (b.windowPlusOne == current) return b.allowanceLeft;
        b.windowPlusOne = current;
        return _allowanceOf(b, native, bound, firstValue);
    }

    /// @dev Counts the allowance of the current window against `wanted` (opening the window when it is new) and returns
    /// what it counted, at most `wanted`. What a copy counts is an inflow of the copy (`_recordInflow`): minted now, or
    /// counted against an entry with a call that mints when complete.
    function _count(
        TokenBound storage b,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 wanted
    ) private returns (uint256 counted) {
        uint256 left = _openWindow(b, native, bound, wanted);
        counted = left < wanted ? left : wanted;
        b.allowanceLeft = left - counted;
        if (bound.bridged && counted != 0) _recordInflow(b, bound.windowSeconds, counted);
    }

    function _windowPlusOne(Bound memory bound) private view returns (uint64) {
        return uint64(block.timestamp / bound.windowSeconds + 1);
    }

    /// @dev The base of the bound, less every inflow that is not yet `MATURITY_WINDOWS` full windows old (the buckets
    /// of the current window and of the `MATURITY_WINDOWS` windows before), at least zero. Native: the record
    /// (`mediatorBalance`). Copy: `totalSupply` plus what the windows counted against the head entry and did not mint
    /// yet (an entry with a call mints only when complete; it counts as if minted, so its allowance compounds as a
    /// plain entry's does). Outflows (releases, burns) lower the base at once. This base is never above the smallest
    /// base of the last `MATURITY_WINDOWS` windows (the current one and the 6 before) as the one-window rule of the
    /// amendment before measured it at any moment of them: what came in since that moment is young here, and what went
    /// out since lowers both.
    /// @return base The matured base.
    /// @return empty The token holds nothing at all: no record, or no supply and nothing counted.
    function _base(TokenBound storage b, mapping(address => NativeRecord) storage native, Bound memory bound)
        private
        view
        returns (uint256 base, bool empty)
    {
        if (bound.bridged) {
            base = IERC20(bound.token).totalSupply();
            // A plain entry keeps `value == remaining`; only an entry with a call has counted and unminted value.
            // With no queue the head index holds no entry and reads as zero.
            QueuedRelease storage head = b.queue[b.head];
            unchecked {
                base += head.value - head.remaining;
            }
        } else {
            base = native[bound.token].balance;
        }
        empty = base == 0;
        uint256 current = block.timestamp / bound.windowSeconds;
        // A bucket is young when it belongs to the current window or to one of the `MATURITY_WINDOWS` windows before.
        // Windows are compared modulo 2**16: a stale bucket whose window is a multiple of 65,536 windows behind (or
        // that plus up to `MATURITY_WINDOWS`) reads as young, which only lowers the base. The sum cannot overflow:
        // `MATURITY_WINDOWS + 1` buckets of at most `type(uint240).max` each.
        uint256 young;
        unchecked {
            for (uint256 i; i <= MATURITY_WINDOWS; ++i) {
                uint256 bucket = b.inflows[i];
                if (uint16(current) - uint16(bucket) <= MATURITY_WINDOWS) young += bucket >> 16;
            }
        }
        base = base > young ? base - young : 0;
    }

    /// @dev Adds `amount` to the inflow of the current window. A window keeps its bucket in a ring
    /// (`inflows[window % (MATURITY_WINDOWS + 1)]`), so the buckets of the `MATURITY_WINDOWS` windows before are never
    /// touched and a bucket that holds an older window (matured by then) is overwritten. One word is written. A bucket
    /// stops at `type(uint240).max`, the width of a native record: a bucket that full is at least any record, and at
    /// least the supply of a copy (the copies outstanding never pass the record on the other chain), so the base is
    /// zero then.
    function _recordInflow(TokenBound storage b, uint256 windowSeconds, uint256 amount) private {
        uint256 current = block.timestamp / windowSeconds;
        uint256 slot = current % (MATURITY_WINDOWS + 1);
        uint256 bucket = b.inflows[slot];
        uint256 sum = (uint16(bucket) == uint16(current) ? bucket >> 16 : 0) + amount;
        if (sum > type(uint240).max) sum = type(uint240).max;
        b.inflows[slot] = sum << 16 | uint16(current);
    }

    /// @dev `shareBps` of the matured base (`_base`), rounded up, so a base above zero always allows at least 1. A
    /// copy that holds nothing (no supply, nothing counted) allows `firstValue`, so a new copy can start; a copy whose
    /// supply is all younger than `MATURITY_WINDOWS` full windows allows nothing until it matures. A native token with
    /// a matured base of zero allows nothing.
    function _allowanceOf(
        TokenBound storage b,
        mapping(address => NativeRecord) storage native,
        Bound memory bound,
        uint256 firstValue
    ) private view returns (uint256) {
        uint256 share = bound.shareBps;
        if (share == UNCAPPED_SHARE_BPS) return type(uint256).max;
        (uint256 base, bool empty) = _base(b, native, bound);
        if (base == 0) return bound.bridged && empty ? firstValue : 0;
        uint256 rest = base % BPS * share;
        return base / BPS * share + (rest + BPS - 1) / BPS;
    }

    /// @dev The name, the symbol and the decimals of a native token for its first message. A token with neither a name
    /// nor a symbol is refused.
    function readMetadata(address token)
        internal
        view
        returns (string memory name, string memory symbol, uint8 decimals)
    {
        name = TokenReader.readName(token);
        symbol = TokenReader.readSymbol(token);
        if (bytes(name).length == 0 && bytes(symbol).length == 0) revert NoTokenName(token);
        decimals = TokenReader.readDecimals(token);
    }
}
