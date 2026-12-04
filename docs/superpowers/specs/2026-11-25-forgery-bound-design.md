# Bound what a forgery can take: design

Date: 2026-11-25. Status: design, building on a branch. Not merged, not deployed. Parameters open for the owner.
Amended 2026-11-25 (rules 4, 6 and 9, and the "As built" section) after review found that rules 4 and 6 as first written would leave the early pieces of a queued release with a call in `DeliveryRouter`, where anyone can `sweep` them; the owner's coordinator approved the amendment.

## The words this rests on

External auditors, 2026-11-25, verbatim: "we are not asking you to add an admin key. we are asking you to bound what a forgery can take, get an autside audit and make sure nobody confuses the old proposal with the rebuild"

Owner, 2026-11-22, verbatim: "write up the outflow cap options. remember, no admin key so even pre-empting by setting on a per token basis would have to happen during setup. not a great systsem"

Owner, 2026-11-10 (mainnet readiness D2), verbatim: "no, no caps in the uis. otherwise you are just shackling the user"

Earlier decision (2026-10-22, known-issues 1.3): no flow limits. The auditors' request reopens it. This design is Option C of `docs/superpowers/specs/2026-11-22-outflow-cap-options.md`.

## Why Option C and not only D

A false release can come from five places: a dishonest committee, an SP1 verifier bug, a bug in our proof programs, a bug in the message evidence, or a bug in the mediator. Option D (anchor delay plus a halt on conflicting light-client updates) catches the first three only, and has a gap when a dishonest committee withholds signatures. A bound on releases limits every path that ends in a release, whatever caused it. That is what the auditors asked for. D can still be added later.

## Rules

1. **One immutable rule, no token list.** The constructor takes `boundShareBps` (share of a token's holding that may leave per window, in basis points) and `boundWindowSeconds`. Both immutable. No admin, no setter. Proposed starting values for review: 1,000 bps (10%) per 86,400 s. Owner decides.
2. **Native tokens (unlock).** Per token, the allowance of a window is `boundShareBps` of `mediatorBalance(token)` read at the first release of that window (a snapshot). Deposits during the window do not raise the allowance of that window.
3. **Bridged copies (mint).** Per copy, the allowance of a window is `boundShareBps` of the copy's `totalSupply` at the first mint of the window. A copy whose supply is zero at that moment (its first mint ever, or after everything was burned) may mint the whole of that first release; record this residual in known-issues. Reason: a forged first mint creates a token with no holders and no market; a copy that already trades is bounded.
4. **Above the allowance, queue, never refuse.** A refused release is final (known-issues 1.2), so the excess of a release goes into a first-in-first-out queue per token. For a plain release (`handleNativeTokens`, `handleBridgedTokens`, `deployAndHandleBridgedTokens`) the part within the allowance is paid at once. For a release with a call, nothing moves until the whole entry fits (rule 6). Event `ReleaseQueued(token, recipient, value, messageId, queueIndex)`. (Amended: the first text paid the part within the allowance at once for every release.)
5. **Anyone pays the queue.** `releaseQueued(token, maxEntries)` is permissionless. It pays the head of the queue from the current window's allowance, partially if needed (an entry larger than one window's allowance is paid over several windows), and emits `QueuedReleasePaid(token, recipient, value, messageId, remaining)`. New releases in a window go behind any queued entries of that token (no overtaking), so an honest user queued earlier is paid before a later release, forged or not.
6. **Releases with a call** (`handle*AndCall`, including any whose recipient is a contract that expects a callback, such as `DeliveryRouter`): when the release queues, the allowance is counted against the queued entry window by window, but the tokens stay in the mediator (a copy is not minted) until the entry is complete. Then the whole amount is transferred or minted and the callback runs once, in the payer's transaction, with exactly the callback gas the sender stated (`ExactGasCall`). A payer must supply enough gas; too little reverts the payout (gas reverts up, as everywhere else). A callback that reverts is handled as it is today when paid at once. Plain releases keep paying in pieces. (Amended: the first text transferred the pieces at once and ran the callback at the end, which leaves pieces in `DeliveryRouter` between windows, where anyone can `sweep` them to `failedDeliveryAddress`; the router's safety argument rests on it holding nothing between deliveries.)
7. **Refusals are unchanged.** A token that refuses the transfer at payout emits `ReleaseFailed` and the entry is final, exactly as today.
8. **The external `IFlowLimiter` hook is removed.** The bound is built into the mediator; one mechanism, no attach or detach.
9. **Not bounded, documented as residuals:** messages to targets other than the mediator (third-party apps that trust the bridge get no bound from this; they must add their own), the first mint of a zero-supply copy (rule 3), and the slow drain itself: a forgery still takes `share` per window until users stop depositing (with no admin, nothing stops it; after 7 windows at 10%, about 48% remains). (Amended, added:) Two more residuals: a queued delivery through `DeliveryRouter` pays no tip, because the router takes a tip only inside its own `executeMessage` and a queued entry is paid later by `releaseQueued`; relayers paid by that tip will likely skip messages that would queue, and the user or anyone else can deliver them and call `releaseQueued`. And a large honest holder can delay everyone behind them by up to about 1 ÷ share windows, by bridging back a large position: nothing overtakes the queue. That is a delay, not a loss, and anyone can repeat it with their own capital.

## Questions for the owner

1. The share and the window. The wait for an honest user who owns all of a pool is about 1 ÷ share windows (10 days at 10% a day).
2. Whether to show queued releases in the dapp and the explorer (recommended: yes, with the expected payout time; it is the signal that something is wrong when a big forged release queues).

## Test plan (test-first)

- Unit: allowance snapshot, partial payout, FIFO order, no overtaking, zero-supply first mint, window rollover, rounding at small balances (an allowance that rounds to zero must still let a balance below 1/share leave over time; decide and test), queued AndCall with exact gas, refusal at payout.
- The forged-message mutants (`test/hardened/ForgedMessageMutants.t.sol`, B1 to B3): with the bound, a full drain becomes at most `share` in the first window; assert the attacker's take.
- Invariants (`test/hardened/invariant/`): paid per token per window ≤ allowance; sum of queue ≤ mediatorBalance; no entry paid twice.
- Gas: `CreationGasCap.t.sol` still passes; measure release gas with and without the bound.
- Docs: known-issues 1.3 rewritten; invariants.md entries added; audit README scope updated.


## As built (2026-11-25, branch `worktree-agent-a10c0a929d763bdf5`; not audited, not merged, not deployed)

Choices the spec left open, made as the simplest safe choice, and the amendments approved by the owner's coordinator on 2026-11-25:

1. **Terms.** `MediatorTerms` loses `flowLimiter` and gains `boundShareBps` and `boundWindowSeconds` (immutable public getters). The constructor refuses a share of 0 or above 10,000 and a window of 0 (`InvalidBound(shareBps, windowSeconds)`); there is no "off" value. `DeployBridge.s.sol` reads both per chain and refuses the same range when it reads the configuration; the read-back compares both. `RedeployLayers.s.sol` keeps the bound of the running mediator and refuses a mediator built before the bound (`PreviousMediatorHasNoBound`): choosing a bound for a new route is the owner's decision. The example config carries placeholders (proposed 1,000 and 86,400); the mainnet config carries `OWNER_DECISION_BOUND_SHARE` and `OWNER_DECISION_BOUND_WINDOW`; the testnet, docker and e2e templates carry 1,000 and 86,400.
2. **Windows.** Fixed: index `block.timestamp / boundWindowSeconds`. Two allowances can pass close together around a boundary (residual).
3. **Rounding.** The allowance is rounded up, so a base above zero always allows at least 1 wei and a small balance leaves over time.
4. **Snapshot base.** Native: `mediatorBalance`, which keeps what the queue owes until it is paid (amendment 2); a new native release is checked against `mediatorBalance - queuedTotal` (`InsufficientMediatorBalance`). Copy: `totalSupply` (queued, unminted amounts are not in it). A copy with no supply: the allowance is the value of the release that opens the window (the queue head's remaining when `releaseQueued` opens it).
5. **Queue.** Per token: head, tail, the current window and its allowance left, and `queuedTotal`; entries keep their index (`ReleaseQueued.queueIndex`). An entry keeps `value` (what it owes) and `remaining` (not yet counted). A release of zero value never queues (a zero entry would hold the head for good). `releaseQueued(token, maxEntries)` counts the window's allowance against the head and stops at an entry it cannot complete. Events: `ReleaseQueued`, and `QueuedReleasePaid(token, recipient, value, messageId, remaining)` for every count against an entry; `TokensBridged` for every transfer or mint.
6. **Releases with a call** (amendment 1, rules 4 and 6 amended above): the allowance counts against the entry window by window and nothing moves until it is complete; then the whole value moves once and the callback runs once with exactly its callback gas (`ExactGasCall`), in the payer's transaction. The HB-07 measure (what arrived at a contract recipient) applies to that one transfer.
7. **Refusals.** A refused transfer of the part paid at once, or of a queued piece, ends the whole release: `ReleaseFailed` names all that it still owed, the record falls by it, and the entry leaves the queue.
8. **Guard** (amendment 5): the six handlers and `releaseQueued` share one release guard (`ReleaseInProgress`), and `releaseQueued` is refused during a pull (`HandlerDuringTransfer`). A callback that executes another message gets `CallbackFailed` and the message stays deliverable. On a bridge that nests messages the router's `Reentered` path is now reached only through `sweep`.
9. **Views** (amendment 3): `allowanceRemaining(token)` (the largest number for a copy with no supply), `queueLength`, `queueHead`, `queuedTotal`, `queuedReleaseAt(token, index)`.
10. **Where the code lives.** The admit, queue and payout path (transfer within the reserve, mint, HB-07 measure, callback) runs in the linked library `MediatorPayloads` (`deliverRelease`, `payQueue`); the copy deployment and the ERC-677 data reading moved into `TokenMediator`. No new library and no new creation: the deploy order and nonces are unchanged. Sizes (build output, runtime / creation bytes): `TokenMediator` 9,147 / 10,798, `MediatorPayloads` 8,982 / 9,034; `CreationGasCap.t.sol` passes (estimates 14,740,864 and 14,374,528 gas against a budget of 15,099,494).
11. **Removed.** `IFlowLimiter.sol`, `detachFlowLimiter`, `FlowLimiterDetached`, `NotFlowLimiter`, the limiter tests.

Residuals added to rule 9 (amendments 3 and 4) are in `docs/audit/known-issues.md` 1.3.

Found while building (not part of the bound): on `main`, the HB-07 measure (`TokenMediator._balanceOf`) evaluates `returndatasize()` before the `staticcall` in the same Yul expression (arguments run right to left), so it reads the answer size of the call before. After a transfer of a token that returns nothing, the callback reports 0 although the tokens arrived (probe on `main` `a0f9b305`: 10 arrived, 0 reported). The branch's copy in `MediatorPayloads` makes the call first.
