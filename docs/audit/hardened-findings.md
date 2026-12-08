# Findings in the hardened design (HB-01 to HB-08)

These are findings of our red team against the hardened design, the design that zkb.fi deploys (`src/hardened/`, `light-client/`, `prover/`). They were found after the red team had finished with proposal v0, the specification this project started from, and they were held to the same standard. Each finding says what the hole was, the right question behind it, and what changed.

The table below gives the status of each one. `known-issues.md` lists what is still open. The R2-xx and H-xx identifiers in the text are findings of the red team of proposal v0. That material was removed from the tree on 2026-11-20 and lives at commit `e25337322e0004fee8f033a993a3b3e052cc382c`: [the findings of revision 1](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) and [of revision 2](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md).

| Id | Severity | Status | Fix |
|---|---|---|---|
| HB-01 | Critical | Fixed (light client `628e30a`, contracts `0aa1d0a`) | Every signing committee is bound to a public value; an empty committee slot is never filled from an unproven value |
| HB-02 | High | Built (gate, canaries, fork registry); not audited. A route that meets an unsupported fork still needs a cutover, and deposits just before the fork stay locked (refunds, H-09, are out of scope) | Fork gate on both vaults (enforcing on Ethereum; on PulseChain it detects EIP-4788 itself, with no admin key); interface cutover before activation; a liveness gate for PulseChain forks without EIP-4788 later |
| HB-03 | Critical | Fixed (`2119d5d`) | A block-roots layout row may name only the field's own position; `eth1_data_votes` has the same shape and proposers fill it |
| HB-04 | Critical | Fixed (`2119d5d`) | A block-hash layout row may name only the execution payload's `block_hash` position; graffiti and `eth1_data` hold proposer-chosen values |
| HB-05 | High | Fixed (`2119d5d`) | The receipt logs walker has no 32-item limit, so a deposit in a busy transaction can still be withdrawn |
| HB-06 | Medium | Fixed (`2119d5d`) | Each deposit names its destination vault, so a second vault for the same source cannot pay it again |
| HB-07 | Low | Fixed (2026-11-25) | A native release with a call reports to `onTokenBridged` the amount that arrived at the recipient, not the amount the message names, so the delivery router cannot pay one delivery from tokens another left in it |
| HB-08 | High (a), Medium (b) | Fixed on the forgery-bound branch (2026-12-04); not audited, not deployed | (a) A copy's base counts what was counted against an entry with a call and not yet minted, so such an entry no longer holds the queue for thousands of windows; (b) an inflow counts toward the base only once it is a full window old, so capital locked right before a forgery does not raise its allowance |

## HB-01 — An unbound next committee could sign a forged head

**Before.** The light-client program takes its store as private input. The public output bound the store's header and its current committee, but not its next committee. Two paths used the unbound value:

- An update signed in the next period, but finalized in the stored period, was verified against `store.next_sync_committee`, and no output named it.
- `nextSyncCommitteeHash` carried the stored next committee even when the update did not prove it.

The contract compared committee hashes only when a value was already stored. The slot for the next committee is often empty: the constructor allows an empty value, and so does any crossing that does not prove the next committee. An attacker could invent a committee, sign a forged header with it, and have the contract store the fake committee and accept the forged head. That is a full drain.

**The right question.** "**Which public value names the committee that signed?**" Every key the program trusts must be either proven inside the proof or bound to a value the contract already holds. A private input that no output names is an input the attacker chooses.

**After.**
- **Program:** it refuses a next-period signature unless the finalized header also crosses into that period, so the signer is always the committee named by `previousSyncCommitteeHash` or `syncCommitteeHash`. It outputs `nextSyncCommitteeHash` only when the update proves it.
- **Contract:** a crossing needs a stored, non-zero committee for the new period, and the contract writes an empty next slot only from a proven value.
- **Tests:** both attack paths are tested on both sides, with controls, and each attack test fails on the old code.
- **Folded updates:** they add `startNextSyncCommitteeHash` for the same reason. A fold may start by crossing, so the starting next committee must be named too.

## HB-02 — Deposits into a route that cannot follow a fork are stuck forever

**Before.** A route is a light client plus a pair of vaults. Its program knows a fixed set of source-chain fork versions. When the source chain activates a fork that the program does not know, the light client can no longer advance. Every deposit the old light client never anchored can never be withdrawn, and with H-09 out of scope there is no refund. The immutable `depositCutoffTimestamp` cannot help: it is set at deployment, before anyone knows the fork's date.

Two windows lose funds:

1. **After activation.** Users and scripts keep calling the old vault's `deposit`, and nothing on chain refuses them.
2. **Just before activation.** A withdrawal needs a finalized anchor at or after the deposit slot, and finality trails the attested head by about two epochs.
   - To finalize the last two epochs before the fork, an update must be attested and signed after the fork. The old program rejects it.
   - So deposits in roughly the last two or three epochs before activation pass every check and are still stranded. That is about 13 to 19 minutes on Ethereum, and 11 to 16 minutes on PulseChain.

**The right question.** "**Can this route still deliver a deposit made now?**" A vault must refuse a deposit it can no longer deliver, as R2-15 of [the red team of proposal v0, revision 2](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md) says. The harder part is how the vault learns that the route can no longer deliver.
- After activation, the fact is on chain: the source chain's beacon state says which fork version is current.
- Before activation, it is not. The fork schedule lives in client configuration, not in the state, so only off-chain tools can see the fork coming.

**After.**
- **Ethereum vault: a fork gate** (window 1). Through EIP-4788, the vault can read its own chain's recent beacon block roots. A deposit needs proof that `state.fork.current_version` is one of the route's supported versions, in the current epoch. Fork versions change only at an epoch boundary, so a proof from the current epoch covers the deposit itself. After activation no such proof exists, and deposits revert with the tokens still in the user's wallet. Anyone may also seal the gate for good with proof of an unsupported version. The spec is in `docs/hardened-build-contract.md`, "Fork gate on the Ethereum vault".
- **Interface cutover** (window 2, both chains). The interface, and any deposit tool we publish, reads the fork schedule from the beacon API. It stops offering a route one hour before the activation of any fork the route does not support. The minimum margin is three epochs. Pushing deposits to the new route only works if that route is live before activation, so the next route ships early.
  - This is advisory: a direct contract call skips it. Window 2 is the only place where the bridge relies on the interface for safety, and the documentation must say so plainly.
- **PulseChain vault** (window 1). PulseChain has no EIP-4788 today, so its gate starts in detection mode and admits deposits. The user proposed a self-destructing admin key to turn the gate on later. The gate does this with no key: it probes the beacon-root contract on each deposit and enforces from the first block where the protocol serves roots. EIP-4788 can only reach PulseChain through a fork the route does not know, so the gate refuses deposits from that fork onward, and anyone can seal it. A PulseChain fork without EIP-4788 is covered by a fork observation registry, specified in `docs/hardened-build-contract.md`. One proof that the bound sync committee signed under a new version shows the chain now runs that version. This needs no state layout and no admin. With that proof recorded on PulseChain, the gate refuses deposits and anyone can seal it. The remaining gap is the time to produce that proof, minutes when a watcher runs. An optional liveness rule closes the rest, at a keeper cost. A liveness gate would read the remote light client's head through the local light client and a storage proof, and refuse deposits when the head stalls. Its gap is the stall window plus finality on both chains, so it bounds losses but does not remove them.
- **Rejected: a permissionless "fork announced" pause.** The schedule is not on chain, so nothing can validate an announcement. Anyone could pause deposits at will. The pause would only delay deposits, never take funds, but it is still a griefing lever, and we do not need it.

## HB-03 — A layout row can point at votes that proposers write

**Before.** `addBlockRootsLayout` accepted any generalized index G, at depth 8 or less, when two stored header roots appeared at `G * 8192 + slot % 8192`. We called the table self-validating because "a wrong position cannot match". That is false. `state.eth1_data_votes` is a list of 2048 entries with 4 leaves each, so it has the same shape at G = 82 (Capella, Deneb) and G = 146 (Electra, Fulu). A proposer writes any value into a vote, and the state transition does not check it.

An attacker proposes two blocks in one voting period. The votes hold two past finalized header roots, at the right offsets, and the root of an invented deposit header. The attacker adds the row and withdraws in one transaction. That is a full drain.

**The right question.** "**Who can write the leaves this evidence points at?**" Evidence that a value matches proves only that someone wrote it. It does not prove the chain computed it.

**After.** The vault accepts only the field's own position: `2**d + 5` for `block_roots` and `2**d + 27` for `historical_summaries`, with d in {5, 6, 7}. The evidence then only picks the depth. Reject tests cover positions 82 and 146 with evidence that would have passed before.

## HB-04 — A block-hash row can point at graffiti

**Before.** `addBlockHashLayout` accepted any body position where a stored header's leaf equalled that block's own execution block hash. A proposer can copy the hash into `graffiti` (position 18) or `eth1_data.block_hash` (position 70) of the same block. With two such checkpoint blocks and a third block between them, the third block's graffiti names an invented execution header, and the vault pays an invented deposit. This works wherever no honest row already covers that slot.

**The right question.** The same as HB-03.

**After.** The vault accepts only `(2**db + 9) * 2**dp + 12`, with db and dp in {4, 5}: the `block_hash` field of the execution payload. Today that is 412 or 812. The Rust reference already used these fixed positions, so the two now agree again.

## HB-05 — A deposit in a transaction with more than 32 logs is stuck

**Before.** The vault read the receipt's logs with the vendored `RLPReader.readList`, which reverts on more than 32 items. The Rust reference accepts any count, so a prover builds a valid proof and the vault reverts. With no refund, the tokens stay locked. Batching contracts and busy decentralized-finance transactions produce such receipts.

**The right question.** "**Does every deposit the source vault accepts have a withdrawal the destination vault accepts?**"

**After.** A small walker steps to item `logIndex` without building the whole list. The vendored files stay unchanged. Tests cover 0, 31, 32, 33 and 200 items and a deposit at log 40 of 64.

## HB-06 — Nothing names the destination vault

**Before.** The deposit nonce binds the source chain, the source vault and a counter. `claimed` is stored per vault. If a second vault on the same chain names the same source vault, for example after only one side of a route is redeployed, its `claimed` map is empty and it pays every deposit again.

**The right question.** "**Which vault may pay this deposit?**" Only the deposit itself can answer that, because anyone can deploy a vault.

**After.** `DepositInitiated` carries the destination vault, and `withdraw` requires it to equal `address(this)`.

## HB-07 — A fee-on-transfer delivery through the router was topped up from another sender's tokens

Found by the router attack tests (`test/hardened/mediator/RouterAttacks.t.sol`) on 2026-11-25. Severity: low. Only a native token that takes a cut on transfers out of the mediator is affected, the gain per delivery is the cut, the total is bounded by what of that same token waits in the router, and anyone can stop it by calling `sweep` first.

**Before.** On a release with a call, `TokenMediator` transferred the native token to the recipient and then called `onTokenBridged(token, value, data)` with the value that the message names. `DeliveryRouter` pays `min(its balance of the token, value)` (`_deliverableAmount`). For a token that takes a cut, less than `value` arrives, and the router made up the difference from other tokens of the same token in it: tokens whose callback failed (callback gas too small), tokens of a plain relay that named the router, and tokens of a refused hand-off. Those tokens are meant to go to `failedDeliveryAddress` by `sweep`.

Sequence (the test): a token native on chain A takes 10% of every transfer out of the mediator on chain A.
1. Carol relays 100 copies from chain B to the router on chain A with too little callback gas. 90 arrive, her callback fails, and the 90 wait in the router for `sweep`.
2. The attacker relays 100 copies to the router with itself as the recipient. 90 arrive, the mediator reports 100, and the router pays 100: 10 come out of Carol's 90.
3. After nine such deliveries the attacker has 900 for the 810 that arrived for it, Carol's 90 are gone, and `sweep` reverts with `NothingToSweep`.

**The right question.** "**What did this delivery bring?**" A recipient that pays out of its balance can only answer that if the payer reports what arrived. The mediator already measures what arrives on the way in (`_pullAndBridge`); the way out reported the named amount.

**After.**
- **Mediator.** For a native token released with a call to a contract, `_receive` reads the recipient's balance before and after the transfer and passes the increase, capped at the message value, to `onTokenBridged`. A balance that the token does not report (a revert, or an answer shorter than 32 bytes) counts as nothing arrived, so the callback reports 0 and the tokens stay with the recipient; a read that ran out of gas reverts the delivery with `ReleaseOutOfGas`, as a release does. A bridged copy is minted by its own `BridgedToken` and arrives whole, so it is not measured. `TokensBridged` still carries the value that the message released, the amount by which the record fell; the callback carries what arrived. The change sits in `_receive` and two helpers, `_arrived` and `_balanceOf`.
- **Router.** Unchanged in code. `_deliverableAmount` still caps at the balance, as a second guard; the value it caps now never counts another delivery's tokens. The router's `Delivered.amount` for such a token now shows what arrived.
- **Tests.** `test_regression_aCutTokenDeliveryIsNotToppedUpFromTokensAnotherSenderLeftInTheRouter` (the exploit turned around: the attacker gets the 810 that arrived for it, Carol's 90 stay and `sweep` sends them to the failed delivery address) and `RouterDepositMutants.t.sol` `test_M4_withoutTheArrivedAmount_aCutTokenDeliveryTakesAnotherUsersStrandedTokens` (a test-only mediator that reports the named value lets the drain through again). Both fail on the code before the fix.
- **Gas.** A native release with a call costs about 2,300 gas more (`TokenMediatorGas.t.sol`, `--isolate`: 120,677 before, 122,983 after).

**Residual.** The router still pays its recipient and reward address with `transfer`. A token that charges the sender more than the amount sent (rather than cutting what the receiver gets) would take the extra from the router's balance, which may hold other deliveries' tokens. Such tokens are outside the supported set (known issues 1.17).

- **Follow-up (2026-11-25).** The first version of the fix read `returndatasize()` in the same Yul expression as its `staticcall`. Yul evaluates arguments right to left, so the size read came from the transfer before it. For a token whose `transfer` returns nothing (USDT-shaped) the balance read counted as unknown, the router was told 0 arrived, paid the recipient nothing and left the tokens for `sweep`. Found by the forgery-bound work before any deployment; fixed by splitting the call and the size read into two statements. Test: `RouterAttacks.t.sol` `test_regression_aNoReturnTokenDeliveryReportsWhatArrived` (fails on the first version, passes now).

## HB-08 — The forgery bound: an entry with a call held a copy's queue, and a deposit right before a forgery raised its allowance

Found by a review of the forgery bound (branch `worktree-agent-a10c0a929d763bdf5`, not deployed) on 2026-12-04. Both are in the bound's base, the amount whose share a window may release (`docs/decisions/2026-11-25-forgery-bound-design.md` rules 2 and 3).

**(a) Before (high).** On a bridged copy the base was `totalSupply`. An entry with a call mints nothing until it is complete (rule 6), so while it waits the supply does not grow, and each window counts only the share of the same supply against it. Every delivery through `DeliveryRouter` is such an entry, so honest users met this. Sequence (the test): a copy has a supply of 1, the share is 10% per window; someone delivers 1,000 with a call, and Carol's plain mint of 1 queues behind it. Each window counts 0.1 against the head. After 100 windows the head still waits for 989.9 and Carol has nothing; the head would take about 10,000 windows.

**(b) Before (medium).** The native base was `mediatorBalance` at the window's first release, and only deposits after that snapshot were left out. An attacker who locks `X` of their own right before a forged release that opens the window raises its allowance to `s × (P + X)`; `X = P(1 - s) / s` empties an honest pool `P` in one window. Sequence (the test): a pool of 1,000; the attacker locks 9,000; a forged release of 1,000 to the attacker is paid in full and nothing queues. The copy side had the same shape: an honest mint right before a forged one raised the forged one's allowance.

**The right questions.** (a) "**What has this window already promised?**" A counted part of an entry with a call is as good as minted: it will be minted when the entry completes. (b) "**Which part of the base could the attacker have put there for this window?**" Anything that arrived in the current window or the one before.

**After.**
- **Copy base.** `totalSupply` plus `value - remaining` of the head entry (what was counted and not minted; a plain entry keeps the two equal). An entry with a call now compounds as a plain one does. In the test Carol is paid after 78 windows (the head completes in the same window).
- **Maturity.** (Widened on 2026-12-05 to 7 full windows, eight buckets, by the owner's decision of 2026-12-04, item 2; see the design spec, "Amendment 2026-12-05". With one window, capital locked a full window ahead still raised the allowance; known-issues 1.3.) Per token, two inflow buckets keyed by window parity, each one storage word (`TokenBound.inflows`). Native inflows are locks (the amount that arrived, recorded in `MediatorPayloads.send`); copy inflows are counts of the allowance (`_count`), whether minted at once or counted against an entry with a call. The base leaves out the buckets of the current window and the one before, at least zero. Releases and burns lower the base at once, as before. In the test the forged release is paid 100 (10% of the old pool) and 900 queues.
- **Zero rule.** A copy mints its opening release whole only when it holds nothing at all (no supply, nothing counted). A copy whose base is zero only because its supply is younger than a window allows nothing. So the lag cannot reopen the zero-supply rule on a live copy by timing, and a fresh copy or native token starts one to two windows after its first inflow.
- **Tests.** `TokenMediatorBound.t.sol` `test_review_aCopyEntryWithACallCompoundsLikeAPlainOne`, `test_review_aDepositRightBeforeAForgeryDoesNotRaiseItsAllowance`, `test_review_aDepositAtTheEndOfAWindowDoesNotRaiseTheNext`, `test_review_aMintRightBeforeAForgedMintDoesNotRaiseItsAllowance`, `test_review_aFreshNativeTokenStartsOnceItsDepositsMature`, `test_review_aFreshCopyStartsAndAYoungSupplyDoesNotReopenTheZeroRule`; all six fail on the code before. `invariant/ForgeryBoundInvariant.t.sol` now covers a bridged copy and checks each window against a model built from the handler's own books; it fails on the code before (native side), and on a copy without the maturity rule or with the old zero rule.
- **Gas** (`--isolate`, before → after): a later lock 78,662 → 84,278; a token's first lock 130,013 → 152,729; an unlock 145,212 → 150,027; a copy mint 104,962 → 117,656; a mint with a callback 232,678 → 245,372. `MediatorPayloads` runtime 8,982 → 9,399 bytes, under the creation budget of 9,437.

**Residual.** An attacker who locks `X` at least one full window ahead raises that window's take to `s × (P + X)`; with `X ≥ P × (1 - s) / s` one forgery takes the whole honest pool in one window. The lock is on chain for one to two windows first. Forged copy mints compound across windows. See `known-issues.md` 1.3. (Narrowed on 2026-12-05 by the owner's decision of 2026-12-04, item 2: an inflow now counts only once it is 7 full windows old, so the capital must sit in the pool for 7 full windows before it raises any take; with one window ahead the windows after the lock pay a forgery at most the share of the honest pool left.)

### Amendment 2026-12-07: the forger's take by phase

The forger's take depends on the age of the token (per-token schedule, design file amendment of 2026-12-07). Each phase has tests in `test/hardened/ForgedMessageMutants.t.sol`, one set per mutant: B1 (no emitter check), B2 (no trie hash link), and B3 (no block hash position rule).

- **Before day 30 (uncapped).** The forger takes the whole record. This is an accepted residual: `test_B1_phaseBeforeDay30_theForgeryTakesTheWholeRecordAsAcceptedResidual`, and the B2 and B3 counterparts.
- **Day 30 to 89 (25%).** The forger takes one quarter: `test_B1_phase25Percent_theForgeryTakesAQuarter`, and the B2 and B3 counterparts.
- **The step at 20% (day 210 by the schedule in `BoundScheduleLib.sol`).** The forger takes one fifth: `test_B1_phase20Percent_theForgeryTakesAFifth`, and the B2 and B3 counterparts.
- **The floor at 10% (day 510).** The forger takes one tenth: `test_B2_phaseFloor_theForgeryTakesATenth` and `test_B3_phaseFloor_theForgeryTakesATenth`. The B1 mutant has no floor test.

A forger still takes the phase share each window until users stop depositing. See `known-issues.md` 1.3 (the slow drain).
