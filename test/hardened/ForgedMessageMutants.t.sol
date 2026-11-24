// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {BeaconProofVerifier} from "../../src/hardened/BeaconProofVerifier.sol";
import {MessageBridge} from "../../src/hardened/MessageBridge.sol";
import {SSZ} from "../../src/hardened/SSZ.sol";
import {TokenMediator} from "../../src/hardened/mediator/TokenMediator.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MessageFixtures} from "./utils/MessageFixtures.sol";
import {ReceiptBuilder} from "./utils/ReceiptBuilder.sol";
import {TrieBuilder} from "./utils/TrieBuilder.sol";
import {MediatorBuild} from "./utils/MediatorBuild.sol";
import {MutantMessageBridge} from "./utils/MutantMessageBridge.sol";
import {ForgedMessageBase, LookalikeEmitter} from "./ForgedMessage.t.sol";

/// @notice Part B of the forged-message review: what a forged message looks like, and which single check stops it.
///
/// Each test takes one check of the delivery path and builds a concrete forged proof that only that check stands
/// against. The forged message asks a `TokenMediator` on chain B to release every token it holds to the attacker, as if
/// the mediator on chain A had sent it. The test then shows two things:
///   1. the real `MessageBridge` refuses the forged proof, with the error of that check;
///   2. a TEST-ONLY copy of the delivery path with that one check removed (`MutantMessageBridge`, in
///      `test/hardened/utils/MutantMessageBridge.sol`) accepts the same proof, and the mediator pays the attacker.
///
/// The anchor in every test is a header the light client really stored, and the source block is really in its
/// ancestry: the forgery needs no help from the sync committee or the SP1 proof. The mutants exist only in this test
/// folder. `src/` is not changed.
contract ForgedMessageMutantsTest is ForgedMessageBase {
    uint256 internal constant LOCKED = 1_000 ether;

    MockERC20 internal token;
    LookalikeEmitter internal lookalike;

    function setUp() public override {
        super.setUp();
        token = new MockERC20("Native on B", "NOB");
        vm.chainId(CHAIN_A);
        lookalike = new LookalikeEmitter();
    }

    // ---------------------------------------------------------------- helpers

    /// @dev A mutant on chain B with the same terms as the real destination bridge, and a token mediator that trusts it
    /// and holds `LOCKED` tokens that alice locked on chain B (as if on their way to chain A).
    function _mutantWithMediator(MutantMessageBridge.Mutation mutation)
        internal
        returns (MutantMessageBridge mutant, TokenMediator mediator)
    {
        vm.chainId(CHAIN_B);
        mutant = new MutantMessageBridge(
            address(lightClientForB),
            CHAIN_A,
            MessageFixtures.REMOTE_BRIDGE,
            DEFAULT_CAPELLA_ERA,
            address(lightClientForA),
            mutation
        );
        mediator = MediatorBuild.deploy(
            TokenMediator.MediatorTerms({
                bridge: address(mutant),
                remoteMediator: REMOTE_MEDIATOR,
                flowLimiter: address(0),
                tokenFactory: address(0)
            }),
            "Ethereum"
        );
        token.mint(alice, LOCKED);
        vm.startPrank(alice);
        token.approve(address(mediator), LOCKED);
        mediator.relayTokens(address(token), alice, LOCKED);
        vm.stopPrank();
        assertEq(mediator.mediatorBalance(address(token)), LOCKED, "the mediator holds the locked tokens");
    }

    /// @dev The forged message: "mediator on chain A says: release all `LOCKED` tokens to the attacker".
    function _forgedRelease(uint64 nonce, TokenMediator mediator) internal view returns (bytes32 id, bytes memory encoded) {
        id = _remoteId(nonce);
        encoded = _forgedMessage(
            id, address(mediator), abi.encodeCall(TokenMediator.handleNativeTokens, (address(token), attacker, LOCKED))
        );
    }

    function _harmlessReceipt() internal pure returns (bytes memory) {
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = keccak256("Harmless()");
        return _successReceipt(_one(ReceiptBuilder.LogEntry(address(0xA11CE), topics, "")));
    }

    function _assertDrained(TokenMediator mediator) internal view {
        assertEq(token.balanceOf(attacker), LOCKED, "the attacker received every locked token");
        assertEq(token.balanceOf(address(mediator)), 0, "the mediator is empty");
        assertEq(mediator.mediatorBalance(address(token)), 0, "the record says nothing is left");
    }

    // ---------------------------------------------------------------- harness check

    /// Claim: the mutant harness with no mutation behaves like the real bridge. Shows: it delivers an honest release
    /// that the remote mediator really sent through the remote bridge (bob is paid), and it refuses the forged inputs
    /// of B1 and B2 with the same errors as the real bridge, and the graffiti position of B3 with `LayoutPositionInvalid`.
    /// Matters: so the acceptances below come from the one removed check, not from a difference in the harness.
    function test_B0_harness_unmutatedCopyDeliversHonestMessagesAndRefusesForgeries() public {
        (MutantMessageBridge mutant, TokenMediator mediator) = _mutantWithMediator(MutantMessageBridge.Mutation.None);

        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(REMOTE_MEDIATOR);
        sourceBridge.requireToPassMessage(
            address(mediator), abi.encodeCall(TokenMediator.handleNativeTokens, (address(token), bob, 10 ether)), 0
        );
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        bytes memory honestReceipt = _successReceipt(
            _one(ReceiptBuilder.fromRecorded(recorded[_logIndexOf(recorded, address(sourceBridge), sourceBridge.USER_REQUEST_TOPIC())]))
        );
        MessageBridge.MessageProof memory honest =
            _proveBlock(_blockAt3(honestReceipt, ReceiptBuilder.transaction(2, "honest")), 3, 0, _targets(mutant));
        vm.chainId(CHAIN_B);
        mutant.executeMessage(honest);
        assertEq(token.balanceOf(bob), 10 ether, "the honest release is paid");

        (bytes32 id, bytes memory encoded) = _forgedRelease(70, mediator);
        bytes memory lookalikeReceipt = _successReceipt(_one(_requestLog(address(lookalike), id, encoded)));
        MessageBridge.MessageProof memory b1 =
            _proveBlock(_blockAt3(lookalikeReceipt, ReceiptBuilder.transaction(2, "b0 b1")), 3, 0, _targets(mutant));
        vm.expectRevert(
            abi.encodeWithSelector(BeaconProofVerifier.WrongEmitter.selector, MessageFixtures.REMOTE_BRIDGE, address(lookalike))
        );
        mutant.executeMessage(b1);

        (id, encoded) = _forgedRelease(71, mediator);
        MessageBridge.MessageProof memory b2 = _splicedReceiptProof(_targets(mutant), id, encoded);
        vm.expectRevert(bytes("MerkleTrie: invalid large internal hash"));
        mutant.executeMessage(b2);

        // The inherited, real layout rule refuses the graffiti position before it reads any evidence.
        BeaconProofVerifier.BlockHashEvidence memory anyEvidence;
        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, GRAFFITI_GINDEX));
        mutant.addBlockHashLayout(GRAFFITI_GINDEX, anyEvidence);
        vm.expectRevert(bytes("MutantMessageBridge: not this mutant"));
        mutant.addBlockHashLayoutWithoutPositionRule(GRAFFITI_GINDEX, anyEvidence);

        assertEq(token.balanceOf(attacker), 0, "nothing reached the attacker");
    }

    // ---------------------------------------------------------------- B1: the log emitter check

    /// Removed check: the emitter of the log must be the remote bridge (`ReceiptProofLib.requireEmitter`).
    ///
    /// Forgery: the attacker deploys `LookalikeEmitter` on chain A and calls it once. It emits a log with the bridge's
    /// event signature, topic 1 = an identifier in the remote bridge's format, and data = a well-formed message whose
    /// sender field says "the mediator on chain A" and whose call is `handleNativeTokens(token, attacker, 1000 ether)`.
    /// The transaction, its receipt and its block are all real; nothing about the proof is fake.
    ///
    /// Real bridge: `WrongEmitter(remoteBridge, lookalike)`. Mutant: accepts, and the mediator pays the attacker every
    /// locked token, because the bridge tells it the message came from the remote mediator on chain A.
    function test_B1_withoutTheEmitterCheck_aLookalikeLogDrainsTheMediator() public {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoEmitterCheck);
        (bytes32 id, bytes memory encoded) = _forgedRelease(77, mediator);

        vm.chainId(CHAIN_A);
        vm.recordLogs();
        vm.prank(attacker);
        lookalike.emitRequest(id, encoded);
        Vm.Log[] memory recorded = vm.getRecordedLogs();
        bytes memory receipt = _successReceipt(_one(ReceiptBuilder.fromRecorded(recorded[0])));
        MessageBridge.MessageProof memory proof =
            _proveBlock(_blockAt3(receipt, ReceiptBuilder.transaction(2, "lookalike call")), 3, 0, _targets(bridge, mutant));

        _expectRefusal(
            proof,
            abi.encodeWithSelector(BeaconProofVerifier.WrongEmitter.selector, MessageFixtures.REMOTE_BRIDGE, address(lookalike))
        );
        assertFalse(bridge.messageCallStatus(id), "the real bridge delivered nothing");

        vm.chainId(CHAIN_B);
        mutant.executeMessage(proof);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertDrained(mediator);
    }

    // ---------------------------------------------------------------- B2: the trie node hash link

    /// @dev An honest block (a harmless transaction at position 3) and a proof of position 3 whose receipt proof keeps
    /// the honest root node and replaces everything below it with one leaf that the attacker wrote: path "3" (the rest
    /// of key 0x03 after the root's nibble 0) and a receipt holding the forged message as a log of the remote bridge.
    function _splicedReceiptProof(BeaconProofVerifier[] memory targets, bytes32 id, bytes memory encoded)
        internal
        returns (MessageBridge.MessageProof memory proof)
    {
        ReceiptBuilder.Block memory honest = _blockAt3(_harmlessReceipt(), ReceiptBuilder.transaction(2, "harmless"));
        proof = _proveBlock(honest, 3, 0, targets);
        bytes memory forgedReceipt = _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded)));
        bytes[] memory leafItems = new bytes[](2);
        leafItems[0] = TrieBuilder.encodeBytes(hex"33");
        leafItems[1] = TrieBuilder.encodeBytes(forgedReceipt);
        bytes[] memory spliced = new bytes[](2);
        spliced[0] = proof.receiptProof[0];
        spliced[1] = TrieBuilder.encodeList(leafItems);
        proof.receiptProof = spliced;
    }

    /// Removed check: every trie node after the first must hash to the reference its parent holds (`MerkleTrie.get`,
    /// "invalid large internal hash").
    ///
    /// Forgery: the block is honest and holds no message at all. The attacker keeps the honest root node of its receipts
    /// trie (which does hash to the receipts root in the proven header) and puts one invented leaf under it, holding a
    /// receipt that holds the forged release as a log of the REAL remote bridge address.
    ///
    /// Real bridge: `MerkleTrie: invalid large internal hash`. Mutant: accepts, and the mediator pays the attacker.
    function test_B2_withoutTheTrieHashLink_anInventedReceiptDrainsTheMediator() public {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoInnerTrieHashCheck);
        (bytes32 id, bytes memory encoded) = _forgedRelease(78, mediator);

        MessageBridge.MessageProof memory proof = _splicedReceiptProof(_targets(bridge, mutant), id, encoded);

        _expectRefusal(proof, bytes("MerkleTrie: invalid large internal hash"));
        assertFalse(bridge.messageCallStatus(id), "the real bridge delivered nothing");

        vm.chainId(CHAIN_B);
        mutant.executeMessage(proof);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertDrained(mediator);
    }

    // ---------------------------------------------------------------- B3: the block hash position rule

    /// Removed check: a block hash layout must be the position of `execution_payload.block_hash` itself
    /// (`BeaconLayoutLib._isBlockHashPosition`, the fix of HB-04).
    ///
    /// Forgery: the attacker proposes three blocks of chain A. In the two blocks the light client stores (40 slots before
    /// and after), it copies its own execution block hash into `graffiti`, so stored evidence "proves" that graffiti
    /// (position 18) holds the block hash, and it registers position 18 for that slot range. In the block between, it
    /// writes into `graffiti` the hash of an execution header that it made up, whose receipts root commits to a receipt
    /// holding the forged release as a log of the REAL remote bridge. That middle block is honest in every other way:
    /// its real payload hash sits at 812 and it is in the `block_roots` of a stored anchor.
    ///
    /// Real bridge: registering 18 is refused (`LayoutPositionInvalid(18)`), and with the honest rows the forged proof is
    /// refused (`BranchLengthMismatch(9, 4)`). Mutant: registers 18, accepts the proof, and the mediator pays the
    /// attacker.
    function test_B3_withoutTheBlockHashPositionRule_graffitiDrainsTheMediator() public {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoBlockHashPositionRule);
        (bytes32 id, bytes memory encoded) = _forgedRelease(79, mediator);
        ReceiptBuilder.Block memory forged = _blockAt3(
            _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded))),
            ReceiptBuilder.transaction(2, "made-up transaction")
        );
        bytes memory forgedHeader = _executionHeaderRlp(forged.receiptsRoot, forged.transactionsRoot, 17);
        GraffitiWorld memory world = _graffitiWorld(forgedHeader, forged, 3, 0);

        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, GRAFFITI_GINDEX));
        bridge.addBlockHashLayout(GRAFFITI_GINDEX, world.graffitiBefore);
        bridge.addBlockRootsLayout(69, world.rootsEvidence);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadBefore);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadAfter);
        _expectRefusal(world.proof, abi.encodeWithSelector(SSZ.BranchLengthMismatch.selector, 9, 4));
        assertFalse(bridge.messageCallStatus(id), "the real bridge delivered nothing");

        mutant.addBlockRootsLayout(69, world.rootsEvidence);
        mutant.addBlockHashLayoutWithoutPositionRule(GRAFFITI_GINDEX, world.graffitiBefore);
        mutant.addBlockHashLayoutWithoutPositionRule(GRAFFITI_GINDEX, world.graffitiAfter);
        BeaconProofVerifier.SlotRange[] memory rows = mutant.bodyLayouts();
        assertEq(rows.length, 1, "one body row");
        assertEq(rows[0].gindex, GRAFFITI_GINDEX, "the row points at graffiti");

        vm.chainId(CHAIN_B);
        mutant.executeMessage(world.proof);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertDrained(mediator);
    }
}
