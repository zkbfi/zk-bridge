// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================================
// TEST ONLY. NEVER DEPLOY. This file holds deliberately broken copies of the delivery checks of `MessageBridge`. Each
// copy drops exactly one check, so that `ForgedMessageMutants.t.sol` can show what a forged message looks like when that
// one check is missing. Nothing under `src/` uses this file, and the real contracts are not changed.
// =====================================================================================================================

import {BeaconProofVerifier} from "../../../src/hardened/BeaconProofVerifier.sol";
import {BeaconLayoutLib} from "../../../src/hardened/BeaconLayoutLib.sol";
import {ForkShape} from "../../../src/hardened/ForkShape.sol";
import {MessageBridge} from "../../../src/hardened/MessageBridge.sol";
import {ReceiptProofLib} from "../../../src/hardened/ReceiptProofLib.sol";
import {AmbMessageCodec} from "../../../src/hardened/AmbMessageCodec.sol";
import {SSZ} from "../../../src/hardened/SSZ.sol";
import {RLPReader} from "../../../src/hardened/vendor/optimism/rlp/RLPReader.sol";
import {Bytes} from "../../../src/hardened/vendor/optimism/Bytes.sol";

/// @title MutantMerkleTrie (TEST ONLY)
/// @notice A copy of the vendored Optimism `MerkleTrie.get` (MIT, see `src/hardened/vendor/optimism/LICENSE`) with one
/// switch: `checkInnerHashes`. When it is false, the copy still checks that the first node hashes to the root, but it no
/// longer checks that each later node hashes to the reference that its parent holds. That is the one check this mutant
/// drops. With the switch on, the copy behaves like the vendored library line for line.
library MutantMerkleTrie {
    struct TrieNode {
        bytes encoded;
        RLPReader.RLPItem[] decoded;
    }

    uint256 internal constant TREE_RADIX = 16;
    uint256 internal constant BRANCH_NODE_LENGTH = TREE_RADIX + 1;
    uint256 internal constant LEAF_OR_EXTENSION_NODE_LENGTH = 2;
    uint8 internal constant PREFIX_EXTENSION_EVEN = 0;
    uint8 internal constant PREFIX_EXTENSION_ODD = 1;
    uint8 internal constant PREFIX_LEAF_EVEN = 2;
    uint8 internal constant PREFIX_LEAF_ODD = 3;

    function get(bytes memory _key, bytes[] memory _proof, bytes32 _root, bool checkInnerHashes)
        internal
        pure
        returns (bytes memory value_)
    {
        require(_key.length > 0, "MerkleTrie: empty key");

        TrieNode[] memory proof = _parseProof(_proof);
        bytes memory key = Bytes.toNibbles(_key);
        bytes memory currentNodeID = abi.encodePacked(_root);
        uint256 currentKeyIndex = 0;

        for (uint256 i = 0; i < proof.length; i++) {
            TrieNode memory currentNode = proof[i];
            require(currentKeyIndex <= key.length, "MerkleTrie: key index exceeds total key length");

            if (currentKeyIndex == 0) {
                require(
                    Bytes.equal(abi.encodePacked(keccak256(currentNode.encoded)), currentNodeID),
                    "MerkleTrie: invalid root hash"
                );
            } else if (!checkInnerHashes) {
                // MUTATION: the node is taken as it is. Its hash is never compared with the parent's reference.
            } else if (currentNode.encoded.length >= 32) {
                require(
                    Bytes.equal(abi.encodePacked(keccak256(currentNode.encoded)), currentNodeID),
                    "MerkleTrie: invalid large internal hash"
                );
            } else {
                require(Bytes.equal(currentNode.encoded, currentNodeID), "MerkleTrie: invalid internal node hash");
            }

            if (currentNode.decoded.length == BRANCH_NODE_LENGTH) {
                if (currentKeyIndex == key.length) {
                    value_ = RLPReader.readBytes(currentNode.decoded[TREE_RADIX]);
                    require(value_.length > 0, "MerkleTrie: value length must be greater than zero (branch)");
                    require(i == proof.length - 1, "MerkleTrie: value node must be last node in proof (branch)");
                    return value_;
                } else {
                    uint8 branchKey = uint8(key[currentKeyIndex]);
                    RLPReader.RLPItem memory nextNode = currentNode.decoded[branchKey];
                    currentNodeID = _getNodeID(nextNode);
                    currentKeyIndex += 1;
                }
            } else if (currentNode.decoded.length == LEAF_OR_EXTENSION_NODE_LENGTH) {
                bytes memory path = Bytes.toNibbles(RLPReader.readBytes(currentNode.decoded[0]));
                uint8 prefix = uint8(path[0]);
                uint8 offset = 2 - (prefix % 2);
                bytes memory pathRemainder = Bytes.slice(path, offset);
                bytes memory keyRemainder = Bytes.slice(key, currentKeyIndex);
                uint256 sharedNibbleLength = _getSharedNibbleLength(pathRemainder, keyRemainder);
                require(
                    pathRemainder.length == sharedNibbleLength,
                    "MerkleTrie: path remainder must share all nibbles with key"
                );
                if (prefix == PREFIX_LEAF_EVEN || prefix == PREFIX_LEAF_ODD) {
                    require(
                        keyRemainder.length == sharedNibbleLength,
                        "MerkleTrie: key remainder must be identical to path remainder"
                    );
                    value_ = RLPReader.readBytes(currentNode.decoded[1]);
                    require(value_.length > 0, "MerkleTrie: value length must be greater than zero (leaf)");
                    require(i == proof.length - 1, "MerkleTrie: value node must be last node in proof (leaf)");
                    return value_;
                } else if (prefix == PREFIX_EXTENSION_EVEN || prefix == PREFIX_EXTENSION_ODD) {
                    currentNodeID = _getNodeID(currentNode.decoded[1]);
                    currentKeyIndex += sharedNibbleLength;
                } else {
                    revert("MerkleTrie: received a node with an unknown prefix");
                }
            } else {
                revert("MerkleTrie: received an unparseable node");
            }
        }

        revert("MerkleTrie: ran out of proof elements");
    }

    function _parseProof(bytes[] memory _proof) private pure returns (TrieNode[] memory proof_) {
        proof_ = new TrieNode[](_proof.length);
        for (uint256 i = 0; i < _proof.length; i++) {
            proof_[i] = TrieNode({encoded: _proof[i], decoded: RLPReader.readList(_proof[i])});
        }
    }

    function _getNodeID(RLPReader.RLPItem memory _node) private pure returns (bytes memory) {
        return _node.length < 32 ? RLPReader.readRawBytes(_node) : RLPReader.readBytes(_node);
    }

    function _getSharedNibbleLength(bytes memory _a, bytes memory _b) private pure returns (uint256 shared_) {
        uint256 max = (_a.length < _b.length) ? _a.length : _b.length;
        while (shared_ < max && _a[shared_] == _b[shared_]) {
            shared_++;
        }
    }
}

/// @title MutantMessageBridge (TEST ONLY)
/// @notice The receiving half of `MessageBridge`, rebuilt from the same pieces, with one check that a test can switch
/// off. The beacon checks (anchor, ancestry, block hash branch) are the inherited real ones from `BeaconProofVerifier`
/// and `BeaconLayoutLib`. The receipt, log and message checks are the real internal helpers of `ReceiptProofLib` and
/// `AmbMessageCodec`, called in the same order as `MessageBridge.executeMessage`. With `Mutation.None` the contract
/// accepts and refuses what the real bridge accepts and refuses (the test file checks that on the forged inputs).
///
/// It also has a stub `requireToPassMessage` so that a `TokenMediator` can lock tokens through it. The stub sends
/// nothing anywhere; it only exists so the test can fill the mediator with tokens that a forged message then takes.
contract MutantMessageBridge is BeaconProofVerifier {
    /// @notice The one check that this copy leaves out.
    /// @param None No check is left out.
    /// @param NoEmitterCheck The log may come from any contract, not only from the remote bridge.
    /// @param NoInnerTrieHashCheck The receipt trie proof is linked to the root only at its first node.
    /// @param NoBlockHashPositionRule `addBlockHashLayoutWithoutPositionRule` accepts any position that the stored
    /// evidence matches, for example `graffiti`, instead of only `execution_payload.block_hash`.
    enum Mutation {
        None,
        NoEmitterCheck,
        NoInnerTrieHashCheck,
        NoBlockHashPositionRule
    }

    bytes32 public constant USER_REQUEST_TOPIC = keccak256("UserRequestForAffirmation(bytes32,bytes)");

    Mutation public immutable mutation;
    uint64 public immutable localChainId;
    uint64 public immutable remoteChainId;
    address public immutable remoteBridge;

    mapping(bytes32 => bool) public delivered;
    address private _activeSender;
    bytes32 private _activeMessageId;
    bytes32 private _activeTransactionHash;
    uint64 private _stubNonce;
    LayoutTables private _layouts;

    event AffirmationCompleted(
        address indexed sender, address indexed executor, bytes32 indexed messageId, bool status
    );

    constructor(
        address lightClient_,
        uint64 remoteChainId_,
        address remoteBridge_,
        uint64 capellaEra_,
        address remoteLightClient_,
        Mutation mutation_
    ) BeaconProofVerifier(lightClient_, capellaEra_, remoteLightClient_) {
        localChainId = uint64(block.chainid);
        remoteChainId = remoteChainId_;
        remoteBridge = remoteBridge_;
        mutation = mutation_;
    }

    // ------------------------------------------------------------------ delivery (same order as MessageBridge)

    function executeMessage(MessageBridge.MessageProof calldata proof) external {
        if (_activeMessageId != bytes32(0)) revert MessageBridge.MessageInProgress(_activeMessageId);
        if (proof.receiptIndex != proof.transactionIndex) {
            revert MessageBridge.IndexMismatch(proof.receiptIndex, proof.transactionIndex);
        }
        _requireAncestry(proof.anchorHeader, proof.sourceHeader, proof.ancestryBranch);
        _requireBlockHashBranch(
            keccak256(proof.executionHeaderRlp), proof.sourceHeader, proof.blockHashBranch, proof.sourceFork
        );

        (bytes memory receipt, bytes32 sourceTransactionHash) = _receiptAndTransaction(proof);
        (bytes32 topicMessageId, bytes memory encoded) = _messageOf(ReceiptProofLib.receiptLog(receipt, proof.logIndex));

        (AmbMessageCodec.Header memory header, bytes memory data) = AmbMessageCodec.decode(encoded);
        _requireAcceptableMessage(header, topicMessageId);
        if (delivered[header.messageId]) revert MessageBridge.AlreadyDelivered(header.messageId);
        delivered[header.messageId] = true;

        _activeSender = header.sender;
        _activeMessageId = header.messageId;
        _activeTransactionHash = sourceTransactionHash;
        (bool ok, bytes memory returned) = header.executor.call(data);
        if (!ok) {
            assembly {
                revert(add(returned, 32), mload(returned))
            }
        }
        _activeSender = address(0);
        _activeMessageId = bytes32(0);
        _activeTransactionHash = bytes32(0);
        emit AffirmationCompleted(header.sender, header.executor, header.messageId, true);
    }

    function _receiptAndTransaction(MessageBridge.MessageProof calldata proof)
        private
        view
        returns (bytes memory receipt, bytes32 sourceTransactionHash)
    {
        RLPReader.RLPItem[] memory headerItems = RLPReader.readList(proof.executionHeaderRlp);
        bytes32 receiptsRoot = ReceiptProofLib.headerRoot(headerItems, ReceiptProofLib.RECEIPTS_ROOT_FIELD);
        bytes32 transactionsRoot = ReceiptProofLib.headerRoot(headerItems, ReceiptProofLib.TRANSACTIONS_ROOT_FIELD);
        bytes memory key = ReceiptProofLib.encodeUint(proof.receiptIndex);
        bool innerHashes = mutation != Mutation.NoInnerTrieHashCheck;
        receipt = MutantMerkleTrie.get(key, proof.receiptProof, receiptsRoot, innerHashes);
        sourceTransactionHash = keccak256(MutantMerkleTrie.get(key, proof.transactionProof, transactionsRoot, true));
    }

    function _messageOf(RLPReader.RLPItem memory log) private view returns (bytes32 topicMessageId, bytes memory encoded) {
        RLPReader.RLPItem[] memory logFields = ReceiptProofLib.logFieldsOf(log);
        if (mutation != Mutation.NoEmitterCheck) {
            ReceiptProofLib.requireEmitter(logFields[0], remoteBridge);
        }
        // MUTATION (NoEmitterCheck): the emitter field is not read at all.
        RLPReader.RLPItem[] memory topics = RLPReader.readList(logFields[1]);
        if (topics.length == 0) revert WrongEventTopic(bytes32(0));
        bytes32 topic0 = ReceiptProofLib.toBytes32(RLPReader.readBytes(topics[0]));
        if (topic0 != USER_REQUEST_TOPIC) revert WrongEventTopic(topic0);
        if (topics.length != 2) revert MalformedLog();
        topicMessageId = ReceiptProofLib.toBytes32(RLPReader.readBytes(topics[1]));
        encoded = ReceiptProofLib.decodeBytes(RLPReader.readBytes(logFields[2]));
    }

    function _requireAcceptableMessage(AmbMessageCodec.Header memory header, bytes32 topicMessageId) private view {
        if (header.messageId != topicMessageId) revert MessageBridge.MessageIdMismatch(topicMessageId, header.messageId);
        if (!AmbMessageCodec.hasValidVersion(header.messageId)) revert MessageBridge.MessageVersionInvalid(header.messageId);
        if (header.sourceChainId != remoteChainId) revert MessageBridge.WrongSourceChain(remoteChainId, header.sourceChainId);
        if (header.destinationChainId != localChainId) {
            revert MessageBridge.WrongDestinationChain(localChainId, header.destinationChainId);
        }
        if (header.dataType != AmbMessageCodec.DATA_TYPE_PASS && header.dataType != AmbMessageCodec.DATA_TYPE_CONFIRM) {
            revert MessageBridge.UnknownDataType(header.dataType);
        }
    }

    // ------------------------------------------------------------------ the layout rule without its position check

    /// @notice `addBlockHashLayout` without `_isBlockHashPosition`. Every other step of `BeaconLayoutLib.addBlockHashLayout`
    /// is kept: the stored header, the stored execution block hash, the plain fork shape, the branch, the range rule.
    /// Only usable on a `NoBlockHashPositionRule` mutant.
    function addBlockHashLayoutWithoutPositionRule(uint256 blockHashGindex, BlockHashEvidence calldata evidence) external {
        require(mutation == Mutation.NoBlockHashPositionRule, "MutantMessageBridge: not this mutant");
        if (blockHashGindex == 0 || SSZ.depthOf(blockHashGindex) > 16) revert LayoutOutOfBounds(blockHashGindex);
        // MUTATION: no `_isBlockHashPosition(blockHashGindex)` check here.
        bytes32 headerRoot = SSZ.hashTreeRoot(evidence.header);
        bytes32 stored = lightClient.headers(evidence.header.slot);
        if (stored == bytes32(0) || stored != headerRoot) revert AnchorNotStored(evidence.header.slot, headerRoot);
        uint64 slot = evidence.header.slot;
        bytes32 storedBlockHash = lightClient.executionBlockHashes(slot);
        if (storedBlockHash == bytes32(0)) revert EvidenceSlotNotStored(slot);
        (ForkShape.Verdict verdict, uint8 shape) = ForkShape.judge(
            evidence.header.stateRoot,
            evidence.fork.version,
            evidence.fork.versionBranch,
            evidence.fork.genesisValidatorsRootBranch,
            lightClient.genesisValidatorsRoot()
        );
        if (verdict != ForkShape.Verdict.Allowed) revert ForkShapeProofInvalid(uint8(verdict));
        if (shape == ForkShape.PROGRESSIVE) revert GloasSlotRefused(slot);
        if (!SSZ.isValidBranch(storedBlockHash, evidence.branch, blockHashGindex, evidence.header.bodyRoot)) {
            revert LayoutEvidenceInvalid();
        }
        SlotRange[] storage table = _layouts.bodies;
        uint256 index = BeaconLayoutLib.planRange(blockHashGindex, slot, table);
        if (index == table.length) {
            table.push(SlotRange({gindex: blockHashGindex, firstSlot: slot, lastSlot: slot}));
        } else {
            SlotRange storage row = table[index];
            if (slot < row.firstSlot) row.firstSlot = slot;
            if (slot > row.lastSlot) row.lastSlot = slot;
        }
    }

    // ------------------------------------------------------------------ the parts of IAMB a TokenMediator reads

    /// @notice A stub send. It returns a fresh identifier and does nothing else.
    function requireToPassMessage(address, bytes calldata, uint256) external returns (bytes32) {
        return keccak256(abi.encode("mutant stub send", _stubNonce++));
    }

    function messageSender() external view returns (address) {
        return _activeSender;
    }

    function messageId() external view returns (bytes32) {
        return _activeMessageId;
    }

    function transactionHash() external view returns (bytes32) {
        return _activeTransactionHash;
    }

    function messageSourceChainId() external view returns (bytes32) {
        if (_activeMessageId == bytes32(0)) return bytes32(0);
        return bytes32(uint256(remoteChainId));
    }

    function destinationChainId() external view returns (uint256) {
        return remoteChainId;
    }

    function _layoutTables() internal view override returns (LayoutTables storage) {
        return _layouts;
    }
}
