//! Forged light-client updates and fork observations: attack attempts on the program logic that SP1 proves.
//!
//! The light-client guest calls `lc_core::wire::run_light_client_guest`, which decodes the input and runs
//! `verify_light_client_fold_with_fork_versions` (`verify_fold`, then `verify_step` per update). The fork-observation guest
//! calls `run_fork_observation_guest`, which runs `verify_fork_observation`. Every attack below calls those functions
//! natively. No SP1 proof is made.
//!
//! Threat model: the attacker writes the whole input of the program (store, updates, committees, branches, fork versions,
//! signatures). It owns every key it generates, and it may own a few keys of the bound committee, never two thirds of it.
//! In the synthetic scenarios the committee of a period (`committee_for(spec, period)`) plays the real committee: the
//! attacker never signs with it except where a test says it owns one member.
//!
//! The program cannot know what the contract stores. Its output binds the private start (`previous*`,
//! `startNextSyncCommitteeHash`) and `BeaconLightClient.update` compares those words with storage (rule 1). Where an attack
//! passes the program because of that split, the test says so and runs [`contract_rules`], a line-by-line model of the
//! checks of `src/hardened/BeaconLightClient.sol` before the proof check, to name the Solidity error that refuses it.
//!
//! Groups: A participation, B committees, C signing domain, D finality, E fold, F public values, G keys and signatures,
//! O fork observation, M test-only mutants (a copy of `verify_step` with one check removed, in this file only).
//! Every attack has a control: the same input without the attack is accepted.

use alloy_primitives::{hex, B256};
use alloy_sol_types::SolValue;
use bls12_381::{G1Affine, G2Affine};
use lc_core::abi::LightClientOutput;
use lc_core::chain::{
    ChainSpec, DOMAIN_SYNC_COMMITTEE, ETHEREUM_MAINNET, MIN_PARTICIPANTS, PULSECHAIN, PULSECHAIN_TESTNET_V4, SEPOLIA,
    SYNC_COMMITTEE_SIZE,
};
use lc_core::layout::{
    compact_anchor_for_branch_length, state_layout_for_finality_branch_length, CompactAnchorRoot,
    ALLOWED_FINALITY_BRANCH_LENGTHS,
};
use lc_core::observation::{fork_version_leaf, verify_fork_observation, Observation};
use lc_core::ssz::{
    branch_for_leaf, hash_pair, is_valid_exact_branch, merkleize, progressive_container_branch,
    progressive_container_root,
};
use lc_core::types::{
    compute_domain, compute_signing_root, BlsPublicKey, HeaderForm, LightClientStore, LightClientUpdate,
    NextSyncCommittee, SyncCommittee,
};
use lc_core::update::{
    table_fork_version, verify_execution_branch, verify_finalized_execution, verify_fold,
    verify_light_client_update_with_fork_version, verify_step, verify_sync_aggregate, FoldStep, VerifiedExecution,
    MAX_FOLD_UPDATES,
};
use lc_core::wire::{
    decode_guest_input, encode_guest_input, encode_observation_input, run_fork_observation_guest,
    run_light_client_guest, ChainSelector, GuestInput, ObservationGuestInput,
};
use lc_core::Error;
use lc_testkit::fork_observation_scenarios::{observation_over_state, ObservedState};
use lc_testkit::json::{bootstrap, fixtures_dir, light_client_update, load_response, store_from_bootstrap};
use lc_testkit::pulsechain::{real_state_proofs, real_update_and_store};
use lc_testkit::real_proofs::{has_branch, with_known_branch};
use lc_testkit::synthetic::{
    build_gloas_update, build_update, build_update_on, committee_for, make_committee, sign_with_first_members,
    synthetic_light_client_header, synthetic_payload_header, StateBuilder, TestCommittee, UpdateRecipe,
    ETHEREUM_RECIPE, PULSECHAIN_RECIPE, SEPOLIA_GLOAS_RECIPE,
};
use std::collections::BTreeMap;

// =====================================================================================================================
// Shared helpers
// =====================================================================================================================

/// Field indices of `BeaconState`, written here from `specs/altair/beacon-chain.md` (not imported from `lc_core::layout`).
const FIELD_GENESIS_VALIDATORS_ROOT: usize = 1;
const FIELD_CURRENT_JUSTIFIED_CHECKPOINT: usize = 19;
const FIELD_FINALIZED_CHECKPOINT: usize = 20;
const FIELD_NEXT_SYNC_COMMITTEE: usize = 23;

fn flip(node: &mut B256) {
    node.0[0] ^= 0x01;
}

fn slots_per_period(spec: &ChainSpec) -> u64 {
    spec.epochs_per_sync_committee_period * spec.slots_per_epoch
}

/// Signs the attested header of `update` with the first `count` members of `signer`, under `fork_version` and the
/// genesis validators root of `spec`.
fn sign(spec: &ChainSpec, update: &mut LightClientUpdate, signer: &TestCommittee, count: usize, fork_version: [u8; 4]) {
    let domain = compute_domain(DOMAIN_SYNC_COMMITTEE, fork_version, &spec.genesis_validators_root);
    let signing_root = compute_signing_root(&update.attested_header.beacon.hash_tree_root(), &domain);
    update.sync_aggregate = sign_with_first_members(signer, count, &signing_root);
}

fn table_version(spec: &ChainSpec, update: &LightClientUpdate) -> [u8; 4] {
    table_fork_version(spec, update.signature_slot)
}

fn step(spec: &ChainSpec, update: &LightClientUpdate) -> FoldStep {
    FoldStep { update: update.clone(), fork_version: table_version(spec, update) }
}

fn committee_hash(committee: &SyncCommittee) -> B256 {
    committee.hash_tree_root().expect("a committee of 512 keys")
}

fn selector(spec: &ChainSpec) -> ChainSelector {
    match spec.name {
        "ethereum-mainnet" => ChainSelector::EthereumMainnet,
        "pulsechain" => ChainSelector::Pulsechain,
        "sepolia" => ChainSelector::Sepolia,
        "pulsechain-testnet-v4" => ChainSelector::PulsechainTestnetV4,
        other => panic!("no selector for {other}"),
    }
}

/// The guest entry point on a fold of `steps` from `store`.
fn guest(spec: &ChainSpec, store: &LightClientStore, steps: Vec<FoldStep>) -> Result<Vec<u8>, Error> {
    run_light_client_guest(&encode_guest_input(&GuestInput { chain: selector(spec), store: store.clone(), steps }))
}

/// The storage of `BeaconLightClient` that `update` reads: the head, its header root, and the committee hash per period.
#[derive(Clone, Debug)]
struct ContractState {
    genesis_validators_root: B256,
    slots_per_period: u64,
    head: u64,
    header_root: B256,
    committees: BTreeMap<u64, B256>,
}

impl ContractState {
    /// The storage an honest contract holds when its head is the head of `store`, with `current` stored for the head period
    /// and `next` (when given) for the period after it.
    fn honest(
        spec: &ChainSpec,
        store: &LightClientStore,
        current: &SyncCommittee,
        next: Option<&SyncCommittee>,
    ) -> Self {
        let period = spec.period_at_slot(store.header_slot);
        let mut committees = BTreeMap::new();
        committees.insert(period, committee_hash(current));
        if let Some(next) = next {
            committees.insert(period + 1, committee_hash(next));
        }
        Self {
            genesis_validators_root: spec.genesis_validators_root,
            slots_per_period: slots_per_period(spec),
            head: store.header_slot,
            header_root: store.header_root,
            committees,
        }
    }

    fn committee(&self, period: u64) -> B256 {
        self.committees.get(&period).copied().unwrap_or(B256::ZERO)
    }
}

/// The checks of `BeaconLightClient.update` that run before the proof check, in the order of the Solidity source:
/// `_requireStoredStart` (rule 1), then `_requireProgress` without the clock bound (rules 2, 3, 4, 5). Returns the name of
/// the Solidity error, or `Ok` when the contract would go on to the proof check.
fn contract_rules(state: &ContractState, output: &LightClientOutput) -> Result<(), &'static str> {
    if output.genesisValidatorsRoot != state.genesis_validators_root {
        return Err("GenesisValidatorsRootMismatch");
    }
    if output.previousHeadSlot != state.head {
        return Err("PreviousHeadSlotMismatch");
    }
    if output.previousHeaderRoot != state.header_root {
        return Err("PreviousHeaderRootMismatch");
    }
    let head_period = state.head / state.slots_per_period;
    if output.previousSyncCommitteeHash != state.committee(head_period) {
        return Err("PreviousSyncCommitteeMismatch");
    }
    if output.startNextSyncCommitteeHash != state.committee(head_period + 1) {
        return Err("StartNextSyncCommitteeMismatch");
    }
    if output.newHeadSlot <= state.head {
        return Err("HeadNotAdvancing");
    }
    if output.newHeaderRoot == B256::ZERO {
        return Err("EmptyHeaderRoot");
    }
    if output.executionBlockHash == B256::ZERO {
        return Err("EmptyExecutionBlockHash");
    }
    let new_period = output.newHeadSlot / state.slots_per_period;
    if output.syncCommitteeHash == B256::ZERO {
        return Err("EmptySyncCommitteeHash");
    }
    let stored = state.committee(new_period);
    let writes = new_period > head_period && stored == B256::ZERO;
    if !writes && stored != output.syncCommitteeHash {
        return Err("SyncCommitteeMismatch");
    }
    if output.nextSyncCommitteeHash != B256::ZERO {
        let stored_next = state.committee(new_period + 1);
        if stored_next != B256::ZERO && stored_next != output.nextSyncCommitteeHash {
            return Err("NextSyncCommitteeMismatch");
        }
    }
    Ok(())
}

/// One synthetic update of one state layout, with the field roots of its attested state so a test can forge the state.
struct Layout {
    name: &'static str,
    spec: &'static ChainSpec,
    store: LightClientStore,
    update: LightClientUpdate,
    /// The field roots of the attested state.
    fields: Vec<B256>,
    /// Whether the state is the progressive (Gloas) container.
    progressive: bool,
    /// How many members of the signature-period committee sign in the honest update.
    participants: usize,
}

impl Layout {
    fn signer(&self) -> std::sync::Arc<TestCommittee> {
        committee_for(self.spec, self.spec.period_at_slot(self.update.signature_slot))
    }

    fn verify(&self, update: &LightClientUpdate) -> Result<LightClientOutput, Error> {
        verify_light_client_update_with_fork_version(&self.store, update, self.spec, table_version(self.spec, update))
    }

    fn root(&self, fields: &[B256]) -> B256 {
        if self.progressive {
            progressive_container_root(fields)
        } else {
            merkleize(fields)
        }
    }

    fn branch(&self, fields: &[B256], index: usize) -> Vec<B256> {
        if self.progressive {
            progressive_container_branch(fields, index).1
        } else {
            branch_for_leaf(fields, index).1
        }
    }

    /// The update over an attested state with the given field roots: new state root, the next committee and genesis
    /// validators root branches of that state, the given finality branch, signed again by the bound committee. Only the
    /// committee of the period signs, so the result is what that committee would sign if the chain had that state.
    fn over_state(&self, fields: &[B256], finality_branch: Vec<B256>) -> LightClientUpdate {
        let mut update = self.update.clone();
        update.attested_header.beacon.state_root = self.root(fields);
        update.finality_branch = finality_branch;
        update.genesis_validators_root_branch = self.branch(fields, FIELD_GENESIS_VALIDATORS_ROOT);
        if let Some(next) = update.next_sync_committee.as_mut() {
            next.branch = self.branch(fields, FIELD_NEXT_SYNC_COMMITTEE);
        }
        sign(self.spec, &mut update, &self.signer(), self.participants, table_version(self.spec, &self.update));
        update
    }

    /// The honest finality branch of a state with these field roots: the epoch chunk, then the branch of field 20.
    fn finality_branch(&self, fields: &[B256]) -> Vec<B256> {
        [vec![self.update.finality_branch[0]], self.branch(fields, FIELD_FINALIZED_CHECKPOINT)].concat()
    }
}

/// Every state layout the program accepts: plain depth 5 (PulseChain, Capella), plain depth 6 (Ethereum, Fulu), plain depth
/// 7 (a 70-field state on Ethereum slots), and the progressive Gloas state (Sepolia).
fn layouts() -> Vec<Layout> {
    let plain = |name, spec: &'static ChainSpec, recipe: UpdateRecipe, state: Option<StateBuilder>| {
        let scenario = match state {
            Some(state) => build_update_on(spec, recipe, state),
            None => build_update(spec, recipe),
        };
        Layout {
            name,
            spec,
            fields: scenario.attested_state.field_roots(),
            store: scenario.store,
            update: scenario.update,
            progressive: false,
            participants: recipe.participants,
        }
    };
    let gloas = build_gloas_update(&SEPOLIA, SEPOLIA_GLOAS_RECIPE);
    vec![
        plain("depth 5 (PulseChain)", &PULSECHAIN, PULSECHAIN_RECIPE, None),
        plain("depth 6 (Ethereum)", &ETHEREUM_MAINNET, ETHEREUM_RECIPE, None),
        plain("depth 7 (70 fields)", &ETHEREUM_MAINNET, ETHEREUM_RECIPE, Some(StateBuilder::with_field_count(70))),
        Layout {
            name: "progressive (Gloas)",
            spec: &SEPOLIA,
            fields: gloas.attested_state.field_roots().to_vec(),
            store: gloas.store,
            update: gloas.update,
            progressive: true,
            participants: SEPOLIA_GLOAS_RECIPE.participants,
        },
    ]
}

/// The real Ethereum finality update with the store of the bootstrap of the same period. The branch of
/// `genesis_validators_root` is attached when `ethereum/state_proofs.json` holds it.
fn real_ethereum() -> (LightClientStore, LightClientUpdate) {
    let update = with_known_branch(light_client_update(&load_response("ethereum/finality_update.json")["data"]));
    let store = store_from_bootstrap(&bootstrap(&load_response("ethereum/bootstrap_same_period.json")["data"]), None);
    (store, update)
}

/// Both real updates on file: (name, chain, store, update).
fn real_updates() -> Vec<(&'static str, &'static ChainSpec, LightClientStore, LightClientUpdate)> {
    let (eth_store, eth_update) = real_ethereum();
    let (pls_store, pls_update) = real_update_and_store();
    vec![("ethereum", &ETHEREUM_MAINNET, eth_store, eth_update), ("pulsechain", &PULSECHAIN, pls_store, pls_update)]
}

/// Keeps the first `count` set bits of a participation vector and clears the others.
fn keep_first_signers(bits: &mut [u8; 64], count: usize) {
    let mut remaining = count;
    for byte in bits.iter_mut() {
        let mut kept = 0u8;
        for bit in 0..8 {
            if *byte >> bit & 1 == 1 && remaining > 0 {
                kept |= 1 << bit;
                remaining -= 1;
            }
        }
        *byte = kept;
    }
}

// =====================================================================================================================
// A. Participation
// =====================================================================================================================

/// Claim: the threshold is the one of `process_light_client_update` in `specs/altair/light-client/sync-protocol.md`:
/// `sum(sync_committee_bits) * 3 >= len(sync_committee_bits) * 2`. With 512 members that is 342 (342 * 3 = 1026 >= 1024,
/// 341 * 3 = 1023 < 1024). On every layout, 342 real signatures are accepted and 341 real signatures are refused with
/// `InsufficientParticipation { participants: 341 }`. A 342nd bit set for a member who did not sign is refused with
/// `SignatureVerificationFailed`.
/// Why it matters: rounding the other way (`* 2 / 3` = 341) would let 341 members, one third plus one short of two thirds,
/// finalize a header.
#[test]
fn a01_threshold_is_342_of_512_on_every_layout() {
    assert_eq!(MIN_PARTICIPANTS, 342);
    assert!(342 * 3 >= SYNC_COMMITTEE_SIZE * 2 && 341 * 3 < SYNC_COMMITTEE_SIZE * 2, "the spec inequality, by hand");
    for layout in layouts() {
        let version = table_version(layout.spec, &layout.update);
        let mut at = layout.update.clone();
        sign(layout.spec, &mut at, &layout.signer(), 342, version);
        assert!(layout.verify(&at).is_ok(), "{}: control, exactly 342 signers", layout.name);

        let mut below = layout.update.clone();
        sign(layout.spec, &mut below, &layout.signer(), 341, version);
        assert_eq!(
            layout.verify(&below),
            Err(Error::InsufficientParticipation { participants: 341 }),
            "{}: 341 signers",
            layout.name
        );

        let mut padded = below.clone();
        padded.sync_aggregate.sync_committee_bits[341 / 8] |= 1 << (341 % 8);
        assert_eq!(padded.sync_aggregate.participant_count(), 342);
        assert_eq!(
            layout.verify(&padded),
            Err(Error::SignatureVerificationFailed),
            "{}: a bit for a non-signer",
            layout.name
        );
    }
}

/// Claim: the REAL updates cut to 341 participants (the first 341 set bits kept) are refused with
/// `InsufficientParticipation { participants: 341 }` at the guest entry point, and so is the empty bit vector (0).
/// Control: the untouched real PulseChain update runs through the guest.
#[test]
fn a02_real_updates_cut_below_the_threshold_are_refused_by_the_guest() {
    for (name, spec, store, update) in real_updates() {
        if has_branch(&update) {
            assert!(guest(spec, &store, vec![step(spec, &update)]).is_ok(), "{name}: control");
        }
        for count in [341, 0] {
            let mut cut = update.clone();
            keep_first_signers(&mut cut.sync_aggregate.sync_committee_bits, count);
            assert_eq!(
                guest(spec, &store, vec![step(spec, &cut)]),
                Err(Error::InsufficientParticipation { participants: count }),
                "{name}: {count} participants"
            );
        }
    }
}

// =====================================================================================================================
// B. Committees
// =====================================================================================================================

/// Claim: a committee the attacker made up signs an update that the PROGRAM accepts, because the store is a private input,
/// and the output then names the made-up committee in `previousSyncCommitteeHash`. The contract refuses it with
/// `PreviousSyncCommitteeMismatch`. The attacker cannot make the output name the stored committee: with the stored
/// committee in the store, its own signature fails (`SignatureVerificationFailed`). Shown on the REAL PulseChain update
/// (the attacker signs the real attested header) and on a synthetic update whose finalized block the attacker chose.
/// Why it matters: anyone can generate 512 keys. Only the committee hash binds the signature to the chain.
#[test]
fn b01_made_up_committee_is_exposed_by_the_committee_hash() {
    let attacker = make_committee("attacker-b01");
    let (store, update) = real_update_and_store();
    let contract = ContractState::honest(&PULSECHAIN, &store, &store.current_sync_committee, None);
    let honest = guest(&PULSECHAIN, &store, vec![step(&PULSECHAIN, &update)]).expect("control: the real update");
    let honest = LightClientOutput::abi_decode(&honest).expect("decode");
    assert_eq!(contract_rules(&contract, &honest), Ok(()), "control: the contract takes the honest output");

    let mut forged = update.clone();
    sign(&PULSECHAIN, &mut forged, &attacker, 512, table_version(&PULSECHAIN, &update));
    assert_eq!(
        guest(&PULSECHAIN, &store, vec![step(&PULSECHAIN, &forged)]),
        Err(Error::SignatureVerificationFailed),
        "the attacker's signature against the stored committee"
    );
    let mut attacker_store = store.clone();
    attacker_store.current_sync_committee = attacker.committee.clone();
    let output = guest(&PULSECHAIN, &attacker_store, vec![step(&PULSECHAIN, &forged)]).expect("the program accepts");
    let output = LightClientOutput::abi_decode(&output).expect("decode");
    assert_eq!(output.previousSyncCommitteeHash, committee_hash(&attacker.committee));
    assert_ne!(output.previousSyncCommitteeHash, committee_hash(&store.current_sync_committee));
    assert_eq!(contract_rules(&contract, &output), Err("PreviousSyncCommitteeMismatch"));

    // A finalized block of the attacker's choice, over a state the attacker built, signed by the attacker.
    let layout = &layouts()[0];
    let mut scenario_update = layout.update.clone();
    let attacker_block = B256::repeat_byte(0xa7);
    let slot = scenario_update.finalized_header.beacon.slot;
    let state_root = scenario_update.finalized_header.beacon.state_root;
    scenario_update.finalized_header = synthetic_light_client_header(
        layout.spec,
        slot,
        state_root,
        synthetic_payload_header(layout.spec, slot, 77, attacker_block, B256::repeat_byte(0x77)),
    );
    let mut fields = layout.fields.clone();
    fields[FIELD_FINALIZED_CHECKPOINT] =
        hash_pair(&scenario_update.finality_branch[0], &scenario_update.finalized_header.beacon.hash_tree_root());
    scenario_update.attested_header.beacon.state_root = layout.root(&fields);
    scenario_update.finality_branch = layout.finality_branch(&fields);
    scenario_update.genesis_validators_root_branch = layout.branch(&fields, FIELD_GENESIS_VALIDATORS_ROOT);
    scenario_update.next_sync_committee = None;
    sign(layout.spec, &mut scenario_update, &attacker, 512, table_version(layout.spec, &layout.update));
    let contract = ContractState::honest(layout.spec, &layout.store, &layout.store.current_sync_committee, None);
    assert_eq!(layout.verify(&scenario_update), Err(Error::SignatureVerificationFailed), "against the bound committee");
    let mut attacker_store = layout.store.clone();
    attacker_store.current_sync_committee = attacker.committee.clone();
    let output = verify_light_client_update_with_fork_version(
        &attacker_store,
        &scenario_update,
        layout.spec,
        table_version(layout.spec, &layout.update),
    )
    .expect("the program accepts the attacker's own world");
    assert_eq!(output.executionBlockHash, attacker_block);
    assert_eq!(contract_rules(&contract, &output), Err("PreviousSyncCommitteeMismatch"));
}

/// A synthetic layout-0 scenario where the store knows the next committee.
fn store_knows_next(spec: &'static ChainSpec, recipe: UpdateRecipe) -> (LightClientStore, LightClientUpdate) {
    let scenario = build_update(spec, UpdateRecipe { store_knows_next_committee: true, ..recipe });
    (scenario.store, scenario.update)
}

/// A crossing update: the store in period P (knowing P+1), the finalized header and the signature in P+1, signed by P+1.
fn crossing(spec: &'static ChainSpec, period: u64) -> (LightClientStore, LightClientUpdate) {
    let start = (period + 1) * slots_per_period(spec);
    store_knows_next(
        spec,
        UpdateRecipe {
            store_slot: start - 500,
            finalized_slot: start + 64,
            attested_slot: start + 130,
            signature_slot: start + 131,
            participants: 400,
            include_next_committee: true,
            store_knows_next_committee: true,
        },
    )
}

/// Claim: the next committee cannot sign where the current one must, and the reverse. Inside the store period, a signature
/// by the store's NEXT committee is refused (`SignatureVerificationFailed`: the program checks it against the current one).
/// On a crossing, a signature by the old CURRENT committee is refused the same way. A store with the two committees
/// swapped is refused: `NextSyncCommitteeMismatch` when the update proves the real next committee, else
/// `SignatureVerificationFailed`. Controls: the right committee is accepted in both cases. Both chains.
#[test]
fn b02_next_committee_where_current_is_required_and_the_reverse() {
    for (spec, recipe, period) in
        [(&PULSECHAIN, PULSECHAIN_RECIPE, 1327u64), (&ETHEREUM_MAINNET, ETHEREUM_RECIPE, 1889)]
    {
        let (store, update) = store_knows_next(spec, recipe);
        let version = table_version(spec, &update);
        let run = |store: &LightClientStore, update: &LightClientUpdate| {
            verify_light_client_update_with_fork_version(store, update, spec, version)
        };
        assert!(run(&store, &update).is_ok(), "{}: control in period", spec.name);
        let store_period = spec.period_at_slot(store.header_slot);
        let mut by_next = update.clone();
        sign(spec, &mut by_next, &committee_for(spec, store_period + 1), 400, version);
        assert_eq!(
            run(&store, &by_next),
            Err(Error::SignatureVerificationFailed),
            "{}: next signs in period",
            spec.name
        );
        let mut swapped = store.clone();
        swapped.current_sync_committee = store.next_sync_committee.clone().expect("next");
        swapped.next_sync_committee = Some(store.current_sync_committee.clone());
        // With the proven next committee in the update, the swapped store already contradicts it.
        assert_eq!(run(&swapped, &update), Err(Error::NextSyncCommitteeMismatch), "{}: swapped store", spec.name);
        let mut without_next = update.clone();
        without_next.next_sync_committee = None;
        assert!(run(&store, &without_next).is_ok(), "{}: control without a next committee", spec.name);
        assert_eq!(
            run(&swapped, &without_next),
            Err(Error::SignatureVerificationFailed),
            "{}: swapped store",
            spec.name
        );

        let (store, update) = crossing(spec, period);
        let version = table_version(spec, &update);
        let run =
            |update: &LightClientUpdate| verify_light_client_update_with_fork_version(&store, update, spec, version);
        assert!(run(&update).is_ok(), "{}: control crossing", spec.name);
        let mut by_current = update.clone();
        sign(spec, &mut by_current, &committee_for(spec, period), 400, version);
        assert_eq!(
            run(&by_current),
            Err(Error::SignatureVerificationFailed),
            "{}: old committee signs a crossing",
            spec.name
        );
    }
}

/// Claim: a committee handover cannot be forged. (1) An update carries the attacker's committee as the next committee with
/// the honest branch: `InvalidNextSyncCommitteeBranch`. (2) The attacker builds a state that holds its committee as the next
/// one, with every branch consistent, and keeps the bound committee's signature: `SignatureVerificationFailed` (the state
/// root is in the signed header). (3) A fold whose first step forges the handover and whose second step crosses with the
/// attacker's signature stops at step 1. (4) A store that holds the attacker committee as its private next committee and
/// crosses with it: the program accepts and names it in `startNextSyncCommitteeHash` and `syncCommitteeHash`, and the
/// contract refuses `StartNextSyncCommitteeMismatch` (bound next stored) or, with no next stored, the start next hash is
/// non-zero and is refused the same way. On every layout.
#[test]
fn b03_handover_with_a_forged_next_committee_branch_is_refused() {
    let attacker = make_committee("attacker-b03");
    for layout in layouts() {
        assert!(layout.verify(&layout.update).is_ok(), "{}: control", layout.name);
        let honest_next = layout.update.next_sync_committee.clone().expect("the recipe proves the next committee");

        let mut forged = layout.update.clone();
        forged.next_sync_committee =
            Some(NextSyncCommittee { committee: attacker.committee.clone(), branch: honest_next.branch.clone() });
        assert_eq!(
            layout.verify(&forged),
            Err(Error::InvalidNextSyncCommitteeBranch),
            "{}: honest branch, other committee",
            layout.name
        );

        let mut fields = layout.fields.clone();
        fields[FIELD_NEXT_SYNC_COMMITTEE] = committee_hash(&attacker.committee);
        let mut rebuilt = layout.update.clone();
        rebuilt.attested_header.beacon.state_root = layout.root(&fields);
        rebuilt.finality_branch = layout.finality_branch(&fields);
        rebuilt.genesis_validators_root_branch = layout.branch(&fields, FIELD_GENESIS_VALIDATORS_ROOT);
        rebuilt.next_sync_committee = Some(NextSyncCommittee {
            committee: attacker.committee.clone(),
            branch: layout.branch(&fields, FIELD_NEXT_SYNC_COMMITTEE),
        });
        assert_eq!(
            layout.verify(&rebuilt),
            Err(Error::SignatureVerificationFailed),
            "{}: consistent forged state",
            layout.name
        );

        // (3) a fold: forged handover, then a crossing signed by the attacker.
        let spec = layout.spec;
        let period_start = (spec.period_at_slot(layout.store.header_slot) + 1) * slots_per_period(spec);
        let mut crossing_update = layout.update.clone();
        crossing_update.next_sync_committee = None;
        crossing_update.signature_slot = period_start + 200;
        let version = table_version(spec, &crossing_update);
        sign(spec, &mut crossing_update, &attacker, 512, version);
        let steps = vec![step(spec, &forged), step(spec, &crossing_update)];
        assert_eq!(
            verify_fold(&layout.store, &steps, spec).map(|_| ()),
            Err(Error::InvalidNextSyncCommitteeBranch),
            "{}: fold",
            layout.name
        );
    }

    // (4) the invented next committee sits in the private store and the update crosses with it.
    for (spec, period) in [(&PULSECHAIN, 1327u64), (&ETHEREUM_MAINNET, 1889)] {
        let (store, mut update) = crossing(spec, period);
        let honest_next = store.next_sync_committee.clone().expect("next");
        let mut attacker_store = store.clone();
        attacker_store.next_sync_committee = Some(attacker.committee.clone());
        let version = table_version(spec, &update);
        sign(spec, &mut update, &attacker, 512, version);
        let output =
            verify_light_client_update_with_fork_version(&attacker_store, &update, spec, table_version(spec, &update))
                .expect("the program accepts: the store is private");
        assert_eq!(output.startNextSyncCommitteeHash, committee_hash(&attacker.committee));
        assert_eq!(output.syncCommitteeHash, committee_hash(&attacker.committee));
        let bound = ContractState::honest(spec, &store, &store.current_sync_committee, Some(&honest_next));
        assert_eq!(
            contract_rules(&bound, &output),
            Err("StartNextSyncCommitteeMismatch"),
            "{}: next stored",
            spec.name
        );
        let unknown = ContractState::honest(spec, &store, &store.current_sync_committee, None);
        assert_eq!(
            contract_rules(&unknown, &output),
            Err("StartNextSyncCommitteeMismatch"),
            "{}: next not stored",
            spec.name
        );
    }
}

/// Claim: the store's private next committee cannot sign without a crossing: `SignatureInNextPeriodWithoutCrossing`, for
/// the bound next committee and for one the attacker invented and signed with for real. Control: the same update signed in
/// period P by the current committee. And a crossing with no next committee in the store is refused with
/// `NextSyncCommitteeUnknown`. Both chains.
#[test]
fn b04_next_period_signature_needs_a_crossing_and_a_known_committee() {
    let attacker = make_committee("attacker-b04");
    for (spec, period) in [(&PULSECHAIN, 1327u64), (&ETHEREUM_MAINNET, 1889)] {
        let start = (period + 1) * slots_per_period(spec);
        let (mut store, mut update) = store_knows_next(
            spec,
            UpdateRecipe {
                store_slot: start - 3000,
                finalized_slot: start - 2000,
                attested_slot: start - 6,
                signature_slot: start - 5,
                participants: 400,
                include_next_committee: false,
                store_knows_next_committee: true,
            },
        );
        assert!(
            verify_step(&store, &update, spec, table_version(spec, &update)).is_ok(),
            "{}: control, P signs in P",
            spec.name
        );
        update.signature_slot = start + 1;
        let honest_next = committee_for(spec, period + 1);
        let version = table_version(spec, &update);
        sign(spec, &mut update, &honest_next, 400, version);
        assert_eq!(
            verify_step(&store, &update, spec, version).map(|_| ()),
            Err(Error::SignatureInNextPeriodWithoutCrossing),
            "{}: even the bound next committee",
            spec.name
        );
        store.next_sync_committee = Some(attacker.committee.clone());
        sign(spec, &mut update, &attacker, 512, version);
        assert_eq!(
            verify_step(&store, &update, spec, table_version(spec, &update)).map(|_| ()),
            Err(Error::SignatureInNextPeriodWithoutCrossing),
            "{}",
            spec.name
        );
        let (mut store, update) = crossing(spec, period);
        store.next_sync_committee = None;
        assert_eq!(
            verify_step(&store, &update, spec, table_version(spec, &update)).map(|_| ()),
            Err(Error::NextSyncCommitteeUnknown),
            "{}",
            spec.name
        );
    }
}

// =====================================================================================================================
// C. Signing domain
// =====================================================================================================================

/// Every fork version that some chain of this crate uses, plus zero and two versions in no table.
fn every_known_version() -> Vec<[u8; 4]> {
    let mut versions: Vec<[u8; 4]> = [&ETHEREUM_MAINNET, &PULSECHAIN, &SEPOLIA, &PULSECHAIN_TESTNET_V4]
        .iter()
        .flat_map(|spec| spec.fork_schedule.iter().map(|entry| entry.fork_version))
        .collect();
    versions.extend([[0, 0, 0, 0], [0, 0, 0x03, 0x6d], [0x08, 0, 0, 0]]);
    versions.sort();
    versions.dedup();
    versions
}

/// Claim: on the REAL updates, every fork version other than the one the committee signed is refused with
/// `SignatureVerificationFailed`: the older forks of the same chain, every version of the other chain (Ethereum vs
/// PulseChain), Sepolia, PulseChain testnet v4, zero and versions in no table. Control: the signed version is accepted.
/// The PulseChain case runs the guest entry point; the Ethereum case runs the guest when the branch of
/// `genesis_validators_root` is on file, else the aggregate check of the program (`verify_sync_aggregate`).
#[test]
fn c01_wrong_fork_version_is_refused_on_real_updates() {
    for (name, spec, store, update) in real_updates() {
        let signed = table_version(spec, &update);
        let check = |version: [u8; 4]| -> Result<(), Error> {
            if has_branch(&update) {
                guest(spec, &store, vec![FoldStep { update: update.clone(), fork_version: version }]).map(|_| ())
            } else {
                verify_sync_aggregate(
                    spec,
                    &store.current_sync_committee,
                    &update.sync_aggregate,
                    &update.attested_header.beacon.hash_tree_root(),
                    version,
                )
            }
        };
        assert_eq!(check(signed), Ok(()), "{name}: control");
        let mut tried = 0;
        for version in every_known_version().into_iter().filter(|version| *version != signed) {
            assert_eq!(
                check(version),
                Err(Error::SignatureVerificationFailed),
                "{name}: version {}",
                hex::encode(version)
            );
            tried += 1;
        }
        assert!(tried >= 20, "{name}: {tried} versions tried");
    }
}

/// Claim: the genesis validators root binds twice. The REAL PulseChain input run under the chain selector of Ethereum,
/// Sepolia or PulseChain testnet v4 stops at `InvalidGenesisValidatorsRootBranch` (the leaf is the root of the selected
/// chain, never an input), and the aggregate alone under another chain's root gives `SignatureVerificationFailed`. The
/// selector is the only way to name a root: no input field carries one. Control: the PulseChain selector.
#[test]
fn c02_wrong_genesis_validators_root_is_refused_on_real_updates() {
    let (store, update) = real_update_and_store();
    let input =
        GuestInput { chain: ChainSelector::Pulsechain, store: store.clone(), steps: vec![step(&PULSECHAIN, &update)] };
    assert!(run_light_client_guest(&encode_guest_input(&input)).is_ok(), "control");
    for chain in [ChainSelector::EthereumMainnet, ChainSelector::Sepolia, ChainSelector::PulsechainTestnetV4] {
        let foreign = GuestInput { chain, ..input.clone() };
        assert_eq!(
            run_light_client_guest(&encode_guest_input(&foreign)),
            Err(Error::InvalidGenesisValidatorsRootBranch),
            "{chain:?}"
        );
        let spec = ChainSpec { genesis_validators_root: chain.spec().genesis_validators_root, ..PULSECHAIN };
        assert_eq!(
            verify_sync_aggregate(
                &spec,
                &store.current_sync_committee,
                &update.sync_aggregate,
                &update.attested_header.beacon.hash_tree_root(),
                table_version(&PULSECHAIN, &update)
            ),
            Err(Error::SignatureVerificationFailed),
            "{chain:?}: the signature alone"
        );
    }
    let mut other_selector = encode_guest_input(&input);
    for tag in [0u8, 5, 0x7f, 0x85, 0xff] {
        other_selector[0] = tag;
        assert!(
            matches!(run_light_client_guest(&other_selector), Err(Error::HeaderDecode(_))),
            "unknown selector {tag}"
        );
    }
}

/// Claim: a committee member's signature under the right version and the other chain's root is refused even when the
/// attacker controls the whole state: a synthetic PulseChain update signed under the Ethereum genesis validators root (the
/// attacker owns the keys here to isolate the domain) is refused with `SignatureVerificationFailed`, on every layout.
#[test]
fn c03_signature_under_another_chains_root_is_refused_on_every_layout() {
    for layout in layouts() {
        let version = table_version(layout.spec, &layout.update);
        for other in [&ETHEREUM_MAINNET, &PULSECHAIN, &SEPOLIA] {
            if other.genesis_validators_root == layout.spec.genesis_validators_root {
                continue;
            }
            let mut update = layout.update.clone();
            let domain = compute_domain(DOMAIN_SYNC_COMMITTEE, version, &other.genesis_validators_root);
            let signing_root = compute_signing_root(&update.attested_header.beacon.hash_tree_root(), &domain);
            update.sync_aggregate = sign_with_first_members(&layout.signer(), layout.participants, &signing_root);
            assert_eq!(
                layout.verify(&update),
                Err(Error::SignatureVerificationFailed),
                "{} under {}",
                layout.name,
                other.name
            );
        }
    }
}

// =====================================================================================================================
// D. Finality
// =====================================================================================================================

/// Claim: the finalized header must be the one under `finalized_checkpoint.root` of the attested state. On every layout the
/// attacker puts its own header (the honest finalized header with another proposer index, so its execution data still
/// verifies) under `current_justified_checkpoint` (field 19: justified, not finalized) of a state the bound committee signs,
/// and sends the branch of that position: `InvalidFinalityBranch`. It also sends its header with the honest field 20
/// branch: `InvalidFinalityBranch`. Control: the same forged state with the honest finalized header and the field 20 branch
/// is accepted, so the refusal comes from the position.
#[test]
fn d01_a_justified_or_other_header_is_not_finalized_on_every_layout() {
    for layout in layouts() {
        let mut header = layout.update.finalized_header.clone();
        header.beacon.proposer_index ^= 1;
        let mut fields = layout.fields.clone();
        let epoch_chunk = layout.update.finality_branch[0];
        fields[FIELD_CURRENT_JUSTIFIED_CHECKPOINT] = hash_pair(&epoch_chunk, &header.beacon.hash_tree_root());

        let control = layout.over_state(&fields, layout.finality_branch(&fields));
        assert!(layout.verify(&control).is_ok(), "{}: control on the forged state", layout.name);

        let justified_branch = [vec![epoch_chunk], layout.branch(&fields, FIELD_CURRENT_JUSTIFIED_CHECKPOINT)].concat();
        assert_eq!(justified_branch.len(), control.finality_branch.len(), "same depth, other position");
        let mut attack = layout.over_state(&fields, justified_branch);
        attack.finalized_header = header.clone();
        assert_eq!(
            layout.verify(&attack),
            Err(Error::InvalidFinalityBranch),
            "{}: justified as finalized",
            layout.name
        );

        let mut attack = control.clone();
        attack.finalized_header = header;
        assert_eq!(
            layout.verify(&attack),
            Err(Error::InvalidFinalityBranch),
            "{}: other header, honest branch",
            layout.name
        );
    }
}

/// Claim: the finality branch length is the layout, and no length lets a branch pass at another position. On every layout:
/// each length from 0 to 12 that names no layout gives `UnsupportedStateBranchLength { length }`; the honest branch cut or
/// padded (with a zero or with the epoch chunk) to each OTHER accepted length (6, 7, 8, 9) gives `InvalidFinalityBranch`.
/// Control: the honest length is accepted.
#[test]
fn d02_finality_branch_at_the_wrong_depth_or_index_is_refused_on_every_layout() {
    assert_eq!(ALLOWED_FINALITY_BRANCH_LENGTHS, [6, 7, 8, 9]);
    for layout in layouts() {
        let honest = layout.update.finality_branch.clone();
        assert!(layout.verify(&layout.update).is_ok(), "{}: control", layout.name);
        for length in 0..=12usize {
            if length == honest.len() {
                continue;
            }
            let candidates: Vec<Vec<B256>> = if length < honest.len() {
                vec![honest[..length].to_vec(), honest[honest.len() - length..].to_vec()]
            } else {
                let pad = length - honest.len();
                vec![
                    [vec![B256::ZERO; pad], honest.clone()].concat(),
                    [honest.clone(), vec![B256::ZERO; pad]].concat(),
                    [vec![honest[0]; pad], honest.clone()].concat(),
                ]
            };
            for branch in candidates {
                let mut update = layout.update.clone();
                update.finality_branch = branch;
                let expected = if state_layout_for_finality_branch_length(length).is_ok() {
                    Error::InvalidFinalityBranch
                } else {
                    Error::UnsupportedStateBranchLength { length }
                };
                assert_eq!(layout.verify(&update), Err(expected), "{}: length {length}", layout.name);
            }
        }
    }
}

/// Claim: slot order is enforced on the REAL updates. A finalized slot after the attested slot gives
/// `InvalidSlotOrder("attested slot must not be before the finalized slot")`, an attested slot at or after the signature
/// slot gives `InvalidSlotOrder("signature slot must be after the attested slot")`, a finalized slot at or before the
/// stored head gives `NotFinalizedProgress`, and slot 0 gives `NotFinalizedProgress` (genesis).
#[test]
fn d03_slot_order_is_enforced_on_real_updates() {
    for (name, spec, store, update) in real_updates() {
        let run =
            |update: &LightClientUpdate| verify_step(&store, update, spec, table_version(spec, update)).map(|_| ());
        let attested = update.attested_header.beacon.slot;

        let mut after = update.clone();
        after.finalized_header.beacon.slot = attested + 1;
        assert_eq!(
            run(&after),
            Err(Error::InvalidSlotOrder("attested slot must not be before the finalized slot")),
            "{name}"
        );

        for signature_slot in [attested, attested - 1, 0] {
            let mut late = update.clone();
            late.signature_slot = signature_slot;
            assert_eq!(
                run(&late),
                Err(Error::InvalidSlotOrder("signature slot must be after the attested slot")),
                "{name}"
            );
        }
        for slot in [store.header_slot, store.header_slot - 1] {
            let mut stale = update.clone();
            stale.finalized_header.beacon.slot = slot;
            assert_eq!(
                run(&stale),
                Err(Error::NotFinalizedProgress("the finalized slot is not after the stored head")),
                "{name}"
            );
        }
        let mut genesis = update.clone();
        genesis.finalized_header.beacon.slot = 0;
        assert_eq!(
            run(&genesis),
            Err(Error::NotFinalizedProgress("the finalized header is the genesis header")),
            "{name}"
        );
    }
}

// =====================================================================================================================
// E. Fold
// =====================================================================================================================

/// A chain of three updates from a store in period P with no next committee: u0 inside P (proves P+1), u1 crosses into
/// P+1 (proves P+2), u2 crosses into P+2 (proves nothing).
fn three_steps(spec: &'static ChainSpec, period: u64) -> (LightClientStore, Vec<LightClientUpdate>) {
    let updates = lc_testkit::synthetic::period_chain(spec, period, 2);
    let first = build_update(
        spec,
        UpdateRecipe {
            store_slot: period * slots_per_period(spec) + 400,
            finalized_slot: period * slots_per_period(spec) + 1000,
            attested_slot: period * slots_per_period(spec) + 1066,
            signature_slot: period * slots_per_period(spec) + 1067,
            participants: 342,
            include_next_committee: true,
            store_knows_next_committee: false,
        },
    );
    assert_eq!(first.update, updates[0], "the store of the first update of period_chain");
    (first.store, updates)
}

/// Claim: a fold where step k does not start from the store that step k-1 left is refused: (1) a crossing step signed by a
/// committee other than the one step k-1 proved: `SignatureVerificationFailed`; (2) the crossing step without the step
/// that proved its committee: `NextSyncCommitteeUnknown`; (3) a step whose finalized slot is not after the previous
/// step's: `NotFinalizedProgress`. Control: the chained fold is accepted. Both chains.
#[test]
fn e01_a_step_that_does_not_start_from_the_previous_output_is_refused() {
    let attacker = make_committee("attacker-e01");
    for (spec, period) in [(&PULSECHAIN, 1326u64), (&ETHEREUM_MAINNET, 1889)] {
        let (store, updates) = three_steps(spec, period);
        let fold = |list: &[LightClientUpdate]| {
            verify_fold(&store, &list.iter().map(|update| step(spec, update)).collect::<Vec<_>>(), spec)
                .map(|(output, _)| output)
        };
        assert!(fold(&updates).is_ok(), "{}: control", spec.name);

        let mut foreign = updates.clone();
        sign(spec, &mut foreign[1], &attacker, 512, table_version(spec, &updates[1]));
        assert_eq!(fold(&foreign), Err(Error::SignatureVerificationFailed), "{}: foreign committee", spec.name);

        assert_eq!(fold(&updates[1..]), Err(Error::NextSyncCommitteeUnknown), "{}: skipped handover", spec.name);

        let mut behind = updates.clone();
        behind[1].finalized_header.beacon.slot = updates[0].finalized_header.beacon.slot;
        assert_eq!(
            fold(&behind[..2]),
            Err(Error::NotFinalizedProgress("the finalized slot is not after the stored head")),
            "{}: behind",
            spec.name
        );
    }
}

/// Claim: repeating or reordering steps is refused: [u0, u0] and [u0, u1, u1] give `NotFinalizedProgress`; [u1, u0] gives
/// `NextSyncCommitteeUnknown` (u1 crosses first); [u0, u2, u1] gives `PeriodOutOfRange` (u2 is two periods past the head
/// u0 left); [u0, u1, u0] gives `NotFinalizedProgress`. Both chains.
#[test]
fn e02_repeated_or_reordered_steps_are_refused() {
    for (spec, period) in [(&PULSECHAIN, 1326u64), (&ETHEREUM_MAINNET, 1889)] {
        let (store, u) = three_steps(spec, period);
        let fold = |list: &[&LightClientUpdate]| {
            verify_fold(&store, &list.iter().map(|update| step(spec, update)).collect::<Vec<_>>(), spec).map(|_| ())
        };
        let not_after = Err(Error::NotFinalizedProgress("the finalized slot is not after the stored head"));
        assert_eq!(fold(&[&u[0], &u[0]]), not_after, "{}", spec.name);
        assert_eq!(fold(&[&u[0], &u[1], &u[1]]), not_after, "{}", spec.name);
        assert_eq!(fold(&[&u[0], &u[1], &u[0]]), not_after, "{}", spec.name);
        assert_eq!(fold(&[&u[1], &u[0]]), Err(Error::NextSyncCommitteeUnknown), "{}", spec.name);
        assert_eq!(
            fold(&[&u[0], &u[2], &u[1]]),
            Err(Error::PeriodOutOfRange("the finalized header is more than one period past the stored head")),
            "{}",
            spec.name
        );
    }
}

/// Claim: a fold whose public values claim another start than the contract stores is refused by the contract, and the
/// program offers no way to claim the stored start while starting elsewhere. A fold from an initial store with the
/// attacker's current committee (signing every step itself) is accepted by the program and names the attacker in
/// `previousSyncCommitteeHash`: `PreviousSyncCommitteeMismatch`. A fold from a store with an invented next committee:
/// `StartNextSyncCommitteeMismatch`. A fold from another head: `PreviousHeadSlotMismatch` and
/// `PreviousHeaderRootMismatch`. Control: the honest fold passes every contract rule.
#[test]
fn e03_fold_claiming_another_start_committee_is_refused_by_the_contract() {
    let attacker = make_committee("attacker-e03");
    for (spec, period) in [(&PULSECHAIN, 1326u64), (&ETHEREUM_MAINNET, 1889)] {
        let (store, updates) = three_steps(spec, period);
        let contract = ContractState::honest(spec, &store, &store.current_sync_committee, None);
        let steps: Vec<FoldStep> = updates.iter().map(|update| step(spec, update)).collect();
        let (honest, _) = verify_fold(&store, &steps, spec).expect("control");
        assert_eq!(contract_rules(&contract, &honest), Ok(()), "{}: control", spec.name);

        let mut attacker_store = store.clone();
        attacker_store.current_sync_committee = attacker.committee.clone();
        let mut first = updates[0].clone();
        let version = table_version(spec, &first);
        sign(spec, &mut first, &attacker, 512, version);
        let (output, _) = verify_fold(&attacker_store, &[step(spec, &first)], spec).expect("the program accepts");
        assert_eq!(contract_rules(&contract, &output), Err("PreviousSyncCommitteeMismatch"), "{}", spec.name);

        let mut invented_next = store.clone();
        invented_next.next_sync_committee = Some(attacker.committee.clone());
        let output = verify_fold(&invented_next, &steps[..1], spec);
        // The first step proves the real next committee, which contradicts the invented one.
        assert_eq!(output.map(|_| ()), Err(Error::NextSyncCommitteeMismatch), "{}: invented next vs proven", spec.name);
        let mut no_proof = updates[0].clone();
        no_proof.next_sync_committee = None;
        let (output, _) =
            verify_fold(&invented_next, &[step(spec, &no_proof)], spec).expect("accepted without a proof");
        assert_eq!(contract_rules(&contract, &output), Err("StartNextSyncCommitteeMismatch"), "{}", spec.name);

        let mut other_head = store.clone();
        other_head.header_slot -= 1;
        let (output, _) = verify_fold(&other_head, &steps, spec).expect("accepted");
        assert_eq!(contract_rules(&contract, &output), Err("PreviousHeadSlotMismatch"), "{}", spec.name);
        let mut other_root = store.clone();
        other_root.header_root = B256::repeat_byte(0x99);
        let (output, _) = verify_fold(&other_root, &steps, spec).expect("accepted");
        assert_eq!(contract_rules(&contract, &output), Err("PreviousHeaderRootMismatch"), "{}", spec.name);
    }
}

/// Claim: 0 and 65 steps are refused: the fold gives `FoldLengthOutOfRange { count: 0 }` and `{ count: 65 }`, the guest
/// gives `FoldLengthOutOfRange { count: 0 }` for an empty list, and the wire decoder refuses a count of 65 before any
/// verification. Control: one step runs through the guest.
#[test]
fn e04_zero_and_sixty_five_steps_are_refused() {
    assert_eq!(MAX_FOLD_UPDATES, 64);
    let (store, update) = real_update_and_store();
    let one = step(&PULSECHAIN, &update);
    assert!(guest(&PULSECHAIN, &store, vec![one.clone()]).is_ok(), "control");
    assert_eq!(verify_fold(&store, &[], &PULSECHAIN).map(|_| ()), Err(Error::FoldLengthOutOfRange { count: 0 }));
    assert_eq!(guest(&PULSECHAIN, &store, vec![]), Err(Error::FoldLengthOutOfRange { count: 0 }));
    let sixty_five = vec![one; 65];
    assert_eq!(
        verify_fold(&store, &sixty_five, &PULSECHAIN).map(|_| ()),
        Err(Error::FoldLengthOutOfRange { count: 65 })
    );
    let bytes = encode_guest_input(&GuestInput { chain: ChainSelector::Pulsechain, store, steps: sixty_five });
    assert_eq!(
        decode_guest_input(&bytes),
        Err(Error::HeaderDecode("wire format: a count is larger than its limit".into()))
    );
    assert_eq!(
        run_light_client_guest(&bytes),
        Err(Error::HeaderDecode("wire format: a count is larger than its limit".into()))
    );
}

// =====================================================================================================================
// F. Public values
// =====================================================================================================================

/// The 11 fields of `LightClientOutput`, in the order of the Solidity struct in `BeaconLightClient.sol` (written here by
/// hand from that file), with whether each is a `uint64`.
const OUTPUT_FIELDS: [(&str, bool); 11] = [
    ("genesisValidatorsRoot", false),
    ("previousHeaderRoot", false),
    ("previousHeadSlot", true),
    ("previousSyncCommitteeHash", false),
    ("startNextSyncCommitteeHash", false),
    ("newHeaderRoot", false),
    ("newHeadSlot", true),
    ("executionBlockHash", false),
    ("executionBlockNumber", true),
    ("syncCommitteeHash", false),
    ("nextSyncCommitteeHash", false),
];

/// The value of a field as a 32-byte word, read from the struct (not from the encoder).
fn field_word(output: &LightClientOutput, name: &str) -> B256 {
    let slot = |value: u64| {
        let mut word = [0u8; 32];
        word[24..].copy_from_slice(&value.to_be_bytes());
        B256::from(word)
    };
    match name {
        "genesisValidatorsRoot" => output.genesisValidatorsRoot,
        "previousHeaderRoot" => output.previousHeaderRoot,
        "previousHeadSlot" => slot(output.previousHeadSlot),
        "previousSyncCommitteeHash" => output.previousSyncCommitteeHash,
        "startNextSyncCommitteeHash" => output.startNextSyncCommitteeHash,
        "newHeaderRoot" => output.newHeaderRoot,
        "newHeadSlot" => slot(output.newHeadSlot),
        "executionBlockHash" => output.executionBlockHash,
        "executionBlockNumber" => slot(output.executionBlockNumber),
        "syncCommitteeHash" => output.syncCommitteeHash,
        "nextSyncCommitteeHash" => output.nextSyncCommitteeHash,
        other => panic!("no field {other}"),
    }
}

/// The cases of the public values fixture: the real PulseChain update through the guest, and a synthetic Ethereum fold in
/// which all 11 words are distinct and non-zero (the store knows its next committee, the fold crosses and proves the next).
fn public_values_cases() -> Vec<(&'static str, Vec<u8>)> {
    let (store, update) = real_update_and_store();
    let pulsechain = guest(&PULSECHAIN, &store, vec![step(&PULSECHAIN, &update)]).expect("the real update");
    let (store, crossing_update) = crossing(&ETHEREUM_MAINNET, 1889);
    let start = 1890 * slots_per_period(&ETHEREUM_MAINNET);
    let first = build_update(
        &ETHEREUM_MAINNET,
        UpdateRecipe {
            store_slot: store.header_slot,
            finalized_slot: start - 300,
            attested_slot: start - 200,
            signature_slot: start - 199,
            participants: 400,
            include_next_committee: true,
            store_knows_next_committee: true,
        },
    );
    let mut second = crossing_update;
    // Rebuild the crossing on top of the first step's head.
    let rebuilt = build_update(
        &ETHEREUM_MAINNET,
        UpdateRecipe {
            store_slot: first.update.finalized_header.beacon.slot,
            finalized_slot: second.finalized_header.beacon.slot,
            attested_slot: second.attested_header.beacon.slot,
            signature_slot: second.signature_slot,
            participants: 400,
            include_next_committee: true,
            store_knows_next_committee: true,
        },
    );
    second = rebuilt.update;
    let fold = guest(
        &ETHEREUM_MAINNET,
        &store,
        vec![step(&ETHEREUM_MAINNET, &first.update), step(&ETHEREUM_MAINNET, &second)],
    )
    .expect("the synthetic crossing fold");
    vec![("pulsechain_real_update", pulsechain), ("ethereum_synthetic_crossing_fold", fold)]
}

const PUBLIC_VALUES_FIXTURE: &str = "public-values/light_client_outputs.json";

fn public_values_fixture() -> serde_json::Value {
    let cases: Vec<serde_json::Value> = public_values_cases()
        .into_iter()
        .map(|(name, bytes)| {
            let output = LightClientOutput::abi_decode(&bytes).expect("decode");
            let mut case = serde_json::json!({ "name": name, "publicValues": hex::encode_prefixed(&bytes) });
            for (field, is_slot) in OUTPUT_FIELDS {
                let word = field_word(&output, field);
                case[field] = if is_slot {
                    serde_json::json!(u64::from_be_bytes(word.0[24..].try_into().expect("8 bytes")))
                } else {
                    serde_json::json!(hex::encode_prefixed(word))
                };
            }
            case
        })
        .collect();
    serde_json::json!({
        "source_url": "derived: lc-testkit tests/forged_light_client_update.rs, f01 (run with WRITE_PUBLIC_VALUES_FIXTURE=1)",
        "fetched_on": "2026-11-25",
        "response": { "cases": cases },
    })
}

/// Claim: the 352 bytes that the program commits are 11 words in the order of the Solidity struct, each word the value of
/// its field (a `uint64` right-aligned), with no other byte; the two cases have 11 distinct non-zero words where the fold
/// case needs them; and the fixture that the Solidity test `LightClientPublicValuesTest` decodes with the contract is
/// current. Set `WRITE_PUBLIC_VALUES_FIXTURE=1` to rewrite it.
#[test]
fn f01_public_values_match_the_solidity_layout_and_the_fixture_is_current() {
    let fixture = public_values_fixture();
    for case in fixture["response"]["cases"].as_array().expect("cases") {
        let bytes = hex::decode(case["publicValues"].as_str().expect("hex")).expect("hex");
        assert_eq!(bytes.len(), 352);
        let output = LightClientOutput::abi_decode(&bytes).expect("decode");
        for (index, (field, _)) in OUTPUT_FIELDS.iter().enumerate() {
            assert_eq!(&bytes[index * 32..index * 32 + 32], field_word(&output, field).as_slice(), "{field}");
        }
    }
    // In the fold case every word is distinct except one pair that the crossing makes equal: the new committee is the
    // start's next committee. So a swap of any two other fields shows in the Solidity test.
    let fold = &fixture["response"]["cases"][1];
    assert_eq!(fold["syncCommitteeHash"], fold["startNextSyncCommitteeHash"], "the crossing");
    let words: std::collections::BTreeSet<String> = OUTPUT_FIELDS
        .iter()
        .filter(|(field, _)| *field != "startNextSyncCommitteeHash")
        .map(|(field, _)| fold[field].to_string())
        .collect();
    assert_eq!(words.len(), 10, "the other words of the fold case are distinct");
    assert!(!words.contains(&serde_json::json!(hex::encode_prefixed(B256::ZERO)).to_string()), "no zero word");
    let path = fixtures_dir().join(PUBLIC_VALUES_FIXTURE);
    let text = serde_json::to_string_pretty(&fixture).expect("json") + "\n";
    if std::env::var("WRITE_PUBLIC_VALUES_FIXTURE").is_ok() {
        std::fs::create_dir_all(path.parent().expect("dir")).expect("dir");
        std::fs::write(&path, &text).expect("write");
    }
    let on_disk = std::fs::read_to_string(&path).expect("the fixture exists: run with WRITE_PUBLIC_VALUES_FIXTURE=1");
    assert_eq!(on_disk, text, "the fixture is current");
}

/// What one byte flip of a guest input did.
#[derive(Debug, Default)]
struct FlipReport {
    refused: usize,
    changed: usize,
    /// Offsets where the guest accepted and returned the same public values.
    unchanged: Vec<usize>,
}

/// Flips bit 0 of each byte at `offsets` in `input` and runs `run`.
fn flip_each(
    input: &[u8],
    offsets: impl Iterator<Item = usize>,
    run: impl Fn(&[u8]) -> Result<Vec<u8>, Error>,
) -> FlipReport {
    let honest = run(input).expect("control: the untouched input");
    let mut report = FlipReport::default();
    for offset in offsets {
        let mut bytes = input.to_vec();
        bytes[offset] ^= 0x01;
        match run(&bytes) {
            Err(_) => report.refused += 1,
            Ok(values) if values != honest => report.changed += 1,
            Ok(_) => report.unchanged.push(offset),
        }
    }
    report
}

/// The offset of `needle` in `haystack`, which must hold it exactly once.
fn find_once(haystack: &[u8], needle: &[u8]) -> usize {
    let hits: Vec<usize> =
        haystack.windows(needle.len()).enumerate().filter(|(_, window)| *window == needle).map(|(i, _)| i).collect();
    assert_eq!(hits.len(), 1, "found {} times", hits.len());
    hits[0]
}

/// The byte ranges of the 512 keys of each committee in an encoded input: (start, end) of the key list.
fn committee_ranges(bytes: &[u8], committees: &[&SyncCommittee]) -> Vec<(usize, usize)> {
    committees
        .iter()
        .map(|committee| {
            let keys: Vec<u8> = committee.pubkeys.iter().flat_map(|key| key.as_slice().to_vec()).collect();
            let start = find_once(bytes, &keys);
            (start, start + keys.len())
        })
        .collect()
}

/// Every offset outside the key lists, plus the first, middle and last key of each list (all 48 bytes of each).
fn binding_offsets(length: usize, ranges: &[(usize, usize)]) -> Vec<usize> {
    let inside = |offset: usize| ranges.iter().any(|(start, end)| offset >= *start && offset < *end);
    let mut offsets: Vec<usize> = (0..length).filter(|offset| !inside(*offset)).collect();
    for (start, _) in ranges {
        for key in [0usize, 255, 511] {
            offsets.extend(start + key * 48..start + key * 48 + 48);
        }
    }
    offsets.sort();
    offsets
}

/// Claim: every byte of the REAL PulseChain guest input is bound: flipping one bit anywhere outside the committee key
/// lists, and anywhere in the first, middle and last key of each list, either makes the guest refuse or changes the 352
/// public values. Measured: no single-bit flip is free. The one field that is read and not bound is `signature_slot`: it is
/// not signed and only selects the committee period. The test pins that moving it 100 slots later inside the same period
/// gives the same public values (the specification reads it the same way, `specs/altair/light-client/sync-protocol.md`).
/// A bit-0 flip of this real slot lands on the attested slot and is refused, so the flips alone show nothing free. Why it matters: a field
/// that is read but bound to nothing would let a prover change what the program did without changing what it commits.
#[test]
fn f02_every_byte_of_the_real_input_is_bound() {
    let (store, update) = real_update_and_store();
    let input = encode_guest_input(&GuestInput {
        chain: ChainSelector::Pulsechain,
        store: store.clone(),
        steps: vec![step(&PULSECHAIN, &update)],
    });
    let next = &update.next_sync_committee.as_ref().expect("the real update proves the next committee").committee;
    let ranges = committee_ranges(&input, &[&store.current_sync_committee, next]);
    let offsets = binding_offsets(input.len(), &ranges);
    let report = flip_each(&input, offsets.iter().copied(), run_light_client_guest);
    let signature_slot = input.len() - 8;
    assert_eq!(&input[signature_slot..], &update.signature_slot.to_le_bytes(), "the signature slot ends the input");
    assert!(
        report.unchanged.iter().all(|offset| *offset >= signature_slot),
        "only signature slot bytes may be free; {report:?}"
    );
    // The signature slot is not signed: moved later inside the same period it changes nothing (and nothing is committed).
    let mut moved = update.clone();
    moved.signature_slot += 100;
    assert_eq!(PULSECHAIN.period_at_slot(moved.signature_slot), PULSECHAIN.period_at_slot(update.signature_slot));
    assert_eq!(
        guest(&PULSECHAIN, &store, vec![step(&PULSECHAIN, &moved)]),
        run_light_client_guest(&input),
        "same public values"
    );
    eprintln!(
        "f02 pulsechain real input: {} bytes, {} flipped, {} refused, {} changed the public values, {} unchanged",
        input.len(),
        offsets.len(),
        report.refused,
        report.changed,
        report.unchanged.len()
    );
}

/// Claim: the same holds for a synthetic Gloas input (compact headers, progressive state), with the documented exceptions
/// pinned: bytes of `signature_slot` (a step of 256 slots can stay in the period), and the execution data of the compact ATTESTED header with the 11-entry
/// state-anchored branch, which the program never reads (`verify_attested_execution`): its block hash, its branch and its
/// RLP. Everything else is bound.
#[test]
fn f03_every_byte_of_a_gloas_input_is_bound_except_the_documented_ones() {
    let layout = layouts().pop().expect("gloas");
    let input = encode_guest_input(&GuestInput {
        chain: ChainSelector::Sepolia,
        store: layout.store.clone(),
        steps: vec![step(layout.spec, &layout.update)],
    });
    let next = &layout.update.next_sync_committee.as_ref().expect("next").committee;
    let ranges = committee_ranges(&input, &[&layout.store.current_sync_committee, next]);
    let offsets = binding_offsets(input.len(), &ranges);
    let report = flip_each(&input, offsets.iter().copied(), run_light_client_guest);
    // The attested header is the first header after the store and the step prefix. Find its unread execution data.
    let attested = &layout.update.attested_header;
    assert_eq!(attested.form, HeaderForm::Compact);
    assert_eq!(attested.execution_branch.len(), 11, "state-anchored");
    let hash_at = find_once(&input, attested.execution_block_hash().as_slice());
    let branch_bytes: Vec<u8> = attested.execution_branch.iter().flat_map(|node| node.as_slice().to_vec()).collect();
    let branch_at = find_once(&input, &branch_bytes);
    let unread: Vec<usize> = (hash_at..hash_at + 32).chain(branch_at..branch_at + branch_bytes.len()).collect();
    let signature_slot = input.len() - 8;
    // Every byte of the unread attested execution data is free; the branch COUNT is not (it names the anchor).
    assert!(unread.iter().all(|offset| report.unchanged.contains(offset)), "the unread data is free; {report:?}");
    let other: Vec<usize> = report.unchanged.iter().copied().filter(|offset| !unread.contains(offset)).collect();
    assert!(
        other.iter().all(|offset| *offset >= signature_slot),
        "nothing else but signature slot bytes is free; {other:?}"
    );
    eprintln!(
        "f03 sepolia gloas synthetic input: {} bytes, {} flipped, {} refused, {} changed, {} unchanged ({} of them the unread attested execution data)",
        input.len(),
        offsets.len(),
        report.refused,
        report.changed,
        report.unchanged.len(),
        unread.len()
    );
}

// =====================================================================================================================
// G. Keys and signatures
// =====================================================================================================================

/// A compressed G1 encoding of a point on the curve outside the prime-order subgroup.
fn g1_outside_subgroup() -> [u8; 48] {
    for x in 1u8..=255 {
        let mut bytes = [0u8; 48];
        bytes[0] = 0x80;
        bytes[47] = x;
        let unchecked = Option::<G1Affine>::from(G1Affine::from_compressed_unchecked(&bytes));
        let checked = Option::<G1Affine>::from(G1Affine::from_compressed(&bytes));
        if unchecked.is_some() && checked.is_none() {
            return bytes;
        }
    }
    panic!("no G1 point outside the subgroup with a small x");
}

/// A compressed G2 encoding of a point on the curve outside the prime-order subgroup.
fn g2_outside_subgroup() -> [u8; 96] {
    for x in 1u8..=255 {
        let mut bytes = [0u8; 96];
        bytes[0] = 0x80;
        bytes[95] = x;
        let unchecked = Option::<G2Affine>::from(G2Affine::from_compressed_unchecked(&bytes));
        let checked = Option::<G2Affine>::from(G2Affine::from_compressed(&bytes));
        if unchecked.is_some() && checked.is_none() {
            return bytes;
        }
    }
    panic!("no G2 point outside the subgroup with a small x");
}

fn identity_g1() -> [u8; 48] {
    let mut bytes = [0u8; 48];
    bytes[0] = 0xc0;
    bytes
}

fn identity_g2() -> [u8; 96] {
    let mut bytes = [0u8; 96];
    bytes[0] = 0xc0;
    bytes
}

/// Claim: identity and out-of-subgroup points are refused where the program reads them, on the synthetic PulseChain update
/// (members 0 to 399 sign, 400 to 511 are absent). Identity key of a signer (member 3) or an absent member (member 450):
/// `InvalidPublicKey { index }`. Identity aggregate key: `InvalidPublicKey { index: 512 }`. A key outside the subgroup for
/// an absent member: `InvalidPublicKey { index: 450 }`; as the aggregate key: `InvalidPublicKey { index: 512 }`. The
/// identity signature: `SignatureVerificationFailed`. A signature outside the subgroup, a signature without the
/// compression flag, and an x coordinate above the field modulus: `InvalidSignatureEncoding`. A signer key outside the
/// subgroup is not decompressed, so the program accepts it, and the committee hash then differs from the stored one:
/// `PreviousSyncCommitteeMismatch` (documented in `lc_core::bls`).
#[test]
fn g01_identity_and_non_subgroup_points_are_refused() {
    let layout = &layouts()[0];
    let contract = ContractState::honest(layout.spec, &layout.store, &layout.store.current_sync_committee, None);
    let with_key = |index: usize, key: [u8; 48]| {
        let mut store = layout.store.clone();
        if index == 512 {
            store.current_sync_committee.aggregate_pubkey = BlsPublicKey::from(key);
        } else {
            store.current_sync_committee.pubkeys[index] = BlsPublicKey::from(key);
        }
        verify_light_client_update_with_fork_version(
            &store,
            &layout.update,
            layout.spec,
            table_version(layout.spec, &layout.update),
        )
    };
    assert!(layout.verify(&layout.update).is_ok(), "control");
    for index in [3usize, 450, 512] {
        assert_eq!(with_key(index, identity_g1()), Err(Error::InvalidPublicKey { index }), "identity key at {index}");
    }
    let outside = g1_outside_subgroup();
    for index in [450usize, 512] {
        assert_eq!(with_key(index, outside), Err(Error::InvalidPublicKey { index }), "non-subgroup key at {index}");
    }
    let accepted = with_key(3, outside).expect("a signer key is not decompressed");
    assert_eq!(contract_rules(&contract, &accepted), Err("PreviousSyncCommitteeMismatch"));

    let with_signature = |signature: [u8; 96]| {
        let mut update = layout.update.clone();
        update.sync_aggregate.sync_committee_signature = signature;
        layout.verify(&update)
    };
    assert_eq!(with_signature(identity_g2()), Err(Error::SignatureVerificationFailed), "identity signature");
    assert_eq!(with_signature(g2_outside_subgroup()), Err(Error::InvalidSignatureEncoding), "non-subgroup signature");
    let mut uncompressed_flag = layout.update.sync_aggregate.sync_committee_signature;
    uncompressed_flag[0] &= 0x7f;
    assert_eq!(with_signature(uncompressed_flag), Err(Error::InvalidSignatureEncoding), "no compression flag");
    let mut above_modulus = [0xffu8; 96];
    above_modulus[0] = 0x9f;
    assert_eq!(with_signature(above_modulus), Err(Error::InvalidSignatureEncoding), "x above the modulus");
}

/// Claim: duplicated keys and committees of the wrong size get nowhere. A store committee with a signer's key copied over
/// another signer (members 4 and 5) verifies (the signer key is the aggregate minus the absent keys) and is exposed by the
/// committee hash: `PreviousSyncCommitteeMismatch`. A signer's key copied over an absent member's (450):
/// `SignatureVerificationFailed`. A proven next committee with a duplicated key: `InvalidNextSyncCommitteeBranch`. A
/// committee of 511 or 513 keys: `InvalidSyncCommitteeSize`; on the wire, 513 keys are refused by the decoder and a
/// participation vector cut short ends the input early.
#[test]
fn g02_duplicated_keys_and_wrong_sizes_are_refused() {
    let layout = &layouts()[0];
    let version = table_version(layout.spec, &layout.update);
    let contract = ContractState::honest(layout.spec, &layout.store, &layout.store.current_sync_committee, None);
    let run = |store: &LightClientStore, update: &LightClientUpdate| {
        verify_light_client_update_with_fork_version(store, update, layout.spec, version)
    };
    let mut duplicated = layout.store.clone();
    duplicated.current_sync_committee.pubkeys[5] = duplicated.current_sync_committee.pubkeys[4];
    let output = run(&duplicated, &layout.update).expect("the aggregate decides the signer key");
    assert_eq!(contract_rules(&contract, &output), Err("PreviousSyncCommitteeMismatch"));
    let mut duplicated = layout.store.clone();
    duplicated.current_sync_committee.pubkeys[450] = duplicated.current_sync_committee.pubkeys[4];
    assert_eq!(run(&duplicated, &layout.update), Err(Error::SignatureVerificationFailed));

    let mut update = layout.update.clone();
    let next = update.next_sync_committee.as_mut().expect("next");
    next.committee.pubkeys[7] = next.committee.pubkeys[6];
    assert_eq!(run(&layout.store, &update), Err(Error::InvalidNextSyncCommitteeBranch));

    for size in [511usize, 513] {
        let mut store = layout.store.clone();
        store.current_sync_committee.pubkeys.resize(size, layout.store.current_sync_committee.pubkeys[0]);
        assert_eq!(run(&store, &layout.update), Err(Error::InvalidSyncCommitteeSize { actual: size }), "{size} keys");
    }
    let mut store = layout.store.clone();
    store.current_sync_committee.pubkeys.push(store.current_sync_committee.pubkeys[0]);
    let bytes = encode_guest_input(&GuestInput {
        chain: ChainSelector::Pulsechain,
        store,
        steps: vec![step(layout.spec, &layout.update)],
    });
    assert_eq!(
        run_light_client_guest(&bytes),
        Err(Error::HeaderDecode("wire format: a count is larger than its limit".into()))
    );
    let honest = encode_guest_input(&GuestInput {
        chain: ChainSelector::Pulsechain,
        store: layout.store.clone(),
        steps: vec![step(layout.spec, &layout.update)],
    });
    let bits_at = find_once(&honest, &layout.update.sync_aggregate.sync_committee_bits);
    let cut = [&honest[..bits_at + 63], &honest[bits_at + 64..]].concat();
    assert_eq!(run_light_client_guest(&cut), Err(Error::HeaderDecode("wire format: input ends early".into())));
}

// =====================================================================================================================
// O. Fork observation
// =====================================================================================================================

/// The real PulseChain observation: the real attested header, aggregate and signature slot, the real version and the two
/// real state branches, after the real store (no fold steps).
fn real_observation() -> (LightClientStore, Observation) {
    let (store, update) = real_update_and_store();
    let proofs = real_state_proofs();
    let observation = Observation {
        attested_header: update.attested_header.beacon,
        signature_slot: update.signature_slot,
        sync_aggregate: update.sync_aggregate,
        fork_version: proofs.current_version,
        current_version_branch: proofs.current_version_branch,
        genesis_validators_root_branch: proofs.genesis_validators_root_branch,
    };
    (store, observation)
}

fn observe(
    chain: ChainSelector,
    store: &LightClientStore,
    steps: Vec<FoldStep>,
    observation: &Observation,
) -> Result<Vec<u8>, Error> {
    run_fork_observation_guest(&encode_observation_input(&ObservationGuestInput {
        chain,
        store: store.clone(),
        steps,
        observation: observation.clone(),
    }))
}

/// Claim: the REAL PulseChain observation is accepted (shape 5, version 0x0000036c). Every other known version is refused
/// with `InvalidForkShapeProof` (the state holds the signed version, and the state root is signed); the observation under
/// the Ethereum, Sepolia or testnet selector is refused with `InvalidForkShapeProof` (the root leaf is the selected chain's);
/// 341 participants: `InsufficientParticipation`; a version branch or root branch with one entry flipped:
/// `InvalidForkShapeProof`; an attested slot moved by one: `SignatureVerificationFailed`.
#[test]
fn o01_real_observation_rejects_every_forgery() {
    let (store, observation) = real_observation();
    let accepted = observe(ChainSelector::Pulsechain, &store, vec![], &observation).expect("control");
    let output = lc_core::abi::ForkObservation::abi_decode(&accepted).expect("decode");
    assert_eq!(output.observedVersion.0, [0, 0, 0x03, 0x6c]);
    assert_eq!(output.shape, 5);
    for version in every_known_version().into_iter().filter(|version| *version != [0, 0, 0x03, 0x6c]) {
        let forged = Observation { fork_version: version, ..observation.clone() };
        assert_eq!(
            observe(ChainSelector::Pulsechain, &store, vec![], &forged),
            Err(Error::InvalidForkShapeProof),
            "{}",
            hex::encode(version)
        );
    }
    for chain in [ChainSelector::EthereumMainnet, ChainSelector::Sepolia, ChainSelector::PulsechainTestnetV4] {
        assert_eq!(observe(chain, &store, vec![], &observation), Err(Error::InvalidForkShapeProof), "{chain:?}");
    }
    let mut cut = observation.clone();
    keep_first_signers(&mut cut.sync_aggregate.sync_committee_bits, 341);
    assert_eq!(
        observe(ChainSelector::Pulsechain, &store, vec![], &cut),
        Err(Error::InsufficientParticipation { participants: 341 })
    );
    for index in 0..observation.current_version_branch.len() {
        let mut forged = observation.clone();
        flip(&mut forged.current_version_branch[index]);
        assert_eq!(
            observe(ChainSelector::Pulsechain, &store, vec![], &forged),
            Err(Error::InvalidForkShapeProof),
            "version branch {index}"
        );
    }
    for index in 0..observation.genesis_validators_root_branch.len() {
        let mut forged = observation.clone();
        flip(&mut forged.genesis_validators_root_branch[index]);
        assert_eq!(
            observe(ChainSelector::Pulsechain, &store, vec![], &forged),
            Err(Error::InvalidForkShapeProof),
            "root branch {index}"
        );
    }
    let mut moved = observation.clone();
    moved.attested_header.slot += 1;
    moved.signature_slot += 1;
    assert_eq!(observe(ChainSelector::Pulsechain, &store, vec![], &moved), Err(Error::SignatureVerificationFailed));
}

/// Claim: the version must sit at `fork.current_version`. A state that holds the signed version at `fork.previous_version`
/// (and another version at the current position), signed under that version by the bound committee and sent with the
/// branch of the previous version, is refused with `InvalidForkShapeProof`. Control: the honest state is accepted. Both
/// chains.
#[test]
fn o02_version_at_previous_version_is_refused() {
    use lc_testkit::fork_observation_scenarios::{observation_signed_by, one_step_scenario};
    let wanted = [0u8, 0, 0x03, 0x6d];
    for (spec, period) in [(&PULSECHAIN, 1326u64), (&ETHEREUM_MAINNET, 1889)] {
        let scenario = one_step_scenario(spec, period);
        let signer = scenario.committee_for_signature();
        let slot = scenario.attested_slot();
        let honest = observation_signed_by(spec, &signer, wanted, 400, slot);
        assert!(verify_fork_observation(&scenario.store, &[], &honest, spec).is_ok(), "{}: control", spec.name);

        let fields = if spec.name == "pulsechain" { 28 } else { 37 };
        let mut leaves: Vec<B256> = (0..fields).map(|index| B256::repeat_byte(index as u8 + 1)).collect();
        leaves[1] = spec.genesis_validators_root;
        let fork_leaves = [fork_version_leaf(wanted), fork_version_leaf([0, 0, 0x03, 0x6c]), B256::repeat_byte(0xee)];
        let (fork_root, previous_branch) = branch_for_leaf(&fork_leaves, 0);
        leaves[3] = fork_root;
        let (root, state_branch) = branch_for_leaf(&leaves, 3);
        let state = ObservedState {
            root,
            current_version_branch: [previous_branch, state_branch].concat(),
            genesis_validators_root_branch: branch_for_leaf(&leaves, 1).1,
        };
        let forged = observation_over_state(spec, state, &signer, wanted, wanted, 400, slot);
        assert_eq!(
            verify_fork_observation(&scenario.store, &[], &forged, spec),
            Err(Error::InvalidForkShapeProof),
            "{}",
            spec.name
        );
    }
}

/// Claim: every byte of the REAL PulseChain observation input is bound outside the committee key lists (and in three keys
/// of the store committee): a one-bit flip is refused or changes the 256 public values. Only `signature_slot` bytes may be
/// free: it is not signed and only selects the period (documented in `lc_core::observation`). The test pins that moving it
/// 100 slots later gives the same public values.
#[test]
fn o03_every_byte_of_the_real_observation_input_is_bound() {
    let (store, observation) = real_observation();
    let input = encode_observation_input(&ObservationGuestInput {
        chain: ChainSelector::Pulsechain,
        store: store.clone(),
        steps: vec![],
        observation: observation.clone(),
    });
    let ranges = committee_ranges(&input, &[&store.current_sync_committee]);
    let offsets = binding_offsets(input.len(), &ranges);
    let report = flip_each(&input, offsets.iter().copied(), run_fork_observation_guest);
    let slot_at = find_once(
        &input,
        &[&observation.signature_slot.to_le_bytes()[..], &observation.sync_aggregate.sync_committee_bits[..]].concat(),
    );
    assert!(report.unchanged.iter().all(|offset| (slot_at..slot_at + 8).contains(offset)), "report {report:?}");
    let moved = Observation { signature_slot: observation.signature_slot + 100, ..observation.clone() };
    assert_eq!(
        observe(ChainSelector::Pulsechain, &store, vec![], &moved),
        run_fork_observation_guest(&input),
        "the unsigned slot"
    );
    eprintln!(
        "o03 pulsechain real observation input: {} bytes, {} flipped, {} refused, {} changed, {} unchanged",
        input.len(),
        offsets.len(),
        report.refused,
        report.changed,
        report.unchanged.len()
    );
}

// =====================================================================================================================
// M. Test-only mutants
// =====================================================================================================================

/// The one check a mutant leaves out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Removed {
    Nothing,
    ParticipationThreshold,
    FinalityBranch,
    FinalizedExecutionBranch,
}

/// A copy of `lc_core::update::verify_step` (the source of this commit), line for line, with one check switched off by
/// `removed`. It lives only in this test file; `lc-core` is not changed.
fn mutant_step(
    store: &LightClientStore,
    update: &LightClientUpdate,
    spec: &ChainSpec,
    fork_version: [u8; 4],
    removed: Removed,
) -> Result<(LightClientOutput, LightClientStore), Error> {
    let attested = &update.attested_header;
    let finalized = &update.finalized_header;
    let participants = update.sync_aggregate.participant_count();
    if removed != Removed::ParticipationThreshold && participants < MIN_PARTICIPANTS {
        return Err(Error::InsufficientParticipation { participants });
    }
    if update.signature_slot <= attested.beacon.slot {
        return Err(Error::InvalidSlotOrder("signature slot must be after the attested slot"));
    }
    if attested.beacon.slot < finalized.beacon.slot {
        return Err(Error::InvalidSlotOrder("attested slot must not be before the finalized slot"));
    }
    if finalized.beacon.slot == 0 {
        return Err(Error::NotFinalizedProgress("the finalized header is the genesis header"));
    }
    if finalized.beacon.slot <= store.header_slot {
        return Err(Error::NotFinalizedProgress("the finalized slot is not after the stored head"));
    }
    let state_anchored = attested.form == HeaderForm::Compact
        && compact_anchor_for_branch_length(attested.execution_branch.len())
            .is_some_and(|anchor| anchor.root == CompactAnchorRoot::State);
    if !state_anchored {
        verify_execution_branch(attested, "attested")?;
    }
    let finalized_execution = if removed == Removed::FinalizedExecutionBranch {
        assert_eq!(finalized.form, HeaderForm::Full, "the mutant reads the full form");
        VerifiedExecution {
            block_hash: finalized.execution_block_hash(),
            block_number: finalized.execution.block_number,
        }
    } else {
        verify_finalized_execution(finalized)?
    };
    let store_period = spec.period_at_slot(store.header_slot);
    let new_period = spec.period_at_slot(finalized.beacon.slot);
    let attested_period = spec.period_at_slot(attested.beacon.slot);
    let signature_period = spec.period_at_slot(update.signature_slot);
    if new_period != store_period && new_period != store_period + 1 {
        return Err(Error::PeriodOutOfRange("the finalized header is more than one period past the stored head"));
    }
    if signature_period != store_period && signature_period != store_period + 1 {
        return Err(Error::PeriodOutOfRange("the signature is more than one period past the stored head"));
    }
    if signature_period == store_period + 1 && new_period == store_period {
        return Err(Error::SignatureInNextPeriodWithoutCrossing);
    }
    if (new_period == store_period + 1 || signature_period == store_period + 1) && store.next_sync_committee.is_none() {
        return Err(Error::NextSyncCommitteeUnknown);
    }
    let layout = state_layout_for_finality_branch_length(update.finality_branch.len())?;
    let finalized_root = finalized.beacon.hash_tree_root();
    if removed != Removed::FinalityBranch
        && !is_valid_exact_branch(
            &finalized_root,
            &update.finality_branch,
            layout.finalized_root_gindex,
            &attested.beacon.state_root,
        )
    {
        return Err(Error::InvalidFinalityBranch);
    }
    let next_committee_root = match &update.next_sync_committee {
        None => None,
        Some(next) => {
            let committee_root = next.committee.hash_tree_root()?;
            if !is_valid_exact_branch(
                &committee_root,
                &next.branch,
                layout.next_sync_committee_gindex,
                &attested.beacon.state_root,
            ) {
                return Err(Error::InvalidNextSyncCommitteeBranch);
            }
            Some(committee_root)
        }
    };
    if !is_valid_exact_branch(
        &spec.genesis_validators_root,
        &update.genesis_validators_root_branch,
        layout.genesis_validators_root_gindex,
        &attested.beacon.state_root,
    ) {
        return Err(Error::InvalidGenesisValidatorsRootBranch);
    }
    let mut proven_next_hash = None;
    if let (Some(next), Some(committee_root)) = (&update.next_sync_committee, next_committee_root) {
        if attested_period == store_period {
            if let Some(known) = &store.next_sync_committee {
                if known != &next.committee {
                    return Err(Error::NextSyncCommitteeMismatch);
                }
            }
        }
        if attested_period == new_period {
            proven_next_hash = Some(committee_root);
        }
    }
    let signing_committee = if signature_period == store_period {
        &store.current_sync_committee
    } else {
        store.next_sync_committee.as_ref().ok_or(Error::NextSyncCommitteeUnknown)?
    };
    verify_sync_aggregate(
        spec,
        signing_committee,
        &update.sync_aggregate,
        &attested.beacon.hash_tree_root(),
        fork_version,
    )?;
    let previous_committee_hash = store.current_sync_committee.hash_tree_root()?;
    let start_next_hash = match &store.next_sync_committee {
        Some(committee) => committee.hash_tree_root()?,
        None => B256::ZERO,
    };
    let new_committee = if new_period == store_period {
        &store.current_sync_committee
    } else {
        store.next_sync_committee.as_ref().ok_or(Error::NextSyncCommitteeUnknown)?
    };
    let new_committee_hash =
        if new_period == store_period { previous_committee_hash } else { new_committee.hash_tree_root()? };
    let output = LightClientOutput {
        genesisValidatorsRoot: spec.genesis_validators_root,
        previousHeaderRoot: store.header_root,
        previousHeadSlot: store.header_slot,
        previousSyncCommitteeHash: previous_committee_hash,
        startNextSyncCommitteeHash: start_next_hash,
        newHeaderRoot: finalized_root,
        newHeadSlot: finalized.beacon.slot,
        executionBlockHash: finalized_execution.block_hash,
        executionBlockNumber: finalized_execution.block_number,
        syncCommitteeHash: new_committee_hash,
        nextSyncCommitteeHash: proven_next_hash.unwrap_or(B256::ZERO),
    };
    let proven_next = update
        .next_sync_committee
        .as_ref()
        .filter(|_| attested_period == new_period)
        .map(|next| next.committee.clone());
    let advanced = if new_period == store_period {
        LightClientStore {
            header_root: finalized_root,
            header_slot: finalized.beacon.slot,
            current_sync_committee: store.current_sync_committee.clone(),
            next_sync_committee: proven_next.or_else(|| store.next_sync_committee.clone()),
        }
    } else {
        LightClientStore {
            header_root: finalized_root,
            header_slot: finalized.beacon.slot,
            current_sync_committee: new_committee.clone(),
            next_sync_committee: proven_next,
        }
    };
    Ok((output, advanced))
}

/// The attacker's execution block: a hash nobody finalized.
const ATTACKER_BLOCK: B256 = B256::new([0xa7; 32]);

/// M1 input: on the synthetic PulseChain update, the attacker owns ONE key of the bound committee (member 0). It builds a
/// finalized header for its own execution block, a state that finalizes it, and signs alone.
fn m1_forgery() -> (Layout, LightClientUpdate) {
    let layout = layouts().remove(0);
    let mut update = layout.update.clone();
    let slot = update.finalized_header.beacon.slot;
    update.finalized_header = synthetic_light_client_header(
        layout.spec,
        slot,
        update.finalized_header.beacon.state_root,
        synthetic_payload_header(layout.spec, slot, 4242, ATTACKER_BLOCK, B256::repeat_byte(0x42)),
    );
    let mut fields = layout.fields.clone();
    fields[FIELD_FINALIZED_CHECKPOINT] =
        hash_pair(&update.finality_branch[0], &update.finalized_header.beacon.hash_tree_root());
    update.attested_header.beacon.state_root = layout.root(&fields);
    update.finality_branch = layout.finality_branch(&fields);
    update.genesis_validators_root_branch = layout.branch(&fields, FIELD_GENESIS_VALIDATORS_ROOT);
    update.next_sync_committee = None;
    sign(layout.spec, &mut update, &layout.signer(), 1, table_version(layout.spec, &layout.update));
    (layout, update)
}

/// M2 input: the REAL PulseChain update with the finalized header replaced by the attacker's own header (a valid body
/// and execution branch for its own block, a slot between the stored head and the attested slot).
fn m2_forgery() -> (LightClientStore, LightClientUpdate) {
    let (store, mut update) = real_update_and_store();
    let slot = update.finalized_header.beacon.slot;
    update.finalized_header = synthetic_light_client_header(
        &PULSECHAIN,
        slot,
        B256::repeat_byte(0x5e),
        synthetic_payload_header(&PULSECHAIN, slot, 4242, ATTACKER_BLOCK, B256::repeat_byte(0x42)),
    );
    (store, update)
}

/// M3 input: the REAL PulseChain update with the finalized execution payload header changed to the attacker's block hash
/// (and block number). The beacon header, the finality branch and the signature stay real.
fn m3_forgery() -> (LightClientStore, LightClientUpdate) {
    let (store, mut update) = real_update_and_store();
    update.finalized_header.execution.block_hash = ATTACKER_BLOCK;
    update.finalized_header.execution.block_number = 4242;
    (store, update)
}

/// Claim: the mutant harness with nothing removed behaves like `lc_core::update::verify_step`: the same output and store on
/// every honest layout update and on the real PulseChain update, and the same error on the three forgeries below and on
/// the attacks of D01. Matters: the acceptances of M1 to M3 then come from the one removed check, not from the copy.
#[test]
fn m0_unmutated_copy_matches_verify_step() {
    let mut cases: Vec<(String, LightClientStore, LightClientUpdate, &'static ChainSpec)> = Vec::new();
    for layout in layouts() {
        cases.push((layout.name.to_string(), layout.store.clone(), layout.update.clone(), layout.spec));
        let mut swapped = layout.update.clone();
        swapped.finalized_header = swapped.attested_header.clone();
        cases.push((format!("{}: attested as finalized", layout.name), layout.store.clone(), swapped, layout.spec));
    }
    let (store, update) = real_update_and_store();
    cases.push(("real pulsechain".into(), store, update, &PULSECHAIN));
    let (layout, forged) = m1_forgery();
    cases.push(("m1 forgery".into(), layout.store.clone(), forged, layout.spec));
    let (store, forged) = m2_forgery();
    cases.push(("m2 forgery".into(), store, forged, &PULSECHAIN));
    let (store, forged) = m3_forgery();
    cases.push(("m3 forgery".into(), store, forged, &PULSECHAIN));
    for (name, store, update, spec) in cases {
        let version = table_version(spec, &update);
        assert_eq!(
            mutant_step(&store, &update, spec, version, Removed::Nothing),
            verify_step(&store, &update, spec, version),
            "{name}"
        );
    }
}

/// Removed check: `participants < MIN_PARTICIPANTS` (the two-thirds rule).
///
/// Forgery: the attacker owns one key of the bound committee. It builds a finalized header for an execution block that
/// does not exist, a state that finalizes it, and signs the attested header alone (1 of 512 bits).
///
/// Real program: `InsufficientParticipation { participants: 1 }`. Mutant: accepts, the output names the attacker's block
/// with the STORED committee as `previousSyncCommitteeHash`, and every contract rule passes: one validator finalizes any
/// block it wants, and the bridge would deliver messages from it.
#[test]
fn m1_without_the_threshold_one_owned_key_finalizes_any_block() {
    let (layout, forged) = m1_forgery();
    let version = table_version(layout.spec, &layout.update);
    assert_eq!(forged.sync_aggregate.participant_count(), 1);
    assert_eq!(
        verify_step(&layout.store, &forged, layout.spec, version).map(|_| ()),
        Err(Error::InsufficientParticipation { participants: 1 })
    );
    let (output, _) = mutant_step(&layout.store, &forged, layout.spec, version, Removed::ParticipationThreshold)
        .expect("the mutant accepts");
    assert_eq!(output.executionBlockHash, ATTACKER_BLOCK);
    let contract = ContractState::honest(layout.spec, &layout.store, &layout.store.current_sync_committee, None);
    assert_eq!(contract_rules(&contract, &output), Ok(()), "the contract would go on to the proof check");
}

/// Removed check: the finality branch (`finalized_root` under `finalized_root_gindex` of the attested state).
///
/// Forgery: the REAL PulseChain update, with its finalized header replaced by a header the attacker wrote for its own
/// execution block. The real committee's signature over the real attested header stays.
///
/// Real program: `InvalidFinalityBranch`. Mutant: accepts, `newHeaderRoot` is the attacker's header and
/// `executionBlockHash` its block, with the real start; every contract rule passes.
#[test]
fn m2_without_the_finality_branch_a_real_signature_finalizes_any_header() {
    let (store, forged) = m2_forgery();
    let version = table_version(&PULSECHAIN, &forged);
    assert_eq!(verify_step(&store, &forged, &PULSECHAIN, version).map(|_| ()), Err(Error::InvalidFinalityBranch));
    let (output, _) =
        mutant_step(&store, &forged, &PULSECHAIN, version, Removed::FinalityBranch).expect("the mutant accepts");
    assert_eq!(output.executionBlockHash, ATTACKER_BLOCK);
    assert_eq!(output.newHeaderRoot, forged.finalized_header.beacon.hash_tree_root());
    let contract = ContractState::honest(&PULSECHAIN, &store, &store.current_sync_committee, None);
    assert_eq!(contract_rules(&contract, &output), Ok(()));
}

/// Removed check: the execution branch of the FINALIZED header (`verify_finalized_execution`: the payload header root
/// under the body root).
///
/// Forgery: the REAL PulseChain update with only the block hash and number of the finalized payload header changed. The
/// beacon header, the finality branch and the signature are real.
///
/// Real program: `InvalidExecutionBranch("finalized")`. Mutant: accepts, `newHeaderRoot` is the real finalized header but
/// `executionBlockHash` is the attacker's block; every contract rule passes.
#[test]
fn m3_without_the_execution_branch_a_real_header_carries_any_block_hash() {
    let (store, forged) = m3_forgery();
    let version = table_version(&PULSECHAIN, &forged);
    assert_eq!(
        verify_step(&store, &forged, &PULSECHAIN, version).map(|_| ()),
        Err(Error::InvalidExecutionBranch("finalized"))
    );
    let (output, _) = mutant_step(&store, &forged, &PULSECHAIN, version, Removed::FinalizedExecutionBranch)
        .expect("the mutant accepts");
    let (_, honest) = real_update_and_store();
    assert_eq!(output.newHeaderRoot, honest.finalized_header.beacon.hash_tree_root());
    assert_eq!(output.executionBlockHash, ATTACKER_BLOCK);
    assert_eq!(output.executionBlockNumber, 4242);
    let contract = ContractState::honest(&PULSECHAIN, &store, &store.current_sync_committee, None);
    assert_eq!(contract_rules(&contract, &output), Ok(()));
}
