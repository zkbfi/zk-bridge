// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BridgedToken} from "./BridgedToken.sol";
import {ITokenParameters} from "./ITokenParameters.sol";
import {COPY_NAME_CONNECTOR, COPY_SYMBOL_PREFIX} from "./MediatorPayloads.sol";

/// @title TokenFactory
/// @notice Deploys the bridged copies of native tokens at addresses that can be computed. Only the mediator may call
/// `deploy`. The factory has no owner and no token image to change: every copy has the same code.
/// @dev The address of a copy is `CREATE2(factory, salt, creationCode)` with `salt = keccak256(abi.encode(homeChainId,
/// nativeToken))`. The creation code has no arguments, so the name, the symbol and the decimals do not change the
/// address. The factory holds them in storage during the deployment, and the token reads them in its constructor.
contract TokenFactory is ITokenParameters {
    /// @notice Only the mediator may deploy.
    error NotMediator(address caller);
    /// @notice The name of the home chain is longer than 32 bytes, so it does not fit in one immutable word.
    error HomeChainNameTooLong(uint256 length);

    /// @dev What the token constructor reads while a deployment runs.
    struct Parameters {
        string name;
        string symbol;
        uint8 decimals;
    }

    /// @notice The only account that may call `deploy`, and the only account that may mint and burn the copies.
    address public immutable mediator;

    /// @dev The name of the chain where the native tokens of this factory live, left aligned in one word, and its
    /// length. Both are immutable: they are part of the code, not of the storage.
    bytes32 private immutable _homeChainNameWord;
    uint256 private immutable _homeChainNameLength;

    Parameters private _pending;

    /// @param mediator_ The mediator that owns the factory.
    /// @param homeChainName_ The name of the other chain, where the native tokens live. At most 32 bytes.
    constructor(address mediator_, string memory homeChainName_) {
        uint256 length = bytes(homeChainName_).length;
        if (length > 32) revert HomeChainNameTooLong(length);
        mediator = mediator_;
        _homeChainNameWord = bytes32(bytes(homeChainName_));
        _homeChainNameLength = length;
    }

    /// @notice The name of the chain where the native tokens of this factory live. `deploy` adds it to the name of
    /// each copy, so a copy reads "<name> from <home chain>". It is set in the constructor and nothing changes it.
    function homeChainName() external view returns (string memory) {
        return _homeChainName();
    }

    function _homeChainName() private view returns (string memory) {
        bytes memory name = abi.encodePacked(_homeChainNameWord);
        uint256 length = _homeChainNameLength;
        assembly ("memory-safe") {
            mstore(name, length)
        }
        return string(name);
    }

    /// @notice Deploys the copy of `nativeToken` with the names the mediator gives a copy: "<name> from <home chain>"
    /// and "z<symbol>". An empty name takes the symbol, and an empty symbol takes the name. It reverts when the copy
    /// exists. The mediator refuses a token with neither name nor symbol before it calls.
    /// @dev The address is deterministic: the salt is `keccak256(abi.encode(chainId, nativeToken))`, so the name, the
    /// symbol and the decimals stay out of it. `chainId` is the home chain of the native token, the other half of the
    /// salt. The token reads `block.chainid` for its own permit domain. Only the mediator may call it.
    /// @param name The name of the native token (may be empty).
    /// @param symbol The symbol of the native token (may be empty).
    /// @param decimals The decimals of the copy.
    /// @param chainId The home chain of the native token.
    /// @param nativeToken The native token, on the home chain.
    /// @return token The address of the new copy (`predictAddress`).
    function deploy(
        string calldata name,
        string calldata symbol,
        uint8 decimals,
        uint256 chainId,
        address nativeToken
    ) external returns (address token) {
        if (msg.sender != mediator) revert NotMediator(msg.sender);
        string memory baseName = bytes(name).length == 0 ? symbol : name;
        string memory baseSymbol = bytes(symbol).length == 0 ? name : symbol;
        _pending = Parameters(
            string.concat(baseName, COPY_NAME_CONNECTOR, _homeChainName()),
            string.concat(COPY_SYMBOL_PREFIX, baseSymbol),
            decimals
        );
        token = address(new BridgedToken{salt: _salt(chainId, nativeToken)}());
        delete _pending;
    }

    /// @notice The address where the copy of `nativeToken` is, or will be, deployed.
    /// @param chainId The home chain of the native token.
    /// @param nativeToken The native token, on the home chain.
    function predictAddress(uint256 chainId, address nativeToken) external view returns (address) {
        bytes32 hash = keccak256(
            abi.encodePacked(
                bytes1(0xff), address(this), _salt(chainId, nativeToken), keccak256(type(BridgedToken).creationCode)
            )
        );
        return address(uint160(uint256(hash)));
    }

    /// @inheritdoc ITokenParameters
    function parameters() external view returns (string memory, string memory, uint8, address) {
        return (_pending.name, _pending.symbol, _pending.decimals, mediator);
    }

    function _salt(uint256 chainId, address nativeToken) private pure returns (bytes32) {
        return keccak256(abi.encode(chainId, nativeToken));
    }
}
