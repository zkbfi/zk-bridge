# Bound what a forgery can take: design

Date: 2026-11-25. Status: design, building on a branch. Not merged, not deployed. Parameters open for the owner.
Amended 2026-11-25 (rules 4, 6 and 9, and the "As built" section) after review found that rules 4 and 6 as first written would leave the early pieces of a queued release with a call in `DeliveryRouter`, where anyone can `sweep` them; the owner's coordinator approved the amendment.
Amended 2026-12-04 (rules 2, 3 and 9, owner question 1, "As built" items 4 and 10, and the section "Amendment 2026-12-04") after a review found two holes (`docs/audit/hardened-findings.md` HB-08): an entry with a call on a copy held the queue for thousands of windows, and a deposit made right before a forged release raised that release's allowance. The base rule (inflows count once they are a full window old) is the owner's decision.
Amended 2026-12-05 (rules 2, 3 and 9, owner question 1, and the section "Amendment 2026-12-05") for item 2 of the owner's decision of 2026-12-04 (`2026-12-04-forgery-bound-decision.md`): an inflow counts toward the base only once it is 7 full windows old, so the base is never above the smallest matured base over the last 7 windows.

## The words this rests on

External auditors, 2026-11-25, verbatim: "we are not asking you to add an admin key. we are asking you to bound what a forgery can take, get an autside audit and make sure nobody confuses the old proposal with the rebuild"

Owner, 2026-11-22, verbatim: "write up the outflow cap options. remember, no admin key so even pre-empting by setting on a per token basis would have to happen during setup. not a great systsem"

Owner, 2026-11-10 (mainnet readiness D2), verbatim: "no, no caps in the uis. otherwise you are just shackling the user"

Earlier decision (2026-10-22, known-issues 1.3): no flow limits. The auditors' request reopens it. This design is Option C of `docs/decisions/2026-11-22-outflow-cap-options.md`.

## Why Option C and not only D

A false release can come from five places: a dishonest committee, an SP1 verifier bug, a bug in our proof programs, a bug in the message evidence, or a bug in the mediator. Option D (anchor delay plus a halt on conflicting light-client updates) catches the first three only, and has a gap when a dishonest committee withholds signatures. A bound on releases limits every path that ends in a release, whatever caused it. That is what the auditors asked for. D can still be added later.

## Rules

1. **One immutable rule, no token list.** The constructor takes `boundShareBps` (share of a token's holding that may leave per window, in basis points) and `boundWindowSeconds`. Both immutable. No admin, no setter. Proposed starting values for review: 1,000 bps (10%) per 86,400 s. Owner decides.
2. **Native tokens (unlock).** Per token, the allowance of a window is `boundShareBps` of the matured base, read at the first release of that window (a snapshot). The base is `mediatorBalance(token)` less every deposit that is not yet 7 full windows old: windows are fixed (`idx = block.timestamp / boundWindowSeconds`), and the base leaves out the deposits recorded in `idx` and in the `K = 7` windows before (`idx - 7` to `idx`), at least zero, so a deposit counts once it is at least 7 full windows old. Releases lower the base at once. Deposits during the window do not raise the allowance of that window. (Amended 2026-12-04: the snapshot was the whole `mediatorBalance`, so an attacker who locked `X` right before a forged release raised its allowance by `share × X`; `X = P(1 - s) / s` emptied an honest pool `P` in one window. Amended 2026-12-05: the base left out only `idx` and `idx - 1`, so capital locked one window ahead raised the allowance of the window after; see "Amendment 2026-12-05".)
3. **Bridged copies (mint).** Per copy, the allowance of a window is `boundShareBps` of the matured base at the first mint of the window. The base is the copy's `totalSupply` plus what the windows counted against the head entry of the queue and did not mint yet (an entry with a call mints only when complete, rule 6; it counts as if minted), less every count that is not yet 7 full windows old (the counts recorded in `idx - 7` to `idx`; amended 2026-12-05, it was `idx` and `idx - 1`), at least zero. Burns lower the base at once. A copy that holds nothing at that moment (no supply and nothing counted: its first mint ever, or after everything was burned) may mint the whole of that first release; record this residual in known-issues. A copy that holds something but whose base is zero because all of it is younger than 7 full windows allows nothing until it matures. Reason: a forged first mint creates a token with no holders and no market; a copy that already trades is bounded. (Amended 2026-12-04: the base was `totalSupply` alone, so an entry with a call never raised it while it waited; 1,000 with a call against a supply of 1 at 10% held the queue for about 10,000 windows.)
4. **Above the allowance, queue, never refuse.** A refused release is final (known-issues 1.2), so the excess of a release goes into a first-in-first-out queue per token. For a plain release (`handleNativeTokens`, `handleBridgedTokens`, `deployAndHandleBridgedTokens`) the part within the allowance is paid at once. For a release with a call, nothing moves until the whole entry fits (rule 6). Event `ReleaseQueued(token, recipient, value, messageId, queueIndex)`. (Amended: the first text paid the part within the allowance at once for every release.)
5. **Anyone pays the queue.** `releaseQueued(token, maxEntries)` is permissionless. It pays the head of the queue from the current window's allowance, partially if needed (an entry larger than one window's allowance is paid over several windows), and emits `QueuedReleasePaid(token, recipient, value, messageId, remaining)`. New releases in a window go behind any queued entries of that token (no overtaking), so an honest user queued earlier is paid before a later release, forged or not.
6. **Releases with a call** (`handle*AndCall`, including any whose recipient is a contract that expects a callback, such as `DeliveryRouter`): when the release queues, the allowance is counted against the queued entry window by window, but the tokens stay in the mediator (a copy is not minted) until the entry is complete. Then the whole amount is transferred or minted and the callback runs once, in the payer's transaction, with exactly the callback gas the sender stated (`ExactGasCall`). A payer must supply enough gas; too little reverts the payout (gas reverts up, as everywhere else). A callback that reverts is handled as it is today when paid at once. Plain releases keep paying in pieces. (Amended: the first text transferred the pieces at once and ran the callback at the end, which leaves pieces in `DeliveryRouter` between windows, where anyone can `sweep` them to `failedDeliveryAddress`; the router's safety argument rests on it holding nothing between deliveries.)
7. **Refusals are unchanged.** A token that refuses the transfer at payout emits `ReleaseFailed` and the entry is final, exactly as today.
8. **The external `IFlowLimiter` hook is removed.** The bound is built into the mediator; one mechanism, no attach or detach.
9. **Not bounded, documented as residuals:** messages to targets other than the mediator (third-party apps that trust the bridge get no bound from this; they must add their own), the first mint of a zero-supply copy (rule 3), and the slow drain itself: a forgery still takes `share` per window until users stop depositing (with no admin, nothing stops it; after 7 windows at 10%, about 48% remains). On the copy side forged mints compound: each counts toward the base once it is 7 full windows old, so a forger who keeps minting grows the base by about `r` per window, where `r^8 = r^7 + s` (1.0645 at 10%; it was `(1 + sqrt(1 + 4s)) / 2`, 1.0916, with the one-window lag); the unlock on the native side stays bounded by its own pool. (Amended, added:) Two more residuals: a queued delivery through `DeliveryRouter` pays no tip, because the router takes a tip only inside its own `executeMessage` and a queued entry is paid later by `releaseQueued`; relayers paid by that tip will likely skip messages that would queue, and the user or anyone else can deliver them and call `releaseQueued`. And a large honest holder can delay everyone behind them, by bridging a large position: nothing overtakes the queue. Unlocking a fraction `f` of a native pool takes about `ln(1 - f) / ln(1 - s)` windows, because each release lowers the base (at 10%: half the pool 6.6 windows, 90% 21.9, 99% 43.7; the last part trickles out at least 1 base unit per window). Minting `A` against a copy supply `S` takes about `ln(1 + A/S) / ln(r)` windows (at 10% with `r` = 1.0645: doubling the supply 11.1 windows, ten times 38.3, a thousand times 110.5; it was 7.9, 27.4 and 78.8 with the one-window lag). A part of the base younger than 7 full windows adds 7 to 8 windows. That is a delay, not a loss, and anyone can repeat it with their own capital. (Amended 2026-12-04: the text said about 1 ÷ share windows, which is wrong for both sides. Amended 2026-12-05: the copy figures for the 7-window maturity.) (Amended 2026-12-05, added:) The capital residual of the amendment before narrows to capital locked at least 7 full windows ahead: see "Amendment 2026-12-05".

## Questions for the owner

1. The share and the window. The wait for an honest user who unlocks a fraction `f` of a pool is about `ln(1 - f) / ln(1 - s)` windows (at 10% a day: half the pool in 7 days, 90% in 22, 99% in 44), and a deposit counts toward the base only after 7 to 8 windows (rule 2; at a day per window, 7 to 8 days). (Corrected 2026-12-04: it said 1 ÷ share windows. Amended 2026-12-05: it said one to two windows; the owner chose 7, decision of 2026-12-04 item 2.)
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
4. **Snapshot base.** Native: `mediatorBalance`, which keeps what the queue owes until it is paid (amendment 2); a new native release is checked against `mediatorBalance - queuedTotal` (`InsufficientMediatorBalance`). Copy: `totalSupply` plus `value - remaining` of the head entry (what was counted against an entry with a call and not minted; a plain entry keeps the two equal). Both less the young inflows (amended 2026-12-04, see below). A copy that holds nothing: the allowance is the value of the release that opens the window (the queue head's remaining when `releaseQueued` opens it).
5. **Queue.** Per token: head, tail, the current window and its allowance left, and `queuedTotal`; entries keep their index (`ReleaseQueued.queueIndex`). An entry keeps `value` (what it owes) and `remaining` (not yet counted). A release of zero value never queues (a zero entry would hold the head for good). `releaseQueued(token, maxEntries)` counts the window's allowance against the head and stops at an entry it cannot complete. Events: `ReleaseQueued`, and `QueuedReleasePaid(token, recipient, value, messageId, remaining)` for every count against an entry; `TokensBridged` for every transfer or mint.
6. **Releases with a call** (amendment 1, rules 4 and 6 amended above): the allowance counts against the entry window by window and nothing moves until it is complete; then the whole value moves once and the callback runs once with exactly its callback gas (`ExactGasCall`), in the payer's transaction. The HB-07 measure (what arrived at a contract recipient) applies to that one transfer.
7. **Refusals.** A refused transfer of the part paid at once, or of a queued piece, ends the whole release: `ReleaseFailed` names all that it still owed, the record falls by it, and the entry leaves the queue.
8. **Guard** (amendment 5): the six handlers and `releaseQueued` share one release guard (`ReleaseInProgress`), and `releaseQueued` is refused during a pull (`HandlerDuringTransfer`). A callback that executes another message gets `CallbackFailed` and the message stays deliverable. On a bridge that nests messages the router's `Reentered` path is now reached only through `sweep`.
9. **Views** (amendment 3): `allowanceRemaining(token)` (the largest number for a copy with no supply), `queueLength`, `queueHead`, `queuedTotal`, `queuedReleaseAt(token, index)`.
10. **Where the code lives.** The admit, queue and payout path (transfer within the reserve, mint, HB-07 measure, callback) runs in the linked library `MediatorPayloads` (`deliverRelease`, `payQueue`); the copy deployment and the ERC-677 data reading moved into `TokenMediator`. No new library and no new creation: the deploy order and nonces are unchanged. Sizes (build output, runtime / creation bytes): `TokenMediator` 9,147 / 10,798, `MediatorPayloads` 8,982 / 9,034; `CreationGasCap.t.sol` passes (estimates 14,740,864 and 14,374,528 gas against a budget of 15,099,494). After the 2026-12-04 amendment: runtime `TokenMediator` 9,227, `MediatorPayloads` 9,399 bytes (estimates 14,869,312 and 15,041,728 gas; `MediatorPayloads` has about 38 bytes left under the budget of 9,437).
11. **Removed.** `IFlowLimiter.sol`, `detachFlowLimiter`, `FlowLimiterDetached`, `NotFlowLimiter`, the limiter tests.

Residuals added to rule 9 (amendments 3 and 4) are in `docs/audit/known-issues.md` 1.3.

Found while building (not part of the bound): on `main`, the HB-07 measure (`TokenMediator._balanceOf`) evaluates `returndatasize()` before the `staticcall` in the same Yul expression (arguments run right to left), so it reads the answer size of the call before. After a transfer of a token that returns nothing, the callback reports 0 although the tokens arrived (probe on `main` `a0f9b305`: 10 arrived, 0 reported). The branch's copy in `MediatorPayloads` makes the call first.

## Amendment 2026-12-04 (review findings, HB-08)

Owner's decision, as relayed by the coordinator: "an inflow counts toward the base only once it is at least one full window old. Use fixed window indices idx = block.timestamp / boundWindowSeconds. [...] base excludes inflows recorded in index idx_now and idx_now-1. Native inflows = deposits [...]. Copy inflows = mints (paid releases and the counted-unminted amount of finding 1, at the time they are counted). Outflows (native releases, burns) reduce the base immediately as today (conservative)." And for finding 1: "the copy base counts what has been counted toward the head entry but not yet minted, as if minted".

As built:

1. **Inflow buckets.** `TokenBound` gains `uint256[2] inflows`. A window `idx` keeps its bucket at `inflows[idx % 2]`: the amount above the low 16 bits and `idx mod 2**16` in the low 16 bits. Recording an inflow reads and writes that one word; a bucket holding an older window is overwritten, so the bucket of the window before is never touched. The base leaves out a bucket whose window is `idx` or `idx - 1` (compared modulo 2**16; a bucket left stale for a multiple of 65,536 windows can read as young, which only lowers the base). A bucket stops at `type(uint240).max`, the width of a native record: a bucket that full is at least any record and any copy supply, so the base is zero then, never too high.
2. **What is an inflow.** Native: every lock, the amount that arrived (what `mediatorBalance` grows by), recorded in `MediatorPayloads.send`. Copy: every count of the allowance (`_count`), whether it mints at once (plain) or is counted against an entry with a call that mints later; the zero-supply opening release too. A count whose payout is refused stays recorded (it lowers the base; conservative).
3. **The zero rule.** The whole-first-release rule of a copy now applies only when the copy holds nothing at all: `totalSupply` and the counted-unminted amount are both zero, before the young inflows are taken off. A copy whose base is zero only because its supply is younger than a full window allows nothing. Reason: with the lag, every new copy would otherwise have a zero base for two windows after its first mint, and the zero rule would let the opening release of each of those windows through whole; and an established copy could be pushed to a zero matured base by timing (all of its supply young) and reopen the rule. With this choice a fresh copy mints its first release whole, then waits one to two windows until that supply matures, then follows the share. A native token with a matured base of zero allows nothing, as before (a native token cannot release more than its record anyway). A fresh native token therefore pays nothing for one to two windows after its first deposits; it is never frozen, because every inflow matures.
4. **What it costs the user.** A deposit counts one to two windows after it lands (7 to 8 since the amendment of 2026-12-05). A pool whose holdings are all older than that is unchanged. A user who bridges out and straight back into a young pool waits for it to mature.
5. **Gas** (`TokenMediatorGas.t.sol` with `--isolate`, so storage is cold as in a real transaction; before → after): relay of a native token, later relay 78,662 → 84,278; first relay of a token 130,013 → 152,729 (the bucket's first write); unlock (`handleNativeTokens`) 145,212 → 150,027; mint, short form 104,962 → 117,656; mint with a callback (the router's path) 232,678 → 245,372. The first delivery through the router on the real bridge (`BridgeWorld.t.sol`) 632,306 → 645,000 transaction gas before the refund.
6. **Tests.** `TokenMediatorBound.t.sol` `test_review_*` (six, each failing on the code before): the AndCall head on a copy (carol paid after 78 windows, bound 80 from `ln(1,001) / ln(1.0916)`), a deposit right before a forgery and one at the end of the window before, a mint right before a forged mint, and a fresh native token and a fresh copy starting. `invariant/ForgeryBoundInvariant.t.sol` now drives a native token and a bridged copy and checks every window against a model of its own books (locks less payouts; counts less burns; less the inflow of the window and the one before). The test mediators of other suites move the clock two seconds around each delivery instead of one, so their deposits are a full one-second window old when delivered.

## Amendment 2026-12-05 (decision of 2026-12-04, item 2: the smallest matured base over 7 windows)

The owner's words, verbatim. Owner, 2026-12-04: "go with 1 through 4, commit and push". Item 2 of the decision that sentence approves (`docs/decisions/2026-12-04-forgery-bound-decision.md`): "Close the capital residual with 'smallest matured base over the last 7 windows'". The reason given there: capital an attacker locks must sit in the pool, visible to everyone, for a week before it raises any allowance. Not a cap on how fast the base may grow: such a cap needs a starting value in token units for a fresh token, which brings back the per-token setup the owner rejected on 2026-11-22. A fresh token simply waits 7 windows.

The residual this closes (known-issues 1.3 before this amendment, and `test_review_*` of HB-08): with the one-window lag, an attacker who locked `X` one full window before a forged release raised that window's allowance to `s × (P + X)`; `X = P(1 - s) / s` (9 × the pool at 10%) emptied an honest pool `P` in one window.

### The rule as built

`K = 7`, a constant (`MATURITY_WINDOWS` in `MediatorPayloads.sol`, public on the mediator as `BOUND_MATURITY_WINDOWS`). No setter, no admin, the same on every mediator. With `idx = block.timestamp / boundWindowSeconds`:

    base(now) = holding(now) - (inflows recorded in windows idx - 7 .. idx), at least zero

`holding` is the record (`mediatorBalance`) of a native token, or the copy's `totalSupply` plus what was counted against the head entry and not minted (rule 3). An inflow (a lock; a copy count, rule 3 and the amendment before) counts from window `idx + 8` of the window it was recorded in: at least 7 full windows old, 7 to 8 windows after it lands. Outflows (releases, burns) lower `holding`, and so the base, at once. The allowance of a window is still `shareBps` of this base at the window's first release, rounded up. It applies to native unlocks and to copy mints alike.

### Why this definition and not a ring of per-window snapshots

"The smallest matured base over the last 7 windows" read literally is `min over windows w in idx - 6 .. idx of base1(w)`, where `base1` is the base of the amendment before (the holding less the inflows of its own window and the one before). Two ways to build it:

1. **A ring of per-window snapshots of `base1`, and their minimum.** A window that nobody touches has no snapshot. Its value must be rebuilt later from what came in and went out since, which needs the inflow history anyway. And `base1` changes inside a window (outflows lower it), so "the base of a window" must also be defined as one instant of it.
2. **Leave out every inflow younger than 7 full windows** (built). One number at the moment it is needed, no snapshots, nothing written in idle windows, nothing to backfill after a gap: the stored inflows carry their own window.

The built rule is never above the literal one, at any moment: for every moment `t'` in windows `idx - 6 .. idx` up to now,

    base(now) <= base1(t')

Proof: `holding(now) = holding(t') + in(t', now] - out(t', now]`, and `base1(t') = holding(t') - in[window(t') - 1 .. t']`. The inflows `in(t', now]` and `in[window(t') - 1 .. t']` were recorded in windows `window(t') - 1 .. idx`, which lie inside `idx - 7 .. idx` because `window(t') >= idx - 6`. So `base(now) <= holding(t') + in(t', now] - in(t', now] - in[window(t') - 1 .. t'] - out(t', now] <= base1(t')`. The same holds at zero (both are at least zero). In words: what came in since `t'` is still young here, and what went out since lowers both. The two can differ only in this direction: the built rule is the more conservative, and it never exceeds the current base of the amendment before either (take `t'` = now). `invariant/ForgeryBoundInvariant.t.sol` checks the code against both models (see Tests).

It is also the rule with the fewest moving parts to prove: the same buckets as the amendment before, more of them, and the same comparison with a wider range.

### Storage and gas

- **Storage.** `TokenBound.inflows` grows from 2 to `K + 1 = 8` words per token, a ring: the window `w` keeps its bucket at `inflows[w % 8]`, encoded as before (the amount above the low 16 bits, `w mod 2**16` in the low 16 bits, the amount capped at `type(uint240).max`). The 8 young windows `idx - 7 .. idx` use 8 different words, so a bucket that is overwritten always belongs to a window at least 8 windows old, which has matured. A bucket left stale for a multiple of 65,536 windows (about 179 years at a day) can read as young; that only lowers the base.
- **Recording an inflow** still reads and writes one word. The first write to each of the 8 words of a token is a write from zero (about 17,100 gas more than a later write), so a token's first 8 windows with an inflow each pay it once.
- **Opening a window** reads 8 words instead of 2: about 12,600 gas more for the first release of a token in each window, when storage is cold. Releases inside an open window do not read them.
- **Measured** (`TokenMediatorGas.t.sol` with `--isolate`, so storage is cold as in a real transaction; before → after; every delivery there opens a window):

```
relayTokens, native, first relay of a token          152,729 -> 152,838
relayTokens, native, later relay                      84,278 ->  84,387
handleNativeTokens (unlock)                          150,027 -> 163,684
handleBridgedTokens (mint, short form)               117,656 -> 131,444
handleBridgedTokensAndCall (mint and callback)       245,372 -> 259,160
handleNativeTokensAndCall (unlock and callback)      154,087 -> 167,744
deployAndHandleBridgedTokens, later                  115,034 -> 128,822
first delivery through the router (BridgeWorld),
  transaction gas before the refund                  645,000 -> 658,538
plain delivery to a new recipient (BridgeWorld),
  receipt gas, on a word written before              492,933 -> 506,383
  receipt gas, on a word written for the first time  492,933 -> 523,483
first delivery through the router, receipt gas,
  on a word written before                           576,900 -> 590,438
  on a word written for the first time               576,900 -> 607,538
```

- **Consequences for the gas figures.** The figures are set from the worst case: a delivery that opens a window and counts its mint into a word of the copy's ring that was never written (a token meets this in each of its first 8 windows with a mint). The `TokenMediatorGas.t.sol` lines above land on words written before; add about 17,100 for a fresh word. `BridgeWorld.t.sol` measures the fresh word (review of 2026-12-05: the test bridges move the clock by a multiple of 8 one-second windows, so before the fix every measured delivery reused a word). The backend start figure (`deploy/gas-defaults.json` `backendStartDeliveryGas`, with its copy in `explorer/data/src/delivery-cost-settings.ts`) is raised from 500,000 to 540,000, above the 523,483 of a plain delivery. The explorer default (`DEFAULT_DELIVERY_GAS`, `EXPLORER_DEFAULT_DELIVERY_GAS`) is raised from 600,000 to 650,000, above the 607,538 of the first delivery through the router. The call-gas bound of `DeliveryRouterGas.t.sol` moves from 150,000 to 160,000 (measured 150,679). `SendGateGas.t.sol` warms all 8 words before it compares two epochs.
- **Code size.** Runtime (creation estimate at Sepolia's price, `CreationGasCap.t.sol`, budget 15,099,494): `MediatorPayloads` 9,399 → 9,414 bytes (15,041,728 → 15,065,728 gas; 23 bytes left under the budget of 9,437), `TokenMediator` 9,227 → 9,247 bytes (14,869,312 → 14,901,312 gas). The sum of the young buckets is one unchecked loop inside `_base` (the helper `_young` is gone). No new library and no new creation: the deploy order and the nonces of `DeployBridge.s.sol` and `RedeployLayers.s.sol` are unchanged. The storage layout of `TokenBound` changes (6 more words before the queue mapping), which matters to no deployed contract: no deployed mediator has the bound.

### The zero rule of a copy

Unchanged in form: a copy whose `totalSupply` and counted-unminted head part are both zero, at the moment a window opens and before the young inflows are taken off, allows the whole release that opens the window. A fresh copy therefore mints its first release whole, then mints nothing for 7 to 8 windows until that supply matures, then follows the share. A copy whose supply exists but is all younger than 7 full windows allows nothing. The rule reopens whenever both are zero again, not only for a copy's first mint: also after all of its supply is burned, including supply that was still young (the young buckets do not keep it shut). What such an opening release mints is still bounded where it matters: copies are worth what the native side pays for them, and every unlock there is bounded by the native pool and its share. A fresh native token pays nothing for 7 to 8 windows after its first deposits. Neither is ever frozen: every inflow matures.

### What remains (known-issues 1.3)

- **The capital residual, narrowed.** Capital raises an allowance only once it has sat in the pool for 7 full windows, visible on chain. Let `P_j` be the honest pool in window `j` and `X_j` the attacker's capital locked in window `j - 8` or earlier and still in the pool. A forgery takes at most `s × (P_j + X_j)` in window `j`, rounded up. Capital locked in windows `j - 7 .. j` adds nothing. So an attacker who locks `X = P(1 - s) / s` in window `L` takes at most `s` of what is left of the honest pool in each of the windows `L + 1 .. L + 7` (at 10%: 100, 90, 81, ... of 1,000, 521.7 in all, `1 - 0.9^7`), and can drain the rest in window `L + 8`, a week later at a day per window. The lock is visible for that week, but no contract reacts to it; only users who see it can.
- **Honest delays.** A deposit counts toward the base 7 to 8 windows after it lands, instead of 1 to 2. Pools whose holdings are older than that are not affected. Unlocking a fraction of a matured native pool takes as long as before (`ln(1 - f) / ln(1 - s)` windows). Minting `A` against a copy supply `S` takes about `ln(1 + A/S) / ln(r)` windows with `r^8 = r^7 + s` (1.0645 at 10%): doubling 11.1, ten times 38.3, a thousand times 110.5 windows (it was 7.9, 27.4 and 78.8). The HB-08 test of an entry with a call on a copy of supply 1 now completes in 109 windows (it was 78).
- **Forged mints on the copy side** still compound, more slowly: about `r` = 1.0645 per window at 10%.
- **Young inflow is gross, not net.** The buckets add every inflow and nothing takes an outflow off them. A round trip (lock, mint on the other side, burn there, release back here) leaves the pool as it was, but its lock stays young for 8 windows after the tokens left. Someone who cycles the whole allowance every window holds the base at `B / (1 + 7s)` to `B / (1 + 8s)` in steady state, about 59% to 56% of the pool `B` at 10% (the first when each lock follows the window's release, the second when it comes before it). It costs them only gas. This throttles honest throughput (the share of a smaller base); it never over-allows, because a young bucket only lowers the base (`test_minBase_aRoundTripStaysYoungAndNeverRaisesTheAllowance`: 40 windows of cycling, every allowance at most 10% of what the pool holds, settling at 10% of `B / 1.7`). Netting outflows against the buckets would need a rule for which bucket an outflow empties, and an attacker could pick it; left as is.
- **Copy saturation assumes a supply below `type(uint240).max`.** A bucket stops at `type(uint240).max`, and the base is then zero only if the holding is not larger. For a native token the record is a `uint240`, so this holds. For a copy it holds while the copies outstanding are backed by the native record on the other chain, which is a `uint240`. A forged first mint of an empty copy (not bounded, the zero rule) can pass it; that copy's base is then its supply less `2**240 - 1` while the bucket is young, so it may allow more than the rule means, on a copy whose supply is forged already. What those copies can take on the native side stays bounded there by the native pool and its share.

### Tests (written first; each `test_minBase_*` except the window-tag, ring and round-trip ones failed on the code before)

- `mediator/TokenMediatorBound.t.sol`:
  - `test_minBase_capitalLockedAWindowAheadRaisesNoAllowanceForSevenWindows`: the HB-08 capital attack (9,000 against a pool of 1,000, locked one window ahead). Windows `L + 1 .. L + 7` pay exactly 10% of the honest pool left (521.7 in all); window `L + 8` sees the capital.
  - `test_minBase_aDepositCountsFromTheEighthWindowAfterIt`: the boundary of windows 7 and 8, for a deposit in the last second and in the first second of its window.
  - `test_minBase_aFreshNativeTokenWaitsSevenWindows` and `test_minBase_aFreshCopyMintsItsFirstReleaseThenWaitsSevenWindows`.
  - `test_minBase_anOutflowLowersTheBaseAtOnceAndARefillWaitsSevenWindows`, `test_minBase_aBurnLowersTheCopyBaseAtOnce`.
  - `test_minBase_longGapsAndReusedSlotsReadByWindow` (100 idle windows; a ring word reused after 8 windows) and `test_minBase_aWindowTagThatWrapsOnlyLowersTheBase` (65,536 windows).
  - Review of 2026-12-05: `test_minBase_theRingHoldsEightWindowsSoWindowMPlusSevenKeepsWindowM` pins the length of the ring (locks in windows m and m + 7; a ring of 7 words, `slot = current % 7`, passed every other test and fails this one, and the invariant below with its new window step), and `test_minBase_aRoundTripStaysYoungAndNeverRaisesTheAllowance`.
  - The five earlier tests that pinned the one-window lag now pin the 7-window one; the terms test reads `BOUND_MATURITY_WINDOWS`.
- `invariant/ForgeryBoundInvariant.t.sol`: the handler's model leaves out the inflows of the window and the 7 before; the handler also steps by 1 to 9 whole windows (`waitWindows`), so inflows land on the edges of the ring; a second invariant, `invariant_aWindowNeverCountsMoreThanTheShareOfTheSmallestBaseOverSevenWindows`, checks the owner's words as written: before every action the handler samples `base1` from its own books, and no window counts more than the share of the smallest sample of that window (up to its opening) and of the 6 before. Both failed on the code before.
- The test bridges (`MockAMB`, `WorldSupport`) move the clock 8 seconds around each delivery instead of 2 (`MediatorBuild.MATURE_SECONDS`), and `ForgedMessageMutants.t.sol` matures its deposits 8 windows ahead.

## Amendment 2026-12-07: per-token schedule

Built in commit `f9e5709e` (`feat(mediator): cap each token by its age in the bound`) on branch `worktree-agent-a666649b5dba21da2`. Not audited, not deployed. The owner's words and decisions are in [`2026-12-04-forgery-bound-decision.md`](2026-12-04-forgery-bound-decision.md), section "Amendment 2026-12-07: per-token schedule".

### The rule

A token's share depends on its age. The age is the number of whole windows (86,400 seconds each) since the token's first relay on that mediator. The first relay sets the clock once. A token that burns to zero keeps its age.

| Age (days) | Share of the matured base |
|---|---|
| 0 to 29 | uncapped (no share) |
| 30 to 89 | 25% |
| 90 | 24% |
| 120 | 23% |
| 210 | 20% |
| 510 onward | 10% (the floor of the schedule) |

From day 90 the share falls one point for each whole 30 days after day 90.

- The mediator's constructor term `boundShareBps` is a floor under every phase. It can raise the late phases; the schedule never goes below it.
- Unlocks and copy mints both follow the schedule. Each side keeps its own clock.
- The queue stays strictly first in first out. While a queue waits, a new release queues whole.
- The runner pays queued releases each window (`releaseQueued`). See the decision file.

### Where it lives

- `src/hardened/mediator/BoundScheduleLib.sol`: the constants, `markFirstRelay`, `shareBps`, and `scheduledShareBps`. The functions are internal, so they compile into `TokenMediator`.
- `src/hardened/mediator/TokenMediator.sol`: the views `firstRelayAt(token)` and `currentShareBps(token)`. A token that was never relayed reads as uncapped.
- `src/hardened/mediator/TokenFactory.sol`: `deploy` builds the copy's name ("<name> from <home chain>" and "z<symbol>") from the factory's own home chain name. Before, the mediator built it.

### Why

- One share for every token lets one party hold a token at that share for as long as it likes. The owner named the risk: one could poison a particular token by only allowing it to grow at 10%. A schedule by age gives each token a cap that depends on its own history.
- The 7-window maturity rule (2026-12-05) holds a new token's first deposits back for about a week, since one window is one day. The owner set the cap aside for the first 30 days. A new token is therefore not held by a cap on top of that wait.

### The reading of the 1-point steps

The owner wrote "30-90d is 25% cap, then after that, a reduction of 5% every 90d until 10% is reached", then "or, maybe even better, reduce it by 1% every 30d". The build reads this as: 25% until day 90, then 24% at day 90, falling one point every 30 days, so 10% at day 510. The other reading starts the steps right after day 30: 25% from day 30, 24% from day 60, and 10% at day 480. That reading changes one constant (`STEP_START_WINDOW`, 90 to 60) and no logic. The owner was told of both on 2026-12-07 and has not asked for the other one.

### Factory naming

The copy's name moved from the mediator into `TokenFactory.deploy`, so that the mediator fits the creation gas cap. The code size of `TokenMediator` went from 9,247 to 9,173 bytes. The code size of `TokenFactory` went from 7,272 to 7,577 bytes.

### Gas

A delivery call on the capped path costs about 151,600 gas.

### Residuals

See `docs/audit/known-issues.md` 1.3 for the list: the unbounded first 30 days, dust that starts the clock, separate clocks per side, the zero-supply first mint of a copy, the slow drain, and the tipless queue that the runner now pays.
