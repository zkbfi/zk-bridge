// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {BeaconProofVerifier} from "../../src/hardened/BeaconProofVerifier.sol";
import {MessageBridge} from "../../src/hardened/MessageBridge.sol";
import {SSZ} from "../../src/hardened/SSZ.sol";
import {TokenMediator} from "../../src/hardened/mediator/TokenMediator.sol";
import {MATURITY_WINDOWS} from "../../src/hardened/mediator/MediatorPayloads.sol";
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
///      `test/hardened/utils/MutantMessageBridge.sol`) accepts the same proof, and the mediator releases to the attacker, within the forgery bound.
///
/// With the forgery bound (docs/decisions/2026-11-25-forgery-bound-design.md) the mutant no longer drains the
/// mediator: the forged release waits behind an honest queued release, takes nothing in the first window (at most the
/// allowance), and from then on at most the allowance of each window; the rest stays queued. Test B1b shows the take of
/// a forgery that finds no queue: exactly one allowance in the first window.
///
/// The anchor in every test is a header the light client really stored, and the source block is really in its
/// ancestry: the forgery needs no help from the sync committee or the SP1 proof. The mutants exist only in this test
/// folder. `src/` is not changed.
contract ForgedMessageMutantsTest is ForgedMessageBase {
    uint256 internal constant LOCKED = 1_000 ether;
    /// @dev The forgery bound of the mediator: 10% per day, the proposed starting values of the design.
    uint256 internal constant BOUND_SHARE_BPS = 1_000;
    uint256 internal constant BOUND_WINDOW = 1 days;
    /// @dev What alice locks on top of `LOCKED` so that an honest release can queue before the forgery arrives.
    uint256 internal constant EXTRA = 200 ether;
    /// @dev The honest release that queues before the forgery: 150, of which the first window pays 120.
    uint256 internal constant HONEST = 150 ether;
    /// @dev Ages of the token (in windows since its first relay) at which the forgery arrives, one per phase of the
    /// schedule of 2026-12-07: before day 30 uncapped (the forgery lands at day 8, once the deposit matures), day 40 in the
    /// 25% phase, day 210 at the 20% step, day 511 at the 10% floor. The floor is the default of the tests.
    uint256 internal constant UNCAPPED_AGE_WINDOWS = 0;
    uint256 internal constant QUARTER_AGE_WINDOWS = 40;
    uint256 internal constant TWENTY_PERCENT_AGE_WINDOWS = 210;
    uint256 internal constant FLOOR_AGE_WINDOWS = 511;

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
    /// and holds `LOCKED` tokens that alice locked on chain B (as if on their way to chain A). The token is `ageWindows`
    /// old at the end of the set-up (its first relay is the lock), so the share in force is the one of that age.
    function _mutantWithMediator(MutantMessageBridge.Mutation mutation, uint256 ageWindows)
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
                tokenFactory: address(0),
                boundShareBps: BOUND_SHARE_BPS,
                boundWindowSeconds: BOUND_WINDOW
            }),
            "Ethereum"
        );
        token.mint(alice, LOCKED);
        vm.startPrank(alice);
        token.approve(address(mediator), LOCKED);
        mediator.relayTokens(address(token), alice, LOCKED);
        vm.stopPrank();
        assertEq(mediator.mediatorBalance(address(token)), LOCKED, "the mediator holds the locked tokens");
        vm.warp(block.timestamp + ageWindows * BOUND_WINDOW);
        _matureDeposits();
    }

    /// @dev Moves to the start of the 8th window from now, so every deposit so far is 7 full windows old and counts
    /// toward the base of the bound (a deposit younger than that does not).
    function _matureDeposits() internal {
        vm.warp((block.timestamp / BOUND_WINDOW + MATURITY_WINDOWS + 1) * BOUND_WINDOW);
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

    /// @dev An honest release that queues before the forgery: alice locks `EXTRA` more (the record is 1,200), and an
    /// honest message of the remote mediator releases `HONEST` to bob. The window allows 120 (10% of 1,200), so bob is
    /// paid 120 and 30 waits at the head of the queue. The bridge context is mocked: the honest delivery path is the
    /// subject of B0, not of this helper.
    function _queueHonestRelease(MutantMessageBridge mutant, TokenMediator mediator) internal {
        token.mint(alice, EXTRA);
        vm.startPrank(alice);
        token.approve(address(mediator), EXTRA);
        mediator.relayTokens(address(token), alice, EXTRA);
        vm.stopPrank();
        _matureDeposits();
        vm.chainId(CHAIN_B);
        vm.mockCall(address(mutant), abi.encodeWithSignature("messageSender()"), abi.encode(REMOTE_MEDIATOR));
        vm.mockCall(
            address(mutant),
            abi.encodeWithSignature("messageSourceChainId()"),
            abi.encode(bytes32(mediator.remoteChainId()))
        );
        vm.mockCall(address(mutant), abi.encodeWithSignature("messageId()"), abi.encode(keccak256("honest release")));
        vm.prank(address(mutant));
        mediator.handleNativeTokens(address(token), bob, HONEST);
        vm.clearMockedCalls();
        assertEq(token.balanceOf(bob), 120 ether, "the honest release is paid the allowance");
        assertEq(mediator.queueLength(address(token)), 1, "and its rest waits");
    }

    /// @dev What a delivered forgery took, with the bound. In the first window: nothing, because it waits behind bob,
    /// which is at most the allowance (120). In the next window (allowance 108, 10% of 1,080): bob's 30 first, then 78
    /// to the attacker, and the rest of the forgery (922) still waits. The record covers the queue.
    function _assertBounded(TokenMediator mediator) internal {
        uint256 firstWindowAllowance = 120 ether;
        assertLe(token.balanceOf(attacker), firstWindowAllowance, "the first window gives at most the allowance");
        assertEq(token.balanceOf(attacker), 0, "the forgery waits behind the honest release");
        assertEq(mediator.queueLength(address(token)), 2, "bob first, then the forgery");
        (address head,,,,,) = mediator.queuedReleaseAt(address(token), 0);
        (address second,, uint256 forgedValue,,,) = mediator.queuedReleaseAt(address(token), 1);
        assertEq(head, bob, "the honest entry is at the head");
        assertEq(second, attacker);
        assertEq(forgedValue, LOCKED);

        vm.warp((block.timestamp / BOUND_WINDOW + 1) * BOUND_WINDOW);
        uint256 allowance = mediator.allowanceRemaining(address(token));
        assertEq(allowance, 108 ether, "10% of the record of 1,080");
        mediator.releaseQueued(address(token), 10);
        assertEq(token.balanceOf(bob), HONEST, "the honest release is paid in full first");
        assertEq(token.balanceOf(attacker), allowance - 30 ether, "the forgery gets what is left of one allowance");
        assertEq(mediator.queuedTotal(address(token)), LOCKED - 78 ether, "the rest of the forgery still waits");
        assertEq(token.balanceOf(address(mediator)), LOCKED + EXTRA - HONEST - 78 ether);
        assertLe(mediator.queuedTotal(address(token)), mediator.mediatorBalance(address(token)));
    }

    // ---------------------------------------------------------------- harness check

    /// Claim: the mutant harness with no mutation behaves like the real bridge. Shows: it delivers an honest release
    /// that the remote mediator really sent through the remote bridge (bob is paid), and it refuses the forged inputs
    /// of B1 and B2 with the same errors as the real bridge, and the graffiti position of B3 with `LayoutPositionInvalid`.
    /// Matters: so the acceptances below come from the one removed check, not from a difference in the harness.
    function test_B0_harness_unmutatedCopyDeliversHonestMessagesAndRefusesForgeries() public {
        (MutantMessageBridge mutant, TokenMediator mediator) = _mutantWithMediator(MutantMessageBridge.Mutation.None, FLOOR_AGE_WINDOWS);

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
    /// Real bridge: `WrongEmitter(remoteBridge, lookalike)`. Mutant: accepts, because the bridge tells the mediator the
    /// message came from the remote mediator on chain A; with the bound the forgery queues behind the honest release.
    function test_B1_withoutTheEmitterCheck_aLookalikeLogIsBoundedBehindAnHonestRelease() public {
        (MutantMessageBridge mutant, TokenMediator mediator, bytes32 id) = _deliverB1(true, FLOOR_AGE_WINDOWS);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertBounded(mediator);
    }

    /// Variant of B1 with no queue when the forgery arrives. Shows: the forgery takes exactly one allowance in the first
    /// window (100, 10% of 1,000) and the other 900 waits in the queue; the mediator still holds 900. Matters: the take
    /// of a forgery in the first window is at most the allowance, whatever waits.
    function test_B1b_withoutTheEmitterCheck_withNoQueueTheForgeryTakesOneAllowance() public {
        (, TokenMediator mediator,) = _deliverB1(false, FLOOR_AGE_WINDOWS);
        assertEq(token.balanceOf(attacker), 100 ether, "one allowance");
        assertEq(mediator.queuedTotal(address(token)), 900 ether, "the rest waits");
        assertEq(token.balanceOf(address(mediator)), 900 ether);
        assertEq(mediator.mediatorBalance(address(token)), 900 ether, "the record covers the queue");
    }

    /// Residual of the schedule, not a defence: before day 30 a young token is uncapped, so a forgery with no queue takes
    /// the whole record of 1,000 in one call. Shows: the take is the whole record and nothing queues. Matters: this is
    /// the accepted residual of the decision of 2026-12-07 (docs/audit/known-issues.md, 1.3).
    function test_B1_phaseBeforeDay30_theForgeryTakesTheWholeRecordAsAcceptedResidual() public {
        (, TokenMediator mediator,) = _deliverB1(false, UNCAPPED_AGE_WINDOWS);
        assertEq(token.balanceOf(attacker), LOCKED, "uncapped: the whole record goes at once");
        assertEq(mediator.queueLength(address(token)), 0, "nothing queues while uncapped");
    }

    /// Claim: in the 25% phase (day 30 to day 89) the forgery takes a quarter of the record in the first window. Shows:
    /// 250 of 1,000 goes to the attacker and 750 waits. Matters: the take of a young token is 25%, not the whole record.
    function test_B1_phase25Percent_theForgeryTakesAQuarter() public {
        (, TokenMediator mediator,) = _deliverB1(false, QUARTER_AGE_WINDOWS);
        assertEq(token.balanceOf(attacker), 250 ether, "25% of the record");
        assertEq(mediator.queuedTotal(address(token)), 750 ether, "the rest waits");
    }

    /// Claim: at the 20% step (day 210) the forgery takes a fifth of the record in the first window. Shows: 200 of 1,000
    /// goes to the attacker and 800 waits. Matters: the middle step of the schedule is applied, not the floor.
    function test_B1_phase20Percent_theForgeryTakesAFifth() public {
        (, TokenMediator mediator,) = _deliverB1(false, TWENTY_PERCENT_AGE_WINDOWS);
        assertEq(token.balanceOf(attacker), 200 ether, "20% of the record");
        assertEq(mediator.queuedTotal(address(token)), 800 ether, "the rest waits");
    }

    function _deliverB1(bool honestFirst, uint256 ageWindows)
        internal
        returns (MutantMessageBridge mutant, TokenMediator mediator, bytes32 id)
    {
        (mutant, mediator) = _mutantWithMediator(MutantMessageBridge.Mutation.NoEmitterCheck, ageWindows);
        if (honestFirst) _queueHonestRelease(mutant, mediator);
        bytes memory encoded;
        (id, encoded) = _forgedRelease(77, mediator);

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
    /// Real bridge: `MerkleTrie: invalid large internal hash`. Mutant: accepts; with the bound the mediator queues the release behind the honest one (see `_assertBounded`).
    function test_B2_withoutTheTrieHashLink_anInventedReceiptIsBoundedBehindAnHonestRelease() public {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoInnerTrieHashCheck, FLOOR_AGE_WINDOWS);
        _queueHonestRelease(mutant, mediator);
        (bytes32 id, bytes memory encoded) = _forgedRelease(78, mediator);

        MessageBridge.MessageProof memory proof = _splicedReceiptProof(_targets(bridge, mutant), id, encoded);

        _expectRefusal(proof, bytes("MerkleTrie: invalid large internal hash"));
        assertFalse(bridge.messageCallStatus(id), "the real bridge delivered nothing");

        vm.chainId(CHAIN_B);
        mutant.executeMessage(proof);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertBounded(mediator);
    }

    /// @dev The take of the B2 forgery with no honest release queued, for a token of `ageWindows` windows.
    function _b2Take(uint256 ageWindows) internal returns (uint256) {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoInnerTrieHashCheck, ageWindows);
        (bytes32 id, bytes memory encoded) = _forgedRelease(78, mediator);
        MessageBridge.MessageProof memory proof = _splicedReceiptProof(_targets(mutant), id, encoded);
        vm.chainId(CHAIN_B);
        mutant.executeMessage(proof);
        return token.balanceOf(attacker);
    }

    /// Phase cases of B2 (no honest release queued): the take of the forgery at each phase of the schedule.
    function test_B2_phaseBeforeDay30_theForgeryTakesTheWholeRecordAsAcceptedResidual() public {
        assertEq(_b2Take(UNCAPPED_AGE_WINDOWS), LOCKED, "uncapped: the whole record, the accepted residual");
    }

    function test_B2_phase25Percent_theForgeryTakesAQuarter() public {
        assertEq(_b2Take(QUARTER_AGE_WINDOWS), 250 ether, "25% of the record");
    }

    function test_B2_phase20Percent_theForgeryTakesAFifth() public {
        assertEq(_b2Take(TWENTY_PERCENT_AGE_WINDOWS), 200 ether, "20% of the record");
    }

    function test_B2_phaseFloor_theForgeryTakesATenth() public {
        assertEq(_b2Take(FLOOR_AGE_WINDOWS), 100 ether, "10% of the record");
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
    function test_B3_withoutTheBlockHashPositionRule_graffitiIsBoundedBehindAnHonestRelease() public {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoBlockHashPositionRule, FLOOR_AGE_WINDOWS);
        _queueHonestRelease(mutant, mediator);
        (bytes32 id, bytes memory encoded) = _forgedRelease(79, mediator);
        GraffitiWorld memory world = _b3World(id, encoded);

        vm.expectRevert(abi.encodeWithSelector(BeaconProofVerifier.LayoutPositionInvalid.selector, GRAFFITI_GINDEX));
        bridge.addBlockHashLayout(GRAFFITI_GINDEX, world.graffitiBefore);
        bridge.addBlockRootsLayout(69, world.rootsEvidence);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadBefore);
        bridge.addBlockHashLayout(PAYLOAD_BLOCK_HASH_GINDEX, world.payloadAfter);
        _expectRefusal(world.proof, abi.encodeWithSelector(SSZ.BranchLengthMismatch.selector, 9, 4));
        assertFalse(bridge.messageCallStatus(id), "the real bridge delivered nothing");

        _registerGraffitiOnMutant(mutant, world);
        BeaconProofVerifier.SlotRange[] memory rows = mutant.bodyLayouts();
        assertEq(rows.length, 1, "one body row");
        assertEq(rows[0].gindex, GRAFFITI_GINDEX, "the row points at graffiti");

        vm.chainId(CHAIN_B);
        mutant.executeMessage(world.proof);
        assertTrue(mutant.delivered(id), "the mutant delivered the forged message");
        _assertBounded(mediator);
    }

    /// @dev The graffiti forgery of B3 for the forged release `id`: the middle block carries the invented execution
    /// header, and the proof is the one of that block.
    function _b3World(bytes32 id, bytes memory encoded) internal returns (GraffitiWorld memory world) {
        ReceiptBuilder.Block memory forged = _blockAt3(
            _successReceipt(_one(_requestLog(MessageFixtures.REMOTE_BRIDGE, id, encoded))),
            ReceiptBuilder.transaction(2, "made-up transaction")
        );
        bytes memory forgedHeader = _executionHeaderRlp(forged.receiptsRoot, forged.transactionsRoot, 17);
        return _graffitiWorld(forgedHeader, forged, 3, 0);
    }

    /// @dev Gives the mutant the two stored blocks and the graffiti layout rows of the forgery (no position rule).
    function _registerGraffitiOnMutant(MutantMessageBridge mutant, GraffitiWorld memory world) internal {
        mutant.addBlockRootsLayout(69, world.rootsEvidence);
        mutant.addBlockHashLayoutWithoutPositionRule(GRAFFITI_GINDEX, world.graffitiBefore);
        mutant.addBlockHashLayoutWithoutPositionRule(GRAFFITI_GINDEX, world.graffitiAfter);
    }

    /// @dev The take of the B3 forgery with no honest release queued, for a token of `ageWindows` windows.
    function _b3Take(uint256 ageWindows) internal returns (uint256) {
        (MutantMessageBridge mutant, TokenMediator mediator) =
            _mutantWithMediator(MutantMessageBridge.Mutation.NoBlockHashPositionRule, ageWindows);
        (bytes32 id, bytes memory encoded) = _forgedRelease(79, mediator);
        GraffitiWorld memory world = _b3World(id, encoded);
        _registerGraffitiOnMutant(mutant, world);
        vm.chainId(CHAIN_B);
        mutant.executeMessage(world.proof);
        return token.balanceOf(attacker);
    }

    /// Phase cases of B3 (no honest release queued): the take of the forgery at each phase of the schedule.
    function test_B3_phaseBeforeDay30_theForgeryTakesTheWholeRecordAsAcceptedResidual() public {
        assertEq(_b3Take(UNCAPPED_AGE_WINDOWS), LOCKED, "uncapped: the whole record, the accepted residual");
    }

    function test_B3_phase25Percent_theForgeryTakesAQuarter() public {
        assertEq(_b3Take(QUARTER_AGE_WINDOWS), 250 ether, "25% of the record");
    }

    function test_B3_phase20Percent_theForgeryTakesAFifth() public {
        assertEq(_b3Take(TWENTY_PERCENT_AGE_WINDOWS), 200 ether, "20% of the record");
    }

    function test_B3_phaseFloor_theForgeryTakesATenth() public {
        assertEq(_b3Take(FLOOR_AGE_WINDOWS), 100 ether, "10% of the record");
    }
}
