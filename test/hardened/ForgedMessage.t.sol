// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {stdError} from "forge-std/StdError.sol";
import {BeaconProofVerifier} from "../../src/hardened/BeaconProofVerifier.sol";
import {MessageBridge} from "../../src/hardened/MessageBridge.sol";
import {AmbMessageCodec} from "../../src/hardened/AmbMessageCodec.sol";
import {IAMB} from "../../src/hardened/IAMB.sol";
import {BeaconBlockHeader, SSZ} from "../../src/hardened/SSZ.sol";
import {MerkleTrie} from "../../src/hardened/vendor/optimism/trie/MerkleTrie.sol";
import {MessageScenes} from "./utils/MessageScenes.sol";
import {MessageFixtures} from "./utils/MessageFixtures.sol";
import {DynamicProofs} from "./utils/DynamicProofs.sol";
import {WithdrawalScenes} from "./utils/WithdrawalScenes.sol";
import {ReceiptBuilder} from "./utils/ReceiptBuilder.sol";
import {TrieBuilder} from "./utils/TrieBuilder.sol";
import {ForkProofs} from "./utils/ForkProofs.sol";

/// @notice A contract an attacker deploys on the source chain. It emits an event with the same signature as the bridge's
/// message request, with whatever identifier and message the attacker chooses.
contract LookalikeEmitter {
    event UserRequestForAffirmation(bytes32 indexed messageId, bytes encodedData);

    function emitRequest(bytes32 id, bytes calldata encoded) external {
        emit UserRequestForAffirmation(id, encoded);
    }
}

/// @notice Calls the vendored trie library directly, so a test can ask it for a key that no bridge proof can name.
contract TrieProbe {
    function get(bytes memory key, bytes[] memory proof, bytes32 root) external pure returns (bytes memory) {
        return MerkleTrie.get(key, proof, root);
    }
}

/// @notice What the forged-message tests share: building messages and logs by hand, building a block around them, and
/// building a beacon scene whose stored (honest) anchor proves that block. Part B (`ForgedMessageMutants.t.sol`) builds
/// on it too.
abstract contract ForgedMessageBase is MessageScenes, DynamicProofs {
    /// @dev The mediator on chain A that a forged message pretends to come from.
    address internal constant REMOTE_MEDIATOR = 0x00000000000000000000000000000000eD1a7000;
    /// @dev Where a forged message points when its target does not matter (the forgery is refused before the call).
    address internal constant SOME_TARGET = 0x000000000000000000000000000000000000bEEF;

    /// @dev Both bases build on `WithdrawalScenes.setUp`.
    function setUp() public virtual override(MessageScenes, WithdrawalScenes) {
        super.setUp();
    }

    // ---------------------------------------------------------------- messages and logs

    /// @dev The identifier that the remote bridge gives its message number `nonce`.
    function _remoteId(uint64 nonce) internal pure returns (bytes32) {
        return AmbMessageCodec.messageIdPrefix(CHAIN_A, MessageFixtures.REMOTE_BRIDGE) | bytes32(uint256(nonce));
    }

    /// @dev A message in the byte layout of `AmbMessageCodec.encode`, written here independently.
    function _encodeMessage(bytes32 id, address sender, address executor, uint256 source, uint256 destination, bytes memory data)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(
            id,
            sender,
            executor,
            uint32(0),
            uint8(AmbMessageCodec.chainIdLength(source)),
            uint8(AmbMessageCodec.chainIdLength(destination)),
            AmbMessageCodec.DATA_TYPE_PASS,
            _chainBytes(source),
            _chainBytes(destination),
            data
        );
    }

    function _chainBytes(uint256 chainId) internal pure returns (bytes memory out) {
        uint256 length = AmbMessageCodec.chainIdLength(chainId);
        out = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            out[length - 1 - i] = bytes1(uint8(chainId >> (8 * i)));
        }
    }

    /// @dev A message from chain A to chain B that looks like the remote mediator sent it.
    function _forgedMessage(bytes32 id, address executor, bytes memory data) internal pure returns (bytes memory) {
        return _encodeMessage(id, REMOTE_MEDIATOR, executor, CHAIN_A, CHAIN_B, data);
    }

    /// @dev A `UserRequestForAffirmation` log of `emitter`, with the event data that the bridge writes.
    function _requestLog(address emitter, bytes32 id, bytes memory encoded)
        internal
        pure
        returns (ReceiptBuilder.LogEntry memory entry)
    {
        bytes32[] memory topics = new bytes32[](2);
        topics[0] = keccak256("UserRequestForAffirmation(bytes32,bytes)");
        topics[1] = id;
        entry = ReceiptBuilder.LogEntry({emitter: emitter, topics: topics, data: abi.encode(encoded)});
    }

    function _one(ReceiptBuilder.LogEntry memory entry) internal pure returns (ReceiptBuilder.LogEntry[] memory list) {
        list = new ReceiptBuilder.LogEntry[](1);
        list[0] = entry;
    }

    function _successReceipt(ReceiptBuilder.LogEntry[] memory logs) internal pure returns (bytes memory) {
        return ReceiptBuilder.receipt(2, ReceiptBuilder.ReceiptStatus.Success, logs);
    }

    /// @dev A block of eight transactions with `receipt` and `transaction` at position 3, and fillers around them.
    function _blockAt3(bytes memory receipt, bytes memory transaction) internal pure returns (ReceiptBuilder.Block memory) {
        return ReceiptBuilder.assemble(8, 3, receipt, transaction);
    }

    function _targets(BeaconProofVerifier only) internal pure returns (BeaconProofVerifier[] memory list) {
        list = new BeaconProofVerifier[](1);
        list[0] = only;
    }

    function _targets(BeaconProofVerifier first, BeaconProofVerifier second)
        internal
        pure
        returns (BeaconProofVerifier[] memory list)
    {
        list = new BeaconProofVerifier[](2);
        list[0] = first;
        list[1] = second;
    }

    /// @notice Stores an honest beacon scene whose execution header holds the roots of `built`, adds the fork layouts to
    /// every bridge in `targets`, and returns the proof of log `logIndex` of the receipt at `index`. Everything in the
    /// scene is "honest": the anchor is a header the light client stored, and the block is in its ancestry.
    function _proveBlock(
        ReceiptBuilder.Block memory built,
        uint256 index,
        uint256 logIndex,
        BeaconProofVerifier[] memory targets
    ) internal returns (MessageBridge.MessageProof memory proof) {
        SceneParams memory params = _defaultParams();
        Scene memory scene = _buildScene(
            MessageFixtures.deliver(), params, _executionHeaderRlp(built.receiptsRoot, built.transactionsRoot, 17)
        );
        _storeScene(lightClientForB, GENESIS_ROOT_A, params, scene);
        for (uint256 i = 0; i < targets.length; i++) {
            _addLayouts(targets[i], lightClientForB, params, scene);
        }
        proof = _clone(scene.proof);
        proof.receiptProof = ReceiptBuilder.receiptProofOf(built, index);
        proof.receiptIndex = index;
        proof.transactionProof = ReceiptBuilder.transactionProofOf(built, index);
        proof.transactionIndex = index;
        proof.logIndex = logIndex;
    }

    function _proveBlock(ReceiptBuilder.Block memory built, uint256 index, uint256 logIndex)
        internal
        returns (MessageBridge.MessageProof memory)
    {
        return _proveBlock(built, index, logIndex, _targets(bridge));
    }

    function _expectRefusal(MessageBridge.MessageProof memory proof, bytes memory revertData) internal {
        vm.chainId(CHAIN_B);
        vm.expectRevert(revertData);
        bridge.executeMessage(proof);
    }

    // ---------------------------------------------------------------- the graffiti world (shared with Part B)

    /// @notice A source block whose proposer wrote the hash of a FORGED execution header into `graffiti`, and two stored
    /// blocks around it whose proposer wrote their own (stored) execution block hash into `graffiti` as well.
    /// @param proof The forged proof: the block hash branch is the branch of `graffiti` (position 18, 4 entries).
    /// @param graffitiBefore Evidence that the stored hash of the block before sits at position 18.
    /// @param graffitiAfter The same for the block after.
    /// @param payloadBefore Evidence that the stored hash of the block before sits at the real position 812.
    /// @param payloadAfter The same for the block after.
    /// @param eth1Before Evidence that the stored hash of the block before sits at `eth1_data.block_hash` (70).
    /// @param rootsEvidence The `block_roots` evidence of the anchor (position 69).
    /// @param payloadBranch The branch of the real payload block hash of the source block (position 812).
    struct GraffitiWorld {
        MessageBridge.MessageProof proof;
        BeaconProofVerifier.BlockHashEvidence graffitiBefore;
        BeaconProofVerifier.BlockHashEvidence graffitiAfter;
        BeaconProofVerifier.BlockHashEvidence payloadBefore;
        BeaconProofVerifier.BlockHashEvidence payloadAfter;
        BeaconProofVerifier.BlockHashEvidence eth1Before;
        BeaconProofVerifier.BlockRootsEvidence rootsEvidence;
        bytes32[] payloadBranch;
    }

    uint256 internal constant GRAFFITI_GINDEX = 18;
    uint256 internal constant ETH1_BLOCK_HASH_GINDEX = 70;
    uint256 internal constant PAYLOAD_BLOCK_HASH_GINDEX = 812;

    /// @dev A body tree with three leaves: the payload block hash at 812, `graffiti` at 18, and `eth1_data.block_hash` at
    /// 70. Returns the root and the three branches.
    function _body(bytes32 payloadHash, bytes32 graffiti, bytes32 eth1BlockHash)
        internal
        pure
        returns (bytes32 root, bytes32[] memory payloadBranch, bytes32[] memory graffitiBranch, bytes32[] memory eth1Branch)
    {
        uint256[] memory gindices = new uint256[](3);
        bytes32[] memory leaves = new bytes32[](3);
        gindices[0] = PAYLOAD_BLOCK_HASH_GINDEX;
        leaves[0] = payloadHash;
        gindices[1] = GRAFFITI_GINDEX;
        leaves[1] = graffiti;
        gindices[2] = ETH1_BLOCK_HASH_GINDEX;
        leaves[2] = eth1BlockHash;
        bytes32[][] memory branches;
        (root, branches) = ForkProofs.sparseTree(gindices, leaves);
        return (root, branches[0], branches[1], branches[2]);
    }

    /// @dev A stored-to-be block at `slot` whose proposer copied its own execution block hash into graffiti and into the
    /// eth1 vote.
    function _copyingProposerBlock(uint64 slot)
        internal
        pure
        returns (
            BeaconBlockHeader memory header,
            bytes32[] memory payloadBranch,
            bytes32[] memory graffitiBranch,
            bytes32[] memory eth1Branch
        )
    {
        bytes32 bodyRoot;
        (bodyRoot, payloadBranch, graffitiBranch, eth1Branch) = _body(_execHash(slot), _execHash(slot), _execHash(slot));
        header = BeaconBlockHeader({
            slot: slot,
            proposerIndex: 3,
            parentRoot: keccak256(abi.encode("graffiti parent", slot)),
            stateRoot: _plainState().root,
            bodyRoot: bodyRoot
        });
    }

    /// @dev Stores the two copying proposers' blocks 40 slots before and after `depositSlot`, and fills in their evidence.
    function _storeCopyingProposers(GraffitiWorld memory world, uint64 depositSlot) internal {
        (BeaconBlockHeader memory before, bytes32[] memory payload, bytes32[] memory graffiti, bytes32[] memory eth1) =
            _copyingProposerBlock(depositSlot - 40);
        world.graffitiBefore = _hashEvidence(before, graffiti);
        world.payloadBefore = _hashEvidence(before, payload);
        world.eth1Before = _hashEvidence(before, eth1);
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, before.slot, SSZ.hashTreeRootMemory(before));
        require(lightClientForB.headers(before.slot) == SSZ.hashTreeRootMemory(before), "graffiti world: first scene only");

        BeaconBlockHeader memory later;
        (later, payload, graffiti,) = _copyingProposerBlock(depositSlot + 40);
        world.graffitiAfter = _hashEvidence(later, graffiti);
        world.payloadAfter = _hashEvidence(later, payload);
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, later.slot, SSZ.hashTreeRootMemory(later));
    }

    /// @dev The source block: its honest payload hash at 812, and `graffitiValue` in graffiti.
    function _graffitiSource(uint64 depositSlot, bytes32 graffitiValue)
        internal
        pure
        returns (BeaconBlockHeader memory source, bytes32[] memory payloadBranch, bytes32[] memory graffitiBranch)
    {
        bytes32 bodyRoot;
        (bodyRoot, payloadBranch, graffitiBranch,) =
            _body(keccak256(abi.encode("honest payload", depositSlot)), graffitiValue, bytes32(0));
        source = BeaconBlockHeader({
            slot: depositSlot,
            proposerIndex: 7,
            parentRoot: keccak256(abi.encode("graffiti source parent", depositSlot)),
            stateRoot: _plainState().root,
            bodyRoot: bodyRoot
        });
    }

    /// @notice Builds and stores the graffiti world for a forged execution block. The anchor is a header that the light
    /// client stored, its `block_roots` really hold the source block, and the source block really holds its own honest
    /// payload hash at 812. The only lie is in `graffiti`, a field the proposer writes freely.
    function _graffitiWorld(bytes memory forgedHeaderRlp, ReceiptBuilder.Block memory forged, uint256 index, uint256 logIndex)
        internal
        returns (GraffitiWorld memory world)
    {
        SceneParams memory params = _defaultParams();
        _storeCopyingProposers(world, params.depositSlot);

        BeaconBlockHeader memory source;
        bytes32[] memory sourceGraffiti;
        (source, world.payloadBranch, sourceGraffiti) = _graffitiSource(params.depositSlot, keccak256(forgedHeaderRlp));

        ForkProofs.ForkedState memory anchorState = _anchorState(params, SSZ.hashTreeRootMemory(source));
        BeaconBlockHeader memory anchor = BeaconBlockHeader({
            slot: params.anchorSlot,
            proposerIndex: 9,
            parentRoot: keccak256(abi.encode("graffiti anchor parent", params.anchorSlot)),
            stateRoot: anchorState.root,
            bodyRoot: keccak256("graffiti anchor body")
        });
        world.rootsEvidence = BeaconProofVerifier.BlockRootsEvidence(
            anchor, _fillerSlotA(params), _fillerSlotB(params), anchorState.extraBranches[1], anchorState.extraBranches[2]
        );
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, _fillerSlotA(params), _fillerRoot(_fillerSlotA(params)));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, _fillerSlotB(params), _fillerRoot(_fillerSlotB(params)));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, params.anchorSlot, SSZ.hashTreeRootMemory(anchor));

        world.proof.anchorHeader = anchor;
        world.proof.sourceHeader = source;
        world.proof.ancestryBranch = anchorState.extraBranches[0];
        world.proof.blockHashBranch = sourceGraffiti;
        world.proof.sourceFork = _plainState().fork;
        world.proof.executionHeaderRlp = forgedHeaderRlp;
        world.proof.receiptProof = ReceiptBuilder.receiptProofOf(forged, index);
        world.proof.receiptIndex = index;
        world.proof.transactionProof = ReceiptBuilder.transactionProofOf(forged, index);
        world.proof.transactionIndex = index;
        world.proof.logIndex = logIndex;
    }
}

/// @notice Part A of the forged-message review. The light client, the sync committee and the SP1 proof are assumed
/// honest: every anchor here is a header the light client really stored, and every block is really in its ancestry. Each
/// test is an attacker who controls everything else that a delivery takes (the proof bytes, the indices, the fork
/// proof, and any content that an ordinary user or a block proposer can put on the source chain) and tries to make the
/// destination bridge deliver a message that the remote bridge never sent. Every attempt must be refused, with the exact
/// error named. Attempts that existing tests already make are listed in the report, not repeated here.
contract ForgedMessageTest is ForgedMessageBase {
    LookalikeEmitter internal lookalike;
    TrieProbe internal probe;

    function setUp() public override {
        super.setUp();
        vm.chainId(CHAIN_A);
        lookalike = new LookalikeEmitter();
        probe = new TrieProbe();
    }

    /// @dev The forged message of most tests: it asks the recorder to run `data` as if the remote mediator had sent it.
    function _forged(uint64 nonce) internal pure returns (bytes32 id, bytes memory encoded) {
        id = _remoteId(nonce);
        encoded = _forgedMessage(id, MessageFixtures.TARGET_RECORDER, abi.encode("forged", nonce));
    }

    /// @dev A receipt of the remote bridge that holds the forged message, as the bridge would encode it.
    function _forgedBridgeReceipt(uint64 nonce) internal pure returns (bytes memory receipt, bytes32 id) {
        bytes memory encoded;
        (id, encoded) = _forged(nonce);
        receipt = _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded)));
    }

    /// @dev A harmless receipt of an ordinary transaction: one log of an unrelated contract.
    function _harmlessReceipt() internal pure returns (bytes memory) {
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = keccak256("Harmless()");
        return _successReceipt(_one(ReceiptBuilder.LogEntry(address(0xA11CE), topics, "")));
    }

    // ================================================================ step 5: Merkle Patricia proofs

    /// Attempt: the attacker sends an ordinary transaction whose call data is a complete receipt that holds a forged
    /// message log of the remote bridge. That transaction really is in the block, so its trie nodes are honest. The
    /// attacker hands the nodes of the TRANSACTION trie as the receipt proof. Result: refused, because the first node of a
    /// receipt proof must hash to the receipts root (`MerkleTrie: invalid root hash`). Splicing the transaction leaf under
    /// the honest receipt branch fails at the hash link (`invalid large internal hash`).
    function test_A01_mpt_transactionTrieNodesCannotStandInForAReceipt() public {
        (bytes memory forgedReceipt,) = _forgedBridgeReceipt(900);
        bytes memory attackerTransaction = ReceiptBuilder.transaction(2, forgedReceipt);
        ReceiptBuilder.Block memory built = _blockAt3(_harmlessReceipt(), attackerTransaction);
        MessageBridge.MessageProof memory proof = _proveBlock(built, 3, 0);

        MessageBridge.MessageProof memory swapped = _clone(proof);
        swapped.receiptProof = proof.transactionProof;
        _expectRefusal(swapped, bytes("MerkleTrie: invalid root hash"));

        MessageBridge.MessageProof memory spliced = _clone(proof);
        spliced.receiptProof[spliced.receiptProof.length - 1] = proof.transactionProof[proof.transactionProof.length - 1];
        _expectRefusal(spliced, bytes("MerkleTrie: invalid large internal hash"));
    }

    /// Attempt: a proof that ends at a branch node, asking for a key that is a strict prefix of keys in the trie, so that
    /// the walk stops at the branch with the whole key used up and returns the branch's (empty) value slot. Result: the
    /// vendored trie refuses it (`value length must be greater than zero (branch)`), with or without the nodes below the
    /// branch. At the bridge level the key comes from `encodeUint(index)`, and no receipt key is a prefix of another (0x80,
    /// 0x01 to 0x7f, 0x81xx, 0x82xxxx...), so such a branch cannot even be reached there; the library is tried directly.
    function test_A02_mpt_aKeyThatStopsAtABranchNodeIsRefused() public {
        bytes[] memory keys = new bytes[](2);
        bytes[] memory values = new bytes[](2);
        keys[0] = hex"0110";
        keys[1] = hex"0120";
        values[0] = abi.encode("first value, long enough to be hashed into its parent");
        values[1] = abi.encode("second value, long enough to be hashed into its parent");
        bytes32 root = TrieBuilder.rootOf(keys, values);
        bytes[] memory full = TrieBuilder.proofOf(keys, values, 0);
        assertEq(full.length, 3, "extension, branch, leaf");
        assertEq(probe.get(keys[0], full, root), values[0], "the honest key reads its value");

        bytes[] memory toBranch = new bytes[](2);
        toBranch[0] = full[0];
        toBranch[1] = full[1];
        vm.expectRevert(bytes("MerkleTrie: value length must be greater than zero (branch)"));
        probe.get(hex"01", toBranch, root);
        vm.expectRevert(bytes("MerkleTrie: value length must be greater than zero (branch)"));
        probe.get(hex"01", full, root);
    }

    /// Attempt: the honest proof of the receipt with one extra node after the leaf, in the hope that a parser reads the
    /// extra node as the value. Result: refused (`value node must be last node in proof (leaf)`).
    function test_A03_mpt_anExtraNodeAfterTheLeafIsRefused() public {
        ReceiptBuilder.Block memory built = _blockAt3(_harmlessReceipt(), ReceiptBuilder.transaction(2, "tx"));
        MessageBridge.MessageProof memory proof = _proveBlock(built, 3, 0);
        (bytes memory forgedReceipt,) = _forgedBridgeReceipt(901);
        bytes[] memory longer = new bytes[](proof.receiptProof.length + 1);
        for (uint256 i = 0; i < proof.receiptProof.length; i++) {
            longer[i] = proof.receiptProof[i];
        }
        bytes[] memory leafItems = new bytes[](2);
        leafItems[0] = TrieBuilder.encodeBytes(hex"20");
        leafItems[1] = TrieBuilder.encodeBytes(forgedReceipt);
        longer[longer.length - 1] = TrieBuilder.encodeList(leafItems);
        proof.receiptProof = longer;
        _expectRefusal(proof, bytes("MerkleTrie: value node must be last node in proof (leaf)"));
    }

    /// Attempt: replace the hashed leaf with a short node (under 32 bytes), which the trie compares byte for byte with
    /// the parent's reference instead of hashing it. Result: refused (`invalid internal node hash`): the parent's
    /// reference is a 32-byte hash, and no short node equals it.
    function test_A04_mpt_aShortInlineNodeInPlaceOfAHashedChildIsRefused() public {
        ReceiptBuilder.Block memory built = _blockAt3(_harmlessReceipt(), ReceiptBuilder.transaction(2, "tx"));
        MessageBridge.MessageProof memory proof = _proveBlock(built, 3, 0);
        bytes[] memory leafItems = new bytes[](2);
        leafItems[0] = TrieBuilder.encodeBytes(hex"20");
        leafItems[1] = TrieBuilder.encodeBytes(hex"02c0");
        bytes memory shortLeaf = TrieBuilder.encodeList(leafItems);
        assertLt(shortLeaf.length, 32, "the node is short enough to be inlined");
        proof.receiptProof[proof.receiptProof.length - 1] = shortLeaf;
        _expectRefusal(proof, bytes("MerkleTrie: invalid internal node hash"));
    }

    // ================================================================ steps 6 and 7: receipt and log parsing

    /// Attempt: one transaction of the attacker emits, from its own contract, a log whose data is the complete RLP of a
    /// forged remote-bridge log, and then sends an ordinary message through the real bridge so that the receipt holds a
    /// genuine bridge log too. The attacker tries every log index, hoping the walker lands inside the data. Result: the
    /// walker steps over whole items only. Index 0 is the attacker's log (`WrongEmitter`), index 1 is the attacker's own
    /// honest message (delivered, with the attacker as the sender, not the mediator), and index 2 is past the end
    /// (`LogIndexOutOfRange(2, 2)`). The forged message inside the data is never read as a log.
    function test_A05_log_aForgedLogInsideAnotherLogsDataIsNeverReached() public {
        (ReceiptBuilder.Block memory built, bytes32 ownId, bytes32 forgedId) = _carrierBlock();
        MessageBridge.MessageProof memory proof = _proveBlock(built, 3, 0);
        _expectRefusal(
            proof,
            abi.encodeWithSelector(BeaconProofVerifier.WrongEmitter.selector, MessageFixtures.REMOTE_BRIDGE, address(lookalike))
        );
        proof.logIndex = 2;
        _expectRefusal(proof, abi.encodeWithSelector(BeaconProofVerifier.LogIndexOutOfRange.selector, 2, 2));
        proof.logIndex = type(uint256).max;
        _expectRefusal(proof, abi.encodeWithSelector(BeaconProofVerifier.LogIndexOutOfRange.selector, type(uint256).max, 2));

        proof.logIndex = 1;
        vm.chainId(CHAIN_B);
        bridge.executeMessage(proof);
        assertTrue(bridge.messageCallStatus(ownId), "the attacker's own honest message is delivered");
        assertEq(recorder.callAt(recorder.callCount() - 1).messageSender, attacker, "with the attacker as its sender");
        assertFalse(bridge.messageCallStatus(forgedId), "the forged message is not");
    }

    /// @dev The block of A05: at position 3, a receipt whose log 0 is the attacker's carrier log (its data is a whole
    /// receipt holding a forged remote-bridge log) and whose log 1 is a genuine message the attacker sent.
    function _carrierBlock() internal returns (ReceiptBuilder.Block memory built, bytes32 ownId, bytes32 forgedId) {
        bytes memory forgedEncoded;
        (forgedId, forgedEncoded) = _forged(902);
        bytes32[] memory carrierTopics = new bytes32[](1);
        carrierTopics[0] = keccak256("Carrier(bytes)");
        ReceiptBuilder.LogEntry[] memory logs = new ReceiptBuilder.LogEntry[](2);
        logs[0] = ReceiptBuilder.LogEntry(
            address(lookalike),
            carrierTopics,
            _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, forgedId, forgedEncoded)))
        );

        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(attacker);
        ownId = sourceBridge.requireToPassMessage(MessageFixtures.TARGET_RECORDER, "attacker's own message", 0);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        logs[1] = ReceiptBuilder.fromRecorded(
            recorded[_logIndexOf(recorded, address(sourceBridge), sourceBridge.USER_REQUEST_TOPIC())]
        );
        built = _blockAt3(_successReceipt(logs), ReceiptBuilder.transaction(2, "carrier"));
    }

    /// Attempt: the attacker deploys a contract on the source chain that emits a log with the bridge's event signature,
    /// two topics, and a well-formed message that claims the remote mediator as its sender. The log is real and its
    /// receipt is real. Result: refused at the emitter check (`WrongEmitter(remoteBridge, lookalike)`).
    function test_A06_log_aLookalikeEventFromAnotherContractIsRefused() public {
        (bytes32 id, bytes memory encoded) = _forged(903);
        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(attacker);
        lookalike.emitRequest(id, encoded);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        assertEq(recorded[0].topics[0], sourceBridge.USER_REQUEST_TOPIC(), "the same topic as the bridge");

        bytes memory receipt = _successReceipt(_one(ReceiptBuilder.fromRecorded(recorded[0])));
        MessageBridge.MessageProof memory proof = _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "look")), 3, 0);
        _expectRefusal(
            proof,
            abi.encodeWithSelector(BeaconProofVerifier.WrongEmitter.selector, MessageFixtures.REMOTE_BRIDGE, address(lookalike))
        );
        assertFalse(bridge.messageCallStatus(id), "nothing was delivered");
    }

    /// Attempt: other events that the remote bridge itself really emits (`AffirmationCompleted` when it executes a
    /// message on its own chain, `DepositsOpened` when it opens) are offered as a message log. Result: refused at the
    /// topic check (`WrongEventTopic` with the event's own topic).
    function test_A07_log_otherEventsOfTheRemoteBridgeAreRefused() public {
        bytes32[] memory completed = new bytes32[](4);
        completed[0] = IAMB.AffirmationCompleted.selector;
        completed[1] = bytes32(uint256(uint160(REMOTE_MEDIATOR)));
        completed[2] = bytes32(uint256(uint160(MessageFixtures.TARGET_RECORDER)));
        completed[3] = _remoteId(904);
        bytes memory receipt = _successReceipt(
            _one(ReceiptBuilder.LogEntry(MessageFixtures.REMOTE_BRIDGE, completed, abi.encode(true)))
        );
        MessageBridge.MessageProof memory proof = _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "c")), 3, 0);
        _expectRefusal(
            proof, abi.encodeWithSelector(BeaconProofVerifier.WrongEventTopic.selector, IAMB.AffirmationCompleted.selector)
        );

        bytes32[] memory opened = new bytes32[](3);
        opened[0] = BeaconProofVerifier.DepositsOpened.selector;
        opened[1] = bytes32(uint256(5));
        opened[2] = keccak256("block");
        bytes memory openedReceipt = _successReceipt(
            _one(ReceiptBuilder.LogEntry(MessageFixtures.REMOTE_BRIDGE, opened, abi.encode(uint64(7))))
        );
        MessageBridge.MessageProof memory openedProof =
            _proveBlock(_blockAt3(openedReceipt, ReceiptBuilder.transaction(2, "o")), 3, 0);
        _expectRefusal(
            openedProof,
            abi.encodeWithSelector(BeaconProofVerifier.WrongEventTopic.selector, BeaconProofVerifier.DepositsOpened.selector)
        );
    }

    /// Attempt: a remote-bridge request log with a third topic, which a looser parser could skip. The bridge never
    /// emits it; the test checks that the parser would not accept it if it existed. Result: `MalformedLog`.
    function test_A08_log_aRequestWithAThirdTopicIsRefused() public {
        (bytes32 id, bytes memory encoded) = _forged(905);
        ReceiptBuilder.LogEntry memory entry = _requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded);
        bytes32[] memory three = new bytes32[](3);
        three[0] = entry.topics[0];
        three[1] = entry.topics[1];
        three[2] = keccak256("extra");
        entry.topics = three;
        MessageBridge.MessageProof memory proof =
            _proveBlock(_blockAt3(_successReceipt(_one(entry)), ReceiptBuilder.transaction(2, "t")), 3, 0);
        _expectRefusal(proof, abi.encodeWithSelector(BeaconProofVerifier.MalformedLog.selector));
    }

    // ================================================================ the ABI `bytes` value of the event data

    /// Attempt: the same message inside event data with a non-canonical layout: offset 64 with a junk word in front, and
    /// a length word so large that rounding it up overflows. Result: the first is `MalformedEventData`; the second
    /// reverts with the arithmetic overflow panic (refused either way, before any message is read).
    function test_A09_abi_nonCanonicalEventDataIsRefused() public {
        (bytes32 id, bytes memory encoded) = _forged(906);
        ReceiptBuilder.LogEntry memory entry = _requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded);

        bytes memory canonical = entry.data;
        bytes memory shifted = bytes.concat(bytes32(uint256(64)), keccak256("junk"));
        for (uint256 i = 32; i < canonical.length; i++) {
            shifted = bytes.concat(shifted, canonical[i]);
        }
        entry.data = shifted;
        MessageBridge.MessageProof memory proof =
            _proveBlock(_blockAt3(_successReceipt(_one(entry)), ReceiptBuilder.transaction(2, "s")), 3, 0);
        _expectRefusal(proof, abi.encodeWithSelector(MessageBridge.MalformedEventData.selector));

        entry.data = bytes.concat(bytes32(uint256(32)), bytes32(type(uint256).max), bytes32(0));
        MessageBridge.MessageProof memory overflow =
            _proveBlock(_blockAt3(_successReceipt(_one(entry)), ReceiptBuilder.transaction(2, "v")), 3, 0);
        _expectRefusal(overflow, stdError.arithmeticError);
    }

    // ================================================================ replay

    /// Attempt: deliver a genuine message, then deliver the same log again through a completely different proof: a new
    /// anchor, a legacy receipt instead of a typed one, another transaction index and another block size. Result: the
    /// second is refused with `AlreadyDelivered`: replay protection is keyed by the message identifier, not by the proof.
    function test_A10_replay_theSameMessageThroughADifferentProofIsRefused() public {
        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(MessageFixtures.SENDER);
        bytes32 id = sourceBridge.requireToPassMessage(MessageFixtures.TARGET_RECORDER, "pay once", 0);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        uint256 logIndex = _logIndexOf(recorded, address(sourceBridge), sourceBridge.USER_REQUEST_TOPIC());

        SourceTransaction memory first = _sourceTransactionOf(recorded);
        (MessageBridge.MessageProof memory firstProof,) =
            _proveMessage(bridge, lightClientForB, GENESIS_ROOT_A, first, logIndex);
        vm.chainId(CHAIN_B);
        bridge.executeMessage(firstProof);
        assertTrue(bridge.messageCallStatus(id), "delivered once");

        SourceTransaction memory second = _sourceTransactionOf(recorded);
        second.receiptType = 0;
        second.transactionType = 0;
        second.index = 130;
        second.blockSize = 131;
        (MessageBridge.MessageProof memory secondProof,) =
            _proveMessage(bridge, lightClientForB, GENESIS_ROOT_A, second, logIndex);
        assertTrue(secondProof.anchorHeader.slot != firstProof.anchorHeader.slot, "another anchor");
        _expectRefusal(secondProof, abi.encodeWithSelector(MessageBridge.AlreadyDelivered.selector, id));
    }

    /// Attempt: a second request log with the SAME identifier as a delivered message but another target and call data.
    /// The remote bridge never writes two messages with one identifier (its nonce only grows); the test checks that if
    /// such a log existed it could not run a second, different call. Result: `AlreadyDelivered`.
    function test_A11_replay_theSameIdentifierWithAnotherBodyIsRefused() public {
        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(MessageFixtures.SENDER);
        bytes32 id = sourceBridge.requireToPassMessage(MessageFixtures.TARGET_RECORDER, "the real body", 0);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        uint256 logIndex = _logIndexOf(recorded, address(sourceBridge), sourceBridge.USER_REQUEST_TOPIC());
        (MessageBridge.MessageProof memory realProof,) =
            _proveMessage(bridge, lightClientForB, GENESIS_ROOT_A, _sourceTransactionOf(recorded), logIndex);
        vm.chainId(CHAIN_B);
        bridge.executeMessage(realProof);

        bytes memory otherBody = _encodeMessage(id, MessageFixtures.SENDER, SOME_TARGET, CHAIN_A, CHAIN_B, "another body");
        bytes memory receipt = _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, id, otherBody)));
        MessageBridge.MessageProof memory proof = _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "b")), 3, 0);
        _expectRefusal(proof, abi.encodeWithSelector(MessageBridge.AlreadyDelivered.selector, id));
    }

    // ================================================================ direction and chain

    /// Attempt: take a message that the destination bridge ITSELF sent (from chain B towards chain A) and deliver it
    /// back to the same bridge. Result: refused at the emitter (`WrongEmitter(remoteBridge, destinationBridge)`).
    function test_A12_direction_aMessageOfTheBridgesOwnChainIsRefused() public {
        vm.chainId(CHAIN_B);
        vm.recordLogs();
        vm.prank(attacker);
        bridge.requireToPassMessage(MessageFixtures.TARGET_RECORDER, "outgoing from B", 0);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        uint256 at = _logIndexOf(recorded, address(bridge), bridge.USER_REQUEST_TOPIC());
        bytes memory receipt = _successReceipt(_one(ReceiptBuilder.fromRecorded(recorded[at])));
        MessageBridge.MessageProof memory proof = _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "own")), 3, 0);
        _expectRefusal(
            proof,
            abi.encodeWithSelector(BeaconProofVerifier.WrongEmitter.selector, MessageFixtures.REMOTE_BRIDGE, address(bridge))
        );
    }

    /// Attempt: the same, for a bridge deployed at the SAME address on both chains (so `remoteBridge == address(this)`,
    /// which a deterministic deployment produces and the constructor allows). Its own outgoing message passes the emitter
    /// check. Result: refused at the chain check (`WrongSourceChain(1, 369)`): the message names chain B as its source.
    function test_A13_direction_aMirrorAddressBridgeRefusesItsOwnMessage() public {
        address mirrorAddress = 0x9999999999999999999999999999999999999999;
        vm.chainId(CHAIN_B);
        deployCodeTo(
            "MessageBridge.sol:MessageBridge",
            abi.encode(
                address(lightClientForB), CHAIN_A, mirrorAddress,
                MessageBridge.BridgeTerms(0, address(lightClientForA)), DEFAULT_CAPELLA_ERA, address(gateB)
            ),
            mirrorAddress
        );
        MessageBridge mirror = MessageBridge(mirrorAddress);
        _openDepositsWithoutProof(mirror);
        assertEq(mirror.remoteBridge(), address(mirror), "the remote bridge is the bridge itself");

        vm.recordLogs();
        vm.prank(attacker);
        mirror.requireToPassMessage(MessageFixtures.TARGET_RECORDER, "outgoing from the mirror", 0);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        uint256 at = _logIndexOf(recorded, address(mirror), mirror.USER_REQUEST_TOPIC());
        bytes memory receipt = _successReceipt(_one(ReceiptBuilder.fromRecorded(recorded[at])));
        MessageBridge.MessageProof memory proof =
            _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "mirror")), 3, 0, _targets(mirror));
        vm.chainId(CHAIN_B);
        vm.expectRevert(abi.encodeWithSelector(MessageBridge.WrongSourceChain.selector, CHAIN_A, uint256(CHAIN_B)));
        mirror.executeMessage(proof);
    }

    // ================================================================ step 2: ancestry (SSZ)

    /// @dev The world of A14: the forged proof, and the evidence for position 73 and for the honest position 69.
    struct VotesWorld {
        MessageBridge.MessageProof proof;
        BeaconProofVerifier.BlockRootsEvidence votesEvidence;
        BeaconProofVerifier.BlockRootsEvidence honestEvidence;
    }

    uint256 internal constant VOTES_GINDEX = 73;

    /// @dev A source header that nobody proposed: its body holds the hash of a forged execution header at 812.
    function _forgedSourceHeader(uint64 depositSlot, bytes memory forgedHeader)
        internal
        pure
        returns (BeaconBlockHeader memory header, bytes32[] memory hashBranch)
    {
        hashBranch = _siblings(9, "forged body", depositSlot);
        header = BeaconBlockHeader({
            slot: depositSlot,
            proposerIndex: 7,
            parentRoot: keccak256("forged parent"),
            stateRoot: _plainState().root,
            bodyRoot: _rootFromBranch(keccak256(forgedHeader), hashBranch, 812)
        });
    }

    /// @dev An anchor state that holds the honest filler roots at 69 and, in the proposer-written subtree at 73, the
    /// forged source root and copies of the filler roots.
    function _votesAnchorState(SceneParams memory params, bytes32 forgedRoot)
        internal
        pure
        returns (ForkProofs.ForkedState memory)
    {
        uint256[] memory gindices = new uint256[](5);
        bytes32[] memory leaves = new bytes32[](5);
        gindices[0] = VOTES_GINDEX * 8192 + (params.depositSlot % 8192);
        leaves[0] = forgedRoot;
        gindices[1] = 69 * 8192 + (_fillerSlotA(params) % 8192);
        leaves[1] = _fillerRoot(_fillerSlotA(params));
        gindices[2] = 69 * 8192 + (_fillerSlotB(params) % 8192);
        leaves[2] = _fillerRoot(_fillerSlotB(params));
        gindices[3] = VOTES_GINDEX * 8192 + (_fillerSlotA(params) % 8192);
        leaves[3] = _fillerRoot(_fillerSlotA(params));
        gindices[4] = VOTES_GINDEX * 8192 + (_fillerSlotB(params) % 8192);
        leaves[4] = _fillerRoot(_fillerSlotB(params));
        return ForkProofs.stateWith(6, GENESIS_ROOT_A, ForkProofs.PLAIN_VERSION, gindices, leaves);
    }

    /// @dev Stores the world of A14 and adds the honest 812 rows around the source slot to `bridge`.
    function _votesWorld(bytes memory forgedHeader, ReceiptBuilder.Block memory forged)
        internal
        returns (VotesWorld memory world)
    {
        SceneParams memory params = _defaultParams();
        (BeaconBlockHeader memory forgedSource, bytes32[] memory hashBranch) =
            _forgedSourceHeader(params.depositSlot, forgedHeader);
        ForkProofs.ForkedState memory anchorState = _votesAnchorState(params, SSZ.hashTreeRootMemory(forgedSource));
        BeaconBlockHeader memory anchor = BeaconBlockHeader({
            slot: params.anchorSlot,
            proposerIndex: 9,
            parentRoot: keccak256("anchor parent"),
            stateRoot: anchorState.root,
            bodyRoot: keccak256("anchor body")
        });
        world.votesEvidence = BeaconProofVerifier.BlockRootsEvidence(
            anchor, _fillerSlotA(params), _fillerSlotB(params), anchorState.extraBranches[3], anchorState.extraBranches[4]
        );
        world.honestEvidence = BeaconProofVerifier.BlockRootsEvidence(
            anchor, _fillerSlotA(params), _fillerSlotB(params), anchorState.extraBranches[1], anchorState.extraBranches[2]
        );

        (BeaconBlockHeader memory before, bytes32[] memory beforeBranch) = _bodyEvidenceHeader(params.depositSlot - 40, 812);
        (BeaconBlockHeader memory later, bytes32[] memory laterBranch) = _bodyEvidenceHeader(params.depositSlot + 40, 812);
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, before.slot, SSZ.hashTreeRootMemory(before));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, later.slot, SSZ.hashTreeRootMemory(later));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, _fillerSlotA(params), _fillerRoot(_fillerSlotA(params)));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, _fillerSlotB(params), _fillerRoot(_fillerSlotB(params)));
        _storeIfAhead(lightClientForB, GENESIS_ROOT_A, params.anchorSlot, SSZ.hashTreeRootMemory(anchor));
        bridge.addBlockHashLayout(812, _hashEvidence(before, beforeBranch));
        bridge.addBlockHashLayout(812, _hashEvidence(later, laterBranch));

        world.proof.anchorHeader = anchor;
        world.proof.sourceHeader = forgedSource;
        world.proof.ancestryBranch = anchorState.extraBranches[0];
        world.proof.blockHashBranch = hashBranch;
        world.proof.sourceFork = _plainState().fork;
        world.proof.executionHeaderRlp = forgedHeader;
        world.proof.receiptProof = ReceiptBuilder.receiptProofOf(forged, 3);
        world.proof.receiptIndex = 3;
        world.proof.transactionProof = ReceiptBuilder.transactionProofOf(forged, 3);
        world.proof.transactionIndex = 3;
    }

    /// Attempt: a block proposer of chain A writes the root of a FORGED source header (whose body holds the hash of a
    /// forged execution block with a forged bridge log) into a proposer-written list of the anchor state that has the
    /// same tree shape as `block_roots` (`eth1_data_votes`, field 9, position 73 in a depth-6 state). (a) Registering 73
    /// as the `block_roots` position is refused (`LayoutPositionInvalid(73)`). (b) With the honest row 69 validated, the
    /// branch from the forged header to position 73 is refused (`AncestryBranchInvalid`): the leaf index comes from the
    /// validated row, never from the proof.
    function test_A14_ssz_aProposerWrittenListCannotCarryAForgedSourceHeader() public {
        (bytes memory forgedReceipt,) = _forgedBridgeReceipt(907);
        ReceiptBuilder.Block memory forged = _blockAt3(forgedReceipt, ReceiptBuilder.transaction(2, "forged"));
        VotesWorld memory world =
            _votesWorld(_executionHeaderRlp(forged.receiptsRoot, forged.transactionsRoot, 17), forged);

        // (a) The votes position cannot be registered, although the stored roots really are there.
        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, VOTES_GINDEX));
        bridge.addBlockRootsLayout(VOTES_GINDEX, world.votesEvidence);

        // (b) The honest row is validated, and the forged branch does not fit it.
        bridge.addBlockRootsLayout(69, world.honestEvidence);
        _expectRefusal(world.proof, abi.encodeWithSelector(BeaconProofVerifier.AncestryBranchInvalid.selector));
    }

    // ================================================================ step 3: block hash position (SSZ)

    /// Attempt: the proposer of the source block writes the hash of a FORGED execution header into `graffiti` (body
    /// position 18), and the proposers of the stored blocks around it copy their own stored block hash into `graffiti`
    /// and into `eth1_data.block_hash` (position 70), so that stored evidence "proves" those positions. (a) Registering
    /// 18 or 70 as the block hash position is refused (`LayoutPositionInvalid`). (b) With the honest row 812 validated,
    /// the graffiti branch (4 entries) is refused (`BranchLengthMismatch(9, 4)`), and a 9-entry branch that claims the
    /// forged hash sits at 812 is refused (`BlockHashBranchInvalid`), because the source block really holds its honest
    /// payload hash there.
    function test_A15_ssz_graffitiAndTheEth1VoteCannotCarryAForgedBlockHash() public {
        (bytes memory forgedReceipt,) = _forgedBridgeReceipt(908);
        ReceiptBuilder.Block memory forged = _blockAt3(forgedReceipt, ReceiptBuilder.transaction(2, "forged"));
        bytes memory forgedHeader = _executionHeaderRlp(forged.receiptsRoot, forged.transactionsRoot, 17);
        GraffitiWorld memory world = _graffitiWorld(forgedHeader, forged, 3, 0);

        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, GRAFFITI_GINDEX));
        bridge.addBlockHashLayout(GRAFFITI_GINDEX, world.graffitiBefore);
        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, ETH1_BLOCK_HASH_GINDEX));
        bridge.addBlockHashLayout(ETH1_BLOCK_HASH_GINDEX, world.eth1Before);

        bridge.addBlockRootsLayout(69, world.rootsEvidence);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadBefore);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadAfter);

        _expectRefusal(world.proof, abi.encodeWithSelector(SSZ.BranchLengthMismatch.selector, 9, 4));
        MessageBridge.MessageProof memory atPayload = _clone(world.proof);
        atPayload.blockHashBranch = world.payloadBranch;
        _expectRefusal(atPayload, abi.encodeWithSelector(BeaconProofVerifier.BlockHashBranchInvalid.selector));
    }

    /// Attempt: lie about the fork of the source state so that another block hash rule applies: (a) the fork proof of a
    /// progressive (Gloas) state, which would switch to the bid rule at position 2856; (b) the honest fork proof of
    /// another state of the same chain (a valid depth-7 state, but another state root). Result: both refused
    /// (`ForkShapeProofInvalid(1)`: no version branch of an allowed shape leads to the source state root).
    function test_A16_ssz_aForkProofOfAnotherStateIsRefused() public {
        ReceiptBuilder.Block memory built = _blockAt3(_harmlessReceipt(), ReceiptBuilder.transaction(2, "fork"));
        MessageBridge.MessageProof memory proof = _proveBlock(built, 3, 0);

        MessageBridge.MessageProof memory progressive = _clone(proof);
        progressive.sourceFork = ForkProofs.state(ForkProofs.PROGRESSIVE, GENESIS_ROOT_A).fork;
        _expectRefusal(progressive, abi.encodeWithSelector(BeaconProofVerifier.ForkShapeProofInvalid.selector, uint8(1)));

        MessageBridge.MessageProof memory anchorFork = _clone(proof);
        anchorFork.sourceFork = ForkProofs.state(7, GENESIS_ROOT_A).fork;
        _expectRefusal(anchorFork, abi.encodeWithSelector(BeaconProofVerifier.ForkShapeProofInvalid.selector, uint8(1)));
    }
}
