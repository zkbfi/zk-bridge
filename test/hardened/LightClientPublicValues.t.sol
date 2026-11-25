// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {BeaconLightClient} from "../../src/hardened/BeaconLightClient.sol";
import {OracleSP1Verifier} from "../mocks/OracleSP1Verifier.sol";

/// @notice The public values of the light-client program, from both sides. The Rust test
/// `f01_public_values_match_the_solidity_layout_and_the_fixture_is_current`
/// (`light-client/crates/lc-testkit/tests/forged_light_client_update.rs`) runs the guest entry point and writes the 352
/// bytes it commits, with each field written separately from the struct, to
/// `light-client/tests/fixtures/public-values/light_client_outputs.json`. This test feeds those bytes to the real
/// `BeaconLightClient.update`, so the contract's own `abi.decode` reads them, and checks every field against the value the
/// program meant. Two cases: the real PulseChain update, and a synthetic Ethereum fold that crosses a period, in which every
/// word is distinct and non-zero except the pair the crossing makes equal (new committee = start next committee).
///
/// The proof is a signature of a test-only oracle key (`OracleSP1Verifier`), which stands in for a valid SP1 proof of the
/// fixture bytes. It is not a wallet.
contract LightClientPublicValuesTest is Test {
    string internal constant FIXTURE = "light-client/tests/fixtures/public-values/light_client_outputs.json";
    bytes32 internal constant VKEY = keccak256("zkb light-client program key, test only");
    uint256 internal constant ORACLE_KEY = 0x0dd5ee1;
    uint64 internal constant SLOTS_PER_PERIOD = 8192;
    uint256 internal constant CASES = 2;

    OracleSP1Verifier internal verifier;

    function setUp() public {
        verifier = new OracleSP1Verifier(vm.addr(ORACLE_KEY));
    }

    // ---------------------------------------------------------------- fixture

    function _field(uint256 index, string memory name) internal pure returns (string memory) {
        return string.concat(".response.cases[", vm.toString(index), "].", name);
    }

    /// @dev The case's 352 bytes, and the 11 fields as the Rust side wrote them (from the struct, not from the bytes).
    function _case(uint256 index)
        internal
        view
        returns (bytes memory publicValues, BeaconLightClient.LightClientOutput memory expected)
    {
        string memory json = vm.readFile(FIXTURE);
        publicValues = vm.parseJsonBytes(json, _field(index, "publicValues"));
        expected.genesisValidatorsRoot = vm.parseJsonBytes32(json, _field(index, "genesisValidatorsRoot"));
        expected.previousHeaderRoot = vm.parseJsonBytes32(json, _field(index, "previousHeaderRoot"));
        expected.previousHeadSlot = uint64(vm.parseJsonUint(json, _field(index, "previousHeadSlot")));
        expected.previousSyncCommitteeHash = vm.parseJsonBytes32(json, _field(index, "previousSyncCommitteeHash"));
        expected.startNextSyncCommitteeHash = vm.parseJsonBytes32(json, _field(index, "startNextSyncCommitteeHash"));
        expected.newHeaderRoot = vm.parseJsonBytes32(json, _field(index, "newHeaderRoot"));
        expected.newHeadSlot = uint64(vm.parseJsonUint(json, _field(index, "newHeadSlot")));
        expected.executionBlockHash = vm.parseJsonBytes32(json, _field(index, "executionBlockHash"));
        expected.executionBlockNumber = uint64(vm.parseJsonUint(json, _field(index, "executionBlockNumber")));
        expected.syncCommitteeHash = vm.parseJsonBytes32(json, _field(index, "syncCommitteeHash"));
        expected.nextSyncCommitteeHash = vm.parseJsonBytes32(json, _field(index, "nextSyncCommitteeHash"));
    }

    /// @dev A light client whose stored start is the start the case names. Genesis time 1 and one second per slot, so
    /// the clock bound is met after `_warpPast`.
    function _client(BeaconLightClient.LightClientOutput memory start) internal returns (BeaconLightClient) {
        return new BeaconLightClient(
            address(verifier),
            VKEY,
            start.genesisValidatorsRoot,
            SLOTS_PER_PERIOD,
            1,
            1,
            start.previousHeadSlot,
            start.previousHeaderRoot,
            start.previousSyncCommitteeHash,
            start.startNextSyncCommitteeHash
        );
    }

    function _warpPast(uint64 slot) internal {
        vm.warp(uint256(slot) + 10);
    }

    /// @dev The oracle's signature over the statement, which `OracleSP1Verifier` accepts as a proof of these exact bytes.
    function _proof(bytes memory publicValues) internal pure returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked(VKEY, sha256(publicValues)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ORACLE_KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev What one update leaves in storage, folded into one hash: head, header root, execution block hash and number,
    /// whether that block is final, and the committees of the new period and the one after.
    function _snapshot(BeaconLightClient client) internal view returns (bytes32) {
        uint64 head = client.head();
        bytes32 blockHash = client.executionBlockHashes(head);
        uint64 period = head / SLOTS_PER_PERIOD;
        return keccak256(
            abi.encode(
                head,
                client.headers(head),
                blockHash,
                client.executionBlockNumber(blockHash),
                client.isFinalizedExecutionBlock(blockHash),
                client.syncCommittees(period),
                client.syncCommittees(period + 1)
            )
        );
    }

    // ---------------------------------------------------------------- tests

    /// Claim: the contract decodes the 352 bytes of the program into the fields the program meant, in the same order.
    /// Shows: for both cases the length is 352, `abi.decode` with the contract's struct gives the 11 values the Rust side
    /// wrote from its struct, and `update` with these bytes stores the new head, its header root, the execution block hash
    /// and number, and the committee hashes of the new period and the next one. Matters: a swapped or shifted field would
    /// make the contract trust a value the program never proved.
    function test_P01_contractDecodesEveryFieldAsTheProgramCommitsIt() public {
        for (uint256 index = 0; index < CASES; index++) {
            (bytes memory publicValues, BeaconLightClient.LightClientOutput memory expected) = _case(index);
            assertEq(publicValues.length, 352, "length");
            BeaconLightClient.LightClientOutput memory decoded =
                abi.decode(publicValues, (BeaconLightClient.LightClientOutput));
            assertEq(decoded.genesisValidatorsRoot, expected.genesisValidatorsRoot, "genesisValidatorsRoot");
            assertEq(decoded.previousHeaderRoot, expected.previousHeaderRoot, "previousHeaderRoot");
            assertEq(decoded.previousHeadSlot, expected.previousHeadSlot, "previousHeadSlot");
            assertEq(decoded.previousSyncCommitteeHash, expected.previousSyncCommitteeHash, "previousSyncCommitteeHash");
            assertEq(decoded.startNextSyncCommitteeHash, expected.startNextSyncCommitteeHash, "startNextSyncCommitteeHash");
            assertEq(decoded.newHeaderRoot, expected.newHeaderRoot, "newHeaderRoot");
            assertEq(decoded.newHeadSlot, expected.newHeadSlot, "newHeadSlot");
            assertEq(decoded.executionBlockHash, expected.executionBlockHash, "executionBlockHash");
            assertEq(decoded.executionBlockNumber, expected.executionBlockNumber, "executionBlockNumber");
            assertEq(decoded.syncCommitteeHash, expected.syncCommitteeHash, "syncCommitteeHash");
            assertEq(decoded.nextSyncCommitteeHash, expected.nextSyncCommitteeHash, "nextSyncCommitteeHash");

            BeaconLightClient client = _client(expected);
            _warpPast(expected.newHeadSlot);
            client.update(_proof(publicValues), publicValues);
            uint64 newPeriod = expected.newHeadSlot / SLOTS_PER_PERIOD;
            assertEq(client.head(), expected.newHeadSlot, "head");
            assertEq(client.headers(expected.newHeadSlot), expected.newHeaderRoot, "header root");
            assertEq(client.executionBlockHashes(expected.newHeadSlot), expected.executionBlockHash, "block hash");
            assertTrue(client.isFinalizedExecutionBlock(expected.executionBlockHash), "final");
            assertEq(client.executionBlockNumber(expected.executionBlockHash), expected.executionBlockNumber, "number");
            assertEq(client.syncCommittees(newPeriod), expected.syncCommitteeHash, "committee of the new period");
            assertEq(client.syncCommittees(newPeriod + 1), expected.nextSyncCommitteeHash, "next committee");
        }
    }

    /// Claim: each of the five start fields binds the private start of the program to storage. Shows: for both cases, a
    /// contract that stores another value in any one of them refuses the same bytes, with the error of that field.
    /// Matters: the program accepts any store (it is a private input), so these five comparisons are what makes a made-up
    /// committee or head useless.
    function test_P02_eachStartFieldIsComparedWithStorage() public {
        for (uint256 index = 0; index < CASES; index++) {
            (bytes memory publicValues, BeaconLightClient.LightClientOutput memory expected) = _case(index);
            bytes memory proof = _proof(publicValues);
            _warpPast(expected.newHeadSlot);
            bytes32 other = keccak256("another stored value");

            BeaconLightClient.LightClientOutput memory stored = _copy(expected);
            stored.genesisValidatorsRoot = other;
            BeaconLightClient client = _client(stored);
            vm.expectRevert(
                abi.encodeWithSelector(
                    BeaconLightClient.GenesisValidatorsRootMismatch.selector, other, expected.genesisValidatorsRoot
                )
            );
            client.update(proof, publicValues);

            stored = _copy(expected);
            stored.previousHeadSlot = expected.previousHeadSlot - 1;
            client = _client(stored);
            vm.expectRevert(
                abi.encodeWithSelector(
                    BeaconLightClient.PreviousHeadSlotMismatch.selector, stored.previousHeadSlot, expected.previousHeadSlot
                )
            );
            client.update(proof, publicValues);

            stored = _copy(expected);
            stored.previousHeaderRoot = other;
            client = _client(stored);
            vm.expectRevert(
                abi.encodeWithSelector(
                    BeaconLightClient.PreviousHeaderRootMismatch.selector, other, expected.previousHeaderRoot
                )
            );
            client.update(proof, publicValues);

            stored = _copy(expected);
            stored.previousSyncCommitteeHash = other;
            client = _client(stored);
            vm.expectRevert(
                abi.encodeWithSelector(
                    BeaconLightClient.PreviousSyncCommitteeMismatch.selector, other, expected.previousSyncCommitteeHash
                )
            );
            client.update(proof, publicValues);

            stored = _copy(expected);
            stored.startNextSyncCommitteeHash = other;
            client = _client(stored);
            vm.expectRevert(
                abi.encodeWithSelector(
                    BeaconLightClient.StartNextSyncCommitteeMismatch.selector, other, expected.startNextSyncCommitteeHash
                )
            );
            client.update(proof, publicValues);
        }
    }

    /// Claim: the contract reads every one of the 11 words. Shows: for both cases and each word, the bytes with the lowest
    /// bit of that word flipped (and a proof of those changed bytes) are either refused or leave other storage than the
    /// honest bytes; a non-zero high byte in any `uint64` word is refused by `abi.decode`. Matters: a word the contract
    /// ignored would be a value the program commits to for nothing.
    function test_P03_everyWordChangesTheOutcome() public {
        for (uint256 index = 0; index < CASES; index++) {
            (bytes memory publicValues, BeaconLightClient.LightClientOutput memory expected) = _case(index);
            _warpPast(expected.newHeadSlot + 1);
            BeaconLightClient honest = _client(expected);
            honest.update(_proof(publicValues), publicValues);
            bytes32 honestSnapshot = _snapshot(honest);

            for (uint256 word = 0; word < 11; word++) {
                bytes memory changed = bytes.concat(publicValues);
                changed[word * 32 + 31] = bytes1(uint8(changed[word * 32 + 31]) ^ 0x01);
                BeaconLightClient client = _client(expected);
                try client.update(_proof(changed), changed) {
                    assertTrue(_snapshot(client) != honestSnapshot, string.concat("word ", vm.toString(word)));
                } catch {}
            }
            uint8[3] memory slotWords = [uint8(2), 6, 8];
            for (uint256 position = 0; position < 3; position++) {
                bytes memory dirty = bytes.concat(publicValues);
                dirty[uint256(slotWords[position]) * 32] = 0x01;
                BeaconLightClient client = _client(expected);
                bytes memory proof = _proof(dirty);
                vm.expectRevert();
                client.update(proof, dirty);
            }
        }
    }

    function _copy(BeaconLightClient.LightClientOutput memory value)
        internal
        pure
        returns (BeaconLightClient.LightClientOutput memory)
    {
        return abi.decode(abi.encode(value), (BeaconLightClient.LightClientOutput));
    }
}
